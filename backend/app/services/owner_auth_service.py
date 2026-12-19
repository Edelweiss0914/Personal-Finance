"""소유자 이메일 인증 서비스: 인증번호(6자리/5분/오입력 5회), 서버 세션(10분 절대), DB 공유 제한, 쿠키·CSRF·origin 검사.

정책 수치는 아래 상수 한 곳에 둔다. 상태는 모두 DB(owner_auth_* 3개 테이블)에 있어 새 쿠키·새 challenge·프로세스 재시작으로
한도가 초기화되지 않는다. 장부 테이블과는 FK·데이터 연결이 없다. 번호·세션 토큰·SMTP 비밀은 응답/로그/오류에 넣지 않는다.

시간은 모두 utcnow() 로만 읽는다(시험에서 합성 시계로 교체). DB 에 저장하는 시각은 UTC.
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import hmac
import json
import logging
import math
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

import sqlalchemy as sa
from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy.dialects import postgresql as pg_dialect
from sqlalchemy.dialects import sqlite as sqlite_dialect
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.owner_auth import OwnerAuthChallenge, OwnerAuthContext, OwnerAuthLimit
from app.services import mail_service

logger = logging.getLogger("owner_auth")

# ── 정책 수치 ─────────────────────────────────────────────────────────────────────────────────
CODE_TTL_SECONDS = 300            # 인증번호 5분
MAX_ATTEMPTS = 5                  # challenge 당 오입력 5회 후 폐기
SESSION_TTL_SECONDS = 600         # 인증 세션 10분 절대 만료(자동 갱신 없음)
CONTEXT_TTL_SECONDS = 3600        # 인증 전 브라우저 context 유지 시간
RESEND_GAP_SECONDS = 60           # 같은 브라우저 context 의 재발송 간격(원 승인). 소유자 전체 총량은 아래 시간당 5회가 막는다
OWNER_SEND_LIMIT = 5              # 소유자 전체 발송 시도 1시간 5회
OWNER_SEND_WINDOW_SECONDS = 3600
AUTH_API_LIMIT = 30               # 인증 endpoint 요청 앱 전체 1분 30회
AUTH_API_WINDOW_SECONDS = 60
STALE_SEND_SECONDS = 120          # 이 시간 넘게 pending_send 면 발송 프로세스가 사라진 것으로 보고 '결과 불명' 처리
CLEANUP_GRACE_SECONDS = 3600      # 만료 후 이만큼 지난 context/challenge 만 삭제
MAX_BODY_BYTES = 1024

LIMIT_SEND = "send_owner"
LIMIT_API = "auth_api"
COOKIE_NAME = "__Host-owner_session"   # __Host- 접두: Secure + Path=/ + Domain 없음(host-only) 을 브라우저가 강제
CSRF_HEADER = "X-CSRF-Token"
PLACEHOLDER_SECRET = "change-me-in-production"
MIN_SECRET_LEN = 32
OPEN_STATUSES = ("pending_send", "sent", "unknown")
VERIFIABLE_STATUSES = ("sent", "unknown")   # unknown: 메일이 실제로 도착했을 수 있다

NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache"}
_EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}$")
_ISO_Z = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$"


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _aware(dt: datetime | None) -> datetime | None:
    if dt is not None and dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)   # SQLite 는 tz 를 돌려주지 않는다(저장은 항상 UTC)
    return dt


def _iso(dt: datetime) -> str:
    aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    return aware.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _new_code() -> str:
    return f"{secrets.randbelow(10 ** 6):06d}"


# ── 응답 모델(런타임 검증) ────────────────────────────────────────────────────────────────────

class OwnerAuthStatus(BaseModel):
    """status / request-code / verify-code / logout 공통 응답.

    expires_at: authenticated 이면 세션 만료, 아니고 code_sent 이면 인증번호 만료, 아니면 null (UTC ISO 8601, 'Z').
    retry_after_seconds: 지금부터 다음 번호 발송이 가능해질 때까지(0 이상 정수). csrf_token: 쿠키 context 가 없으면 null.
    """
    model_config = ConfigDict(extra="forbid")

    enabled: bool
    authenticated: bool
    code_sent: bool
    recipient: str | None
    expires_at: str | None = Field(default=None, pattern=_ISO_Z)
    retry_after_seconds: int = Field(ge=0)
    csrf_token: str | None


def disabled_status() -> OwnerAuthStatus:
    return OwnerAuthStatus(enabled=False, authenticated=False, code_sent=False, recipient=None,
                           expires_at=None, retry_after_seconds=0, csrf_token=None)


# ── 오류 ──────────────────────────────────────────────────────────────────────────────────────

def err(status: int, code: str, message: str, retry_after: int | None = None) -> HTTPException:
    headers = dict(NO_STORE)
    if retry_after is not None:
        headers["Retry-After"] = str(max(1, int(retry_after)))
    return HTTPException(status_code=status, detail={"code": code, "message": message}, headers=headers)


def no_store(response: Response) -> None:
    for k, v in NO_STORE.items():
        response.headers[k] = v


# ── 설정 준비 상태 ────────────────────────────────────────────────────────────────────────────

def normalized_origin() -> str | None:
    """OWNER_AUTH_ORIGIN 이 정규 HTTPS origin(스킴+호스트[:포트], 경로/끝 슬래시/와일드카드 없음) 하나일 때만 돌려준다."""
    raw = (settings.OWNER_AUTH_ORIGIN or "").strip()
    try:
        u = urlsplit(raw)
        host, port = u.hostname, u.port
    except ValueError:
        return None
    if u.scheme != "https" or not host or u.username or u.password or u.path or u.query or u.fragment or "*" in raw:
        return None
    canon = "https://" + host.lower() + (f":{port}" if port else "")
    return canon if raw == canon else None


def is_ready() -> bool:
    """기능 켜짐 + 필수 설정이 모두 유효할 때만 True. 하나라도 비었거나 잘못되면 닫힌다(owner_auth_disabled)."""
    s = settings
    if not s.OWNER_AUTH_ENABLED:
        return False
    owner = (s.OWNER_EMAIL or "").strip().lower()
    if not _EMAIL_RE.match(owner):
        return False
    if (s.SMTP_USER or "").strip().lower() != owner or (s.SMTP_FROM or "").strip().lower() != owner:
        return False                                       # 단일 계정 정책: 수신/발신/로그인 계정 일치
    if normalized_origin() is None:
        return False
    if not (s.SMTP_HOST or "").strip() or not (isinstance(s.SMTP_PORT, int) and 1 <= s.SMTP_PORT <= 65535):
        return False
    if s.SMTP_SECURITY not in ("starttls", "ssl") or not s.SMTP_PASSWORD:
        return False
    if s.SECRET_KEY == PLACEHOLDER_SECRET or len(s.SECRET_KEY or "") < MIN_SECRET_LEN:
        return False                                       # 기본 placeholder/짧은 비밀키는 운영 인증에 허용하지 않는다
    return True


def masked_recipient() -> str:
    local, _, domain = settings.OWNER_EMAIL.strip().partition("@")
    return f"{local[:1]}***@{domain}"


def require_ready() -> None:
    if not is_ready():
        raise err(403, "owner_auth_disabled", "소유자 이메일 인증이 설정되어 있지 않아 사용할 수 없습니다.")


# ── 토큰·CSRF·origin ──────────────────────────────────────────────────────────────────────────

def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def csrf_for(token_hash: str) -> str:
    """context 에 묶인 CSRF 토큰(synchronizer). 세션 쿠키 값에서 직접 계산되지 않고 서버 비밀키 HMAC 으로만 만들어진다."""
    return _b64(hmac.new(settings.SECRET_KEY.encode(), b"owner-auth-csrf\x00" + token_hash.encode(), hashlib.sha256).digest())


def _code_hash(salt: str, code: str) -> str:
    return hmac.new(settings.SECRET_KEY.encode(), f"owner-auth-code\x00{salt}\x00{code}".encode(), hashlib.sha256).hexdigest()


def check_origin(request: Request, *, required: bool) -> None:
    """Origin 헤더가 설정된 정규 origin 과 정확히 같아야 한다. required 이면 헤더가 없어도 거절한다(POST)."""
    origin = request.headers.get("origin")
    if origin is None:
        if required:
            raise err(403, "owner_origin_forbidden", "요청 출처(Origin)를 확인할 수 없어 처리하지 않았습니다.")
        return
    if origin != normalized_origin():
        raise err(403, "owner_origin_forbidden", "허용되지 않은 출처의 요청입니다.")


def check_csrf(request: Request, ctx: "Ctx") -> None:
    given = request.headers.get(CSRF_HEADER, "")
    if not given or not hmac.compare_digest(given.encode(), csrf_for(ctx.token_hash).encode()):
        raise err(403, "owner_csrf_failed", "CSRF 확인에 실패했습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.")


def set_session_cookie(response: Response, raw: str, max_age: int) -> None:
    response.set_cookie(COOKIE_NAME, raw, max_age=max_age, path="/", secure=True, httponly=True, samesite="strict")


def clear_cookie(response: Response) -> None:
    response.delete_cookie(COOKIE_NAME, path="/", secure=True, httponly=True, samesite="strict")


# ── DB 보조 ───────────────────────────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Ctx:
    id: int
    token_hash: str
    expires_at: datetime
    authenticated_at: datetime | None
    revoked_at: datetime | None


def _snap(row: OwnerAuthContext) -> Ctx:
    return Ctx(row.id, row.token_hash, _aware(row.expires_at), _aware(row.authenticated_at), _aware(row.revoked_at))


def _live(ctx: Ctx, now: datetime) -> bool:
    return ctx.revoked_at is None and now < ctx.expires_at


def _is_authed(ctx: Ctx, now: datetime) -> bool:
    return ctx.authenticated_at is not None and _live(ctx, now)


@contextlib.asynccontextmanager
async def _side_session(db: AsyncSession):
    """요청 세션과 분리된 짧은 세션(취소·종료와 무관하게 상태 전이를 끝내기 위함)."""
    bind = db.bind
    if bind is None:
        yield db
        return
    s = AsyncSession(bind, expire_on_commit=False)
    try:
        yield s
    finally:
        await s.close()


async def find_context(db: AsyncSession, token: str | None) -> Ctx | None:
    if not token:
        return None
    row = (await db.execute(sa.select(OwnerAuthContext).where(OwnerAuthContext.token_hash == _sha(token))
                            .execution_options(populate_existing=True))).scalar_one_or_none()
    return _snap(row) if row is not None else None


async def _create_context(db: AsyncSession, now: datetime, *, authenticated: bool) -> tuple[str, Ctx]:
    raw = secrets.token_urlsafe(32)
    row = OwnerAuthContext(
        token_hash=_sha(raw), created_at=now,
        expires_at=now + timedelta(seconds=SESSION_TTL_SECONDS if authenticated else CONTEXT_TTL_SECONDS),
        authenticated_at=now if authenticated else None, revoked_at=None)
    db.add(row)
    await db.flush()
    return raw, _snap(row)


# ── DB 공유 제한(슬라이딩 윈도, 행 잠금으로 직렬화) ───────────────────────────────────────────

async def _lock_limit(db: AsyncSession, key: str, now: datetime) -> OwnerAuthLimit:
    dialect = db.get_bind().dialect.name
    values = {"key": key, "stamps": "[]", "updated_at": now}
    table = OwnerAuthLimit.__table__
    if dialect == "postgresql":
        stmt = pg_dialect.insert(table).values(**values).on_conflict_do_nothing(index_elements=["key"])
    else:
        stmt = sqlite_dialect.insert(table).values(**values).on_conflict_do_nothing(index_elements=["key"])
    await db.execute(stmt)
    return (await db.execute(sa.select(OwnerAuthLimit).where(OwnerAuthLimit.key == key).with_for_update()
                             .execution_options(populate_existing=True))).scalar_one()


def _stamps(raw: str, now_ts: float, window: float) -> list[float]:
    try:
        vals = [float(v) for v in json.loads(raw or "[]")]
    except (ValueError, TypeError):
        vals = []
    return sorted(v for v in vals if v > now_ts - window)


def _wait(stamps: list[float], now_ts: float, *, limit: int, window: float, gap: float) -> float:
    wait = 0.0
    if gap and stamps and now_ts - stamps[-1] < gap:
        wait = gap - (now_ts - stamps[-1])
    if len(stamps) >= limit:
        wait = max(wait, stamps[len(stamps) - limit] + window - now_ts)
    return wait


async def _reserve(db: AsyncSession, key: str, *, limit: int, window: float, gap: float, now: datetime,
                   extra_wait=None) -> float:
    """시도 1건을 예약한다(커밋은 호출자). 한도 초과면 롤백하고 429. 반환값은 예약된 시각 스탬프.

    extra_wait: 한도 행 잠금을 잡은 뒤 호출되는 비동기 함수(남은 대기 초). 브라우저 context 별 재발송 대기를 같은 잠금 안에서 판정한다.
    """
    row = await _lock_limit(db, key, now)
    ts = now.timestamp()
    stamps = _stamps(row.stamps, ts, window)
    wait = _wait(stamps, ts, limit=limit, window=window, gap=gap)
    if extra_wait is not None:
        wait = max(wait, await extra_wait())
    if wait > 0:
        await db.rollback()
        raise err(429, "owner_rate_limited", "요청이 너무 많거나 인증번호를 너무 자주 요청했습니다. 잠시 후 다시 시도해 주세요.", math.ceil(wait))
    stamps.append(ts)
    row.stamps = json.dumps(stamps)
    row.updated_at = now
    return ts


async def _release(db: AsyncSession, key: str, ts: float, now: datetime) -> None:
    row = await _lock_limit(db, key, now)
    stamps = _stamps(row.stamps, now.timestamp(), OWNER_SEND_WINDOW_SECONDS)
    if ts in stamps:
        stamps.remove(ts)
    row.stamps = json.dumps(stamps)


async def throttle(db: AsyncSession, now: datetime) -> None:
    """인증 endpoint 요청 자체의 앱 전체 1분 30회 제한. 일반 API 에는 적용하지 않는다."""
    await _reserve(db, LIMIT_API, limit=AUTH_API_LIMIT, window=AUTH_API_WINDOW_SECONDS, gap=0, now=now)
    await db.commit()


async def context_resend_wait(db: AsyncSession, ctx_id: int, now: datetime) -> float:
    """같은 브라우저 context 의 재발송 60초 대기(남은 초). 보내지 못했음이 확실한(failed) 번호는 세지 않는다."""
    last = (await db.execute(sa.select(sa.func.max(OwnerAuthChallenge.created_at)).where(
        OwnerAuthChallenge.context_id == ctx_id, OwnerAuthChallenge.status != "failed"))).scalar_one_or_none()
    if last is None:
        return 0.0
    return max(0.0, RESEND_GAP_SECONDS - (now - _aware(last)).total_seconds())


async def send_retry_after(db: AsyncSession, now: datetime, ctx_id: int | None = None) -> int:
    """다음 발송까지 남은 초 = max(소유자 시간 5회 한도, 이 브라우저 context 의 60초 대기). 다른 브라우저의 60초는 포함하지 않는다."""
    wait = 0.0
    row = (await db.execute(sa.select(OwnerAuthLimit).where(OwnerAuthLimit.key == LIMIT_SEND)
                            .execution_options(populate_existing=True))).scalar_one_or_none()
    if row is not None:
        ts = now.timestamp()
        stamps = _stamps(row.stamps, ts, OWNER_SEND_WINDOW_SECONDS)
        wait = _wait(stamps, ts, limit=OWNER_SEND_LIMIT, window=OWNER_SEND_WINDOW_SECONDS, gap=0)
    if ctx_id is not None:
        wait = max(wait, await context_resend_wait(db, ctx_id, now))
    return max(0, math.ceil(wait))


async def _cleanup(db: AsyncSession, now: datetime) -> None:
    """만료 후 충분히 지난 context/challenge 만 정리한다. 유효 세션·유효 카운터(limits)는 건드리지 않는다."""
    stale = now - timedelta(seconds=STALE_SEND_SECONDS)
    await db.execute(sa.update(OwnerAuthChallenge).where(OwnerAuthChallenge.status == "pending_send", OwnerAuthChallenge.created_at < stale)
                     .values(status="unknown"))
    cutoff = now - timedelta(seconds=CLEANUP_GRACE_SECONDS)
    old_ids = sa.select(OwnerAuthContext.id).where(OwnerAuthContext.expires_at < cutoff)
    await db.execute(sa.delete(OwnerAuthChallenge).where(OwnerAuthChallenge.context_id.in_(old_ids)))
    await db.execute(sa.delete(OwnerAuthContext).where(OwnerAuthContext.expires_at < cutoff))


# ── 상태 ──────────────────────────────────────────────────────────────────────────────────────

async def _latest_challenge(db: AsyncSession, ctx_id: int, *, lock: bool = False) -> OwnerAuthChallenge | None:
    q = sa.select(OwnerAuthChallenge).where(OwnerAuthChallenge.context_id == ctx_id).order_by(OwnerAuthChallenge.id.desc()).limit(1)
    if lock:
        q = q.with_for_update()
    return (await db.execute(q.execution_options(populate_existing=True))).scalar_one_or_none()


async def build_status(db: AsyncSession, ctx: Ctx | None, now: datetime) -> OwnerAuthStatus:
    authed = ctx is not None and _is_authed(ctx, now)
    code_sent, expires = False, None
    if authed:
        expires = ctx.expires_at
    elif ctx is not None and _live(ctx, now):
        ch = await _latest_challenge(db, ctx.id)
        if ch is not None and ch.status in VERIFIABLE_STATUSES and ch.attempts < MAX_ATTEMPTS and now < _aware(ch.expires_at):
            code_sent, expires = True, _aware(ch.expires_at)
    return OwnerAuthStatus(
        enabled=True, authenticated=authed, code_sent=code_sent, recipient=masked_recipient(),
        expires_at=_iso(expires) if expires else None,
        retry_after_seconds=await send_retry_after(db, now, ctx.id if ctx is not None and _live(ctx, now) else None),
        csrf_token=csrf_for(ctx.token_hash) if ctx is not None and _live(ctx, now) else None)


async def ensure_context(db: AsyncSession, request: Request, response: Response, now: datetime) -> Ctx:
    """쿠키의 살아 있는 context 를 재사용하고, 없거나 만료/폐기면 새 인증 전 context 와 쿠키를 발급한다(메일은 보내지 않는다)."""
    ctx = await find_context(db, request.cookies.get(COOKIE_NAME))
    if ctx is not None and _live(ctx, now):
        return ctx
    raw, ctx = await _create_context(db, now, authenticated=False)
    await db.commit()
    set_session_cookie(response, raw, CONTEXT_TTL_SECONDS)
    return ctx


async def require_context(db: AsyncSession, request: Request, now: datetime, *, allow_revoked: bool = False) -> Ctx:
    """POST 용: 쿠키 context 가 있어야 하고(없으면 CSRF 실패), CSRF 토큰이 그 context 와 일치해야 한다."""
    ctx = await find_context(db, request.cookies.get(COOKIE_NAME))
    if ctx is None or (not allow_revoked and not _live(ctx, now)):
        raise err(403, "owner_csrf_failed", "인증 상태를 확인할 수 없습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.")
    check_csrf(request, ctx)
    return ctx


# ── 번호 요청(예약 → 발송 → 상태 전이) ────────────────────────────────────────────────────────

async def _finish_send(db: AsyncSession, ch_id: int, ts: float, outcome: str) -> None:
    now = utcnow()
    async with _side_session(db) as s:
        ch = (await s.execute(sa.select(OwnerAuthChallenge).where(OwnerAuthChallenge.id == ch_id).with_for_update()
                              .execution_options(populate_existing=True))).scalar_one_or_none()
        if ch is not None and ch.status == "pending_send":
            ch.status = {"sent": "sent", "failed": "failed"}.get(outcome, "unknown")
            if outcome == "sent":
                ch.sent_at = now
        if outcome == "failed":
            await _release(s, LIMIT_SEND, ts, now)      # 보내지 않았음이 확실 → 예약 정리. 결과 불명이면 한도를 유지한다.
        await s.commit()


async def request_code(db: AsyncSession, ctx: Ctx, now: datetime) -> OwnerAuthStatus:
    # 소유자 시간 5회는 소유자 전체(DB 공유), 재발송 60초는 같은 브라우저 context 에만(원 승인 정책).
    ts = await _reserve(db, LIMIT_SEND, limit=OWNER_SEND_LIMIT, window=OWNER_SEND_WINDOW_SECONDS, gap=0, now=now,
                        extra_wait=lambda: context_resend_wait(db, ctx.id, now))
    await _cleanup(db, now)
    await db.execute(sa.update(OwnerAuthChallenge).where(OwnerAuthChallenge.context_id == ctx.id, OwnerAuthChallenge.status.in_(OPEN_STATUSES))
                     .values(status="revoked"))
    code, salt = _new_code(), secrets.token_hex(16)
    ch = OwnerAuthChallenge(context_id=ctx.id, code_salt=salt, code_hash=_code_hash(salt, code), status="pending_send", attempts=0,
                            created_at=now, expires_at=now + timedelta(seconds=CODE_TTL_SECONDS))
    db.add(ch)
    await db.flush()
    ch_id = ch.id
    await db.commit()                                   # 예약·challenge 를 먼저 확정한 뒤에 발송한다

    outcome = "sent"
    try:
        message = mail_service.build_code_message(sender=settings.SMTP_FROM, to=settings.OWNER_EMAIL, code=code,
                                                  ttl_minutes=CODE_TTL_SECONDS // 60)
        await mail_service.get_transport().send(message)
    except mail_service.MailNotSent:
        outcome = "failed"
    except asyncio.CancelledError:
        await asyncio.shield(_finish_send(db, ch_id, ts, "unknown"))     # 요청이 취소돼도 결과 불명으로 기록하고 한도는 유지
        raise
    except Exception as e:                                             # MailUnknown 및 예기치 못한 오류 — 성공으로 보지 않는다
        logger.warning("owner mail outcome unknown: %s", type(e).__name__)
        outcome = "unknown"
    try:
        await _finish_send(db, ch_id, ts, outcome)
    except Exception as e:                                             # 메일은 이미 나갔을 수 있는데 결과 저장이 실패 — 일반 500/미발송으로 보이면 안 된다
        logger.warning("owner mail state save failed (%s): %s", outcome, type(e).__name__)
        outcome = "unknown"
        try:
            await _finish_send(db, ch_id, ts, "unknown")               # 일시 장애면 1회만 더 시도(자동 재발송 아님). 실패하면 pending_send 가 남고 만료 정리가 unknown 으로 바꾼다
        except Exception as e2:
            logger.warning("owner mail state save retry failed: %s", type(e2).__name__)
    if outcome == "failed":
        raise err(502, "owner_mail_unavailable", "인증 메일을 보내지 못했습니다. 잠시 후 다시 시도해 주세요.")
    if outcome == "unknown":
        raise err(502, "owner_mail_unavailable",
                  "인증 메일 발송 결과를 확인하지 못했습니다. 자동으로 다시 보내지 않습니다. 메일함을 확인하고 대기 시간이 지난 뒤 다시 요청해 주세요.",
                  RESEND_GAP_SECONDS)
    return await build_status(db, ctx, utcnow())


# ── 번호 확인 ─────────────────────────────────────────────────────────────────────────────────

def _valid_format(code: object) -> bool:
    return isinstance(code, str) and len(code) == 6 and code.isascii() and code.isdigit()


async def verify_code(db: AsyncSession, ctx: Ctx, code: object, now: datetime) -> tuple[str, Ctx]:
    """성공 시 (새 세션 쿠키 원문, 새 Ctx). 한 challenge 는 행 잠금으로 직렬화되어 병렬 검증에서도 세션이 하나만 발급된다."""
    if not _valid_format(code):
        raise err(400, "owner_code_invalid", "인증번호는 숫자 6자리입니다.")
    # 잠금 순서(전 경로 공통): context 행 → challenge 행. revoke_context 와 같은 순서라 교차 교착이 없다.
    # NO KEY UPDATE: 같은 context 를 FK 로 참조하는 새 challenge INSERT(request_code)와 서로 막지 않는다.
    locked = (await db.execute(sa.select(OwnerAuthContext).where(OwnerAuthContext.id == ctx.id)
                               .with_for_update(key_share=True).execution_options(populate_existing=True))).scalar_one_or_none()
    if locked is None:
        await db.rollback()
        raise err(400, "owner_code_invalid", "인증번호가 올바르지 않습니다.")
    ctx_revoked = locked.revoked_at is not None                 # 잠금 뒤 최신 상태(동시 로그아웃/회전 반영)
    ch = await _latest_challenge(db, ctx.id, lock=True)
    if ch is None:
        await db.rollback()
        raise err(400, "owner_code_invalid", "인증번호가 올바르지 않습니다. 번호를 먼저 요청해 주세요.")
    if ch.status == "consumed":
        await db.rollback()
        raise err(409, "owner_code_consumed", "이미 사용된 인증번호입니다. 새 번호를 요청해 주세요.")
    if ch.status == "locked" or ch.attempts >= MAX_ATTEMPTS:
        await db.rollback()
        raise err(403, "owner_attempts_exceeded", "오입력 횟수를 넘어 이 인증번호는 폐기되었습니다. 새 번호를 요청해 주세요.")
    if ch.status not in VERIFIABLE_STATUSES or ctx_revoked:
        await db.rollback()
        raise err(400, "owner_code_invalid", "인증번호가 올바르지 않습니다.")
    if now >= _aware(ch.expires_at):
        await db.rollback()
        raise err(410, "owner_code_expired", "인증번호가 만료되었습니다. 새 번호를 요청해 주세요.")
    if not hmac.compare_digest(_code_hash(ch.code_salt, str(code)), ch.code_hash):
        ch.attempts += 1
        locked = ch.attempts >= MAX_ATTEMPTS
        if locked:
            ch.status = "locked"
        left = max(0, MAX_ATTEMPTS - ch.attempts)
        await db.commit()                               # 오입력 횟수는 오류 응답이어도 반드시 확정한다
        if locked:
            raise err(403, "owner_attempts_exceeded", "오입력 횟수를 넘어 이 인증번호는 폐기되었습니다. 새 번호를 요청해 주세요.")
        raise err(400, "owner_code_invalid", f"인증번호가 올바르지 않습니다. 남은 시도 {left}회.")
    ch.status = "consumed"
    ch.consumed_at = now
    await db.execute(sa.update(OwnerAuthContext).where(OwnerAuthContext.id == ctx.id)
                     .values(revoked_at=now, expires_at=now))                           # 이전 context/session 회전(폐기)
    raw, new_ctx = await _create_context(db, now, authenticated=True)
    await db.commit()
    return raw, new_ctx


async def verified_status(db: AsyncSession, new_ctx: Ctx, now: datetime) -> OwnerAuthStatus:
    """번호 소비·세션 발급이 이미 커밋된 뒤의 응답. 추가 상태 조회(DB)가 실패해도 새 세션 쿠키/성공 응답을 잃지 않는다."""
    try:
        return await build_status(db, new_ctx, now)
    except Exception as e:
        logger.warning("owner verify status lookup failed after commit: %s", type(e).__name__)
        return OwnerAuthStatus(enabled=True, authenticated=True, code_sent=False, recipient=masked_recipient(),
                               expires_at=_iso(new_ctx.expires_at), retry_after_seconds=0, csrf_token=csrf_for(new_ctx.token_hash))


# ── 로그아웃·세션 검증 ────────────────────────────────────────────────────────────────────────

async def revoke_context(db: AsyncSession, ctx: Ctx, now: datetime) -> None:
    await db.execute(sa.update(OwnerAuthContext).where(OwnerAuthContext.id == ctx.id, OwnerAuthContext.revoked_at.is_(None))
                     .values(revoked_at=now))
    await db.execute(sa.update(OwnerAuthChallenge).where(OwnerAuthChallenge.context_id == ctx.id, OwnerAuthChallenge.status.in_(OPEN_STATUSES))
                     .values(status="revoked"))
    await db.commit()                                   # 한도 카운터(owner_auth_limits)는 건드리지 않는다


async def require_backup_session(request: Request, db: AsyncSession) -> None:
    """백업 세 경로의 세션 쿠키 인증. 유효성·만료·폐기를 매 요청 서버(DB)에서 판정하고 세션을 연장하지 않는다."""
    now = utcnow()
    ctx = await find_context(db, request.cookies.get(COOKIE_NAME))
    await db.rollback()                                 # 읽기만 했다 — 뒤 백업 로직이 새 트랜잭션/격리 수준을 쓸 수 있게 정리
    required = err(401, "owner_auth_required", "소유자 이메일 인증이 필요합니다.")
    if ctx is None or ctx.revoked_at is not None or ctx.authenticated_at is None:
        raise required
    if now >= ctx.expires_at:
        raise err(401, "owner_auth_expired", "인증 세션이 만료되었습니다. 다시 인증해 주세요.")
    is_write = request.method == "POST"
    check_origin(request, required=is_write)
    if is_write:
        check_csrf(request, ctx)


async def read_small_json(request: Request) -> object:
    """작은 JSON 본문만 읽는다(최대 1 KiB). 읽을 수 없으면 None."""
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        return None
    raw = b""
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BODY_BYTES:
            return None
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError):
        return None
