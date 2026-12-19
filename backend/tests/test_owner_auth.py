"""이메일 소유자 인증(SQLite 단위 시험). 합성 시계와 합성 메일 전송기만 쓴다 — 실제 메일·SMTP·네트워크 없음.
동시 소비·공유 quota·연결 재생성 보존은 test_owner_auth_postgresql.py 가 격리 PostgreSQL 로 확인한다."""
import json
import logging
from datetime import datetime, timedelta, timezone

import pytest
import pytest_asyncio
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient

from app.core import config as config_module
from app.core.database import Base, get_db
from app.main import app
from app.models.owner_auth import OwnerAuthBase, OwnerAuthChallenge, OwnerAuthContext, OwnerAuthLimit
from app.services import mail_service
from app.services import owner_auth_service as svc

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"
ORIGIN = "https://owner.example.test"
OWNER = "owner@example.test"
SECRET = "synthetic-secret-key-placeholder-0123456789"
SMTP_PASSWORD = "synthetic-smtp-password-placeholder"
CODE = "135790"
API_KEY = "unit-api-key-placeholder"


class Clock:
    def __init__(self):
        self.now = datetime(2026, 12, 19, 9, 0, 0, tzinfo=timezone.utc)

    def __call__(self):
        return self.now

    def advance(self, seconds: float):
        self.now += timedelta(seconds=seconds)


class FakeTransport:
    """합성 전송기: 네트워크 없이 보낸 메시지를 기록한다."""

    def __init__(self):
        self.sent: list = []
        self.mode = "ok"

    async def send(self, message):
        if self.mode == "not_sent":
            raise mail_service.MailNotSent("synthetic: not sent " + SMTP_PASSWORD)
        if self.mode == "unknown":
            raise mail_service.MailUnknown("synthetic: unknown " + SMTP_PASSWORD)
        self.sent.append(message)


def owner_settings(monkeypatch, **override):
    values = dict(OWNER_AUTH_ENABLED=True, OWNER_EMAIL=OWNER, OWNER_AUTH_ORIGIN=ORIGIN, SMTP_HOST="smtp.example.test",
                  SMTP_PORT=465, SMTP_SECURITY="ssl", SMTP_USER=OWNER, SMTP_PASSWORD=SMTP_PASSWORD, SMTP_FROM=OWNER,
                  SECRET_KEY=SECRET)
    values.update(override)
    for k, v in values.items():
        monkeypatch.setattr(config_module.settings, k, v)


@pytest.fixture
def clock(monkeypatch):
    c = Clock()
    monkeypatch.setattr(svc, "utcnow", c)
    return c


@pytest.fixture
def transport(monkeypatch):
    t = FakeTransport()
    monkeypatch.setattr(mail_service, "get_transport", lambda: t)
    monkeypatch.setattr(svc, "_new_code", lambda: CODE)
    return t


@pytest.fixture
def cfg(monkeypatch):
    owner_settings(monkeypatch)
    monkeypatch.setattr(config_module.settings, "API_KEY", "")


@pytest_asyncio.fixture
async def oc(db_session, cfg, clock, transport):
    async with db_session.bind.begin() as conn:
        await conn.run_sync(OwnerAuthBase.metadata.create_all)

    async def override_get_db():
        yield db_session

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as c:
        yield c
    app.dependency_overrides.clear()


def URL(p):
    return f"{BASE}/owner-auth/{p}"


async def get_status(c, **kw):
    return await c.get(URL("status"), **kw)


async def post(c, path, csrf=None, origin=ORIGIN, body=None, **kw):
    headers = dict(kw.pop("headers", {}))
    if origin is not None:
        headers["Origin"] = origin
    if csrf is not None:
        headers["X-CSRF-Token"] = csrf
    return await c.post(URL(path), json=body if body is not None else {}, headers=headers, **kw)


async def boot(c):
    r = await get_status(c)
    assert r.status_code == 200, r.text
    return r.json()["csrf_token"]


async def request_code(c, csrf):
    return await post(c, "request-code", csrf=csrf)


async def verify(c, csrf, code=CODE, **kw):
    return await post(c, "verify-code", csrf=csrf, body={"code": code}, **kw)


async def login(c, clock=None):
    csrf = await boot(c)
    assert (await request_code(c, csrf)).status_code == 200
    r = await verify(c, csrf)
    assert r.status_code == 200, r.text
    return r.json()["csrf_token"]


def codes(r):
    return r.json()["detail"]["code"]


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ── 설정/기능 꺼짐 ────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("override", [
    dict(OWNER_AUTH_ENABLED=False),
    dict(OWNER_EMAIL=""), dict(OWNER_EMAIL="not-an-email"),
    dict(OWNER_AUTH_ORIGIN=""), dict(OWNER_AUTH_ORIGIN="http://owner.example.test"),
    dict(OWNER_AUTH_ORIGIN=ORIGIN + "/"), dict(OWNER_AUTH_ORIGIN=ORIGIN + "/path"),
    dict(OWNER_AUTH_ORIGIN="https://*.example.test"),
    dict(SMTP_HOST=""), dict(SMTP_PORT=0), dict(SMTP_PORT=70000), dict(SMTP_SECURITY=""), dict(SMTP_SECURITY="plain"),
    dict(SMTP_USER=""), dict(SMTP_USER="other@example.test"), dict(SMTP_FROM="other@example.test"),
    dict(SMTP_PASSWORD=""), dict(SECRET_KEY="change-me-in-production"), dict(SECRET_KEY="short"),
])
async def test_invalid_or_missing_settings_close_owner_auth(oc, transport, monkeypatch, override):
    owner_settings(monkeypatch, **override)
    r = await get_status(oc)
    assert r.status_code == 200
    body = r.json()
    assert body["enabled"] is False and body["authenticated"] is False and body["csrf_token"] is None
    assert body["recipient"] is None and body["expires_at"] is None and body["retry_after_seconds"] == 0
    assert "set-cookie" not in r.headers
    for path, kw in (("request-code", {}), ("verify-code", {"body": {"code": CODE}}), ("logout", {})):
        r = await post(oc, path, csrf="x", **kw)
        assert r.status_code == 403 and codes(r) == "owner_auth_disabled", (path, r.text)
    assert transport.sent == []


async def test_disabled_never_creates_contexts_or_limits(oc, monkeypatch):
    owner_settings(monkeypatch, OWNER_AUTH_ENABLED=False)
    assert (await get_status(oc)).json()["enabled"] is False
    await post(oc, "request-code", csrf="x")
    assert await _count(oc, OwnerAuthContext) == 0 and await _count(oc, OwnerAuthLimit) == 0


async def _count(oc, model):
    gen = app.dependency_overrides[get_db]()
    db = await gen.__anext__()
    return (await db.execute(sa.select(sa.func.count()).select_from(model))).scalar_one()


async def _db(oc):
    gen = app.dependency_overrides[get_db]()
    return await gen.__anext__()


# ── 상태 조회·쿠키·CSRF 부트스트랩 ─────────────────────────────────────────────────────────────

async def test_status_bootstraps_cookie_and_csrf_without_sending_mail(oc, transport):
    r = await get_status(oc)
    assert r.status_code == 200
    b = r.json()
    assert b["enabled"] is True and b["authenticated"] is False and b["code_sent"] is False
    assert b["recipient"] == "o***@example.test"            # 마스킹된 수신자(전체 주소 아님)
    assert OWNER not in r.text
    assert b["expires_at"] is None and b["retry_after_seconds"] == 0
    assert isinstance(b["csrf_token"], str) and len(b["csrf_token"]) >= 32
    assert r.headers["cache-control"] == "no-store"
    assert transport.sent == []
    cookie = r.headers["set-cookie"]
    low = cookie.lower()
    assert cookie.startswith(svc.COOKIE_NAME + "=")
    assert svc.COOKIE_NAME.startswith("__Host-")
    for attr in ("httponly", "secure", "samesite=strict", "path=/", "max-age=3600"):
        assert attr in low, (attr, cookie)
    assert "domain" not in low
    assert b["csrf_token"] not in cookie                     # 비밀 세션 쿠키 값과 CSRF 토큰은 다르다


async def test_status_reuses_same_context_and_csrf(oc):
    a = await get_status(oc)
    b = await get_status(oc)
    assert a.json()["csrf_token"] == b.json()["csrf_token"] and "set-cookie" not in b.headers
    assert await _count(oc, OwnerAuthContext) == 1


async def test_stored_tokens_are_hashed_not_plain(oc):
    r = await get_status(oc)
    raw = r.headers["set-cookie"].split(";")[0].split("=", 1)[1]
    db = await _db(oc)
    row = (await db.execute(sa.select(OwnerAuthContext))).scalar_one()
    assert row.token_hash != raw and raw not in json.dumps(row.token_hash) and len(row.token_hash) == 64
    assert r.json()["csrf_token"] not in (row.token_hash,)


async def test_status_with_wrong_origin_is_refused(oc):
    r = await get_status(oc, headers={"Origin": "https://evil.example.test"})
    assert r.status_code == 403 and codes(r) == "owner_origin_forbidden"
    assert (await get_status(oc, headers={"Origin": ORIGIN})).status_code == 200


# ── 번호 요청 ─────────────────────────────────────────────────────────────────────────────────

async def test_request_code_sends_only_to_owner_and_never_returns_code(oc, transport, clock, caplog):
    caplog.set_level(logging.DEBUG)
    csrf = await boot(oc)
    r = await request_code(oc, csrf)
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["code_sent"] is True and b["authenticated"] is False
    assert b["expires_at"] == iso(clock.now + timedelta(minutes=5))
    assert b["retry_after_seconds"] == 60
    assert CODE not in r.text and CODE not in json.dumps(dict(r.headers))
    assert len(transport.sent) == 1 and transport.sent[0]["To"] == OWNER and CODE in transport.sent[0].get_content()
    assert CODE not in caplog.text and SMTP_PASSWORD not in caplog.text


async def test_request_body_cannot_choose_recipient_or_smtp_host(oc, transport):
    csrf = await boot(oc)
    r = await post(oc, "request-code", csrf=csrf, body={"to": "attacker@example.test", "smtp_host": "evil.example.test", "recipient": "x@y.test"})
    assert r.status_code == 200
    assert [m["To"] for m in transport.sent] == [OWNER]


async def test_post_requires_exact_origin_and_csrf(oc, transport):
    csrf = await boot(oc)
    assert codes(await post(oc, "request-code", csrf=csrf, origin=None)) == "owner_origin_forbidden"
    assert codes(await post(oc, "request-code", csrf=csrf, origin="https://evil.example.test")) == "owner_origin_forbidden"
    assert codes(await post(oc, "request-code", csrf=csrf, origin=ORIGIN + "/")) == "owner_origin_forbidden"
    assert codes(await post(oc, "request-code", csrf=csrf, origin="http://owner.example.test")) == "owner_origin_forbidden"
    assert codes(await post(oc, "request-code", csrf=None)) == "owner_csrf_failed"
    assert codes(await post(oc, "request-code", csrf="wrong")) == "owner_csrf_failed"
    assert codes(await post(oc, "request-code", csrf=csrf[:-1] + ("A" if csrf[-1] != "A" else "B"))) == "owner_csrf_failed"
    assert transport.sent == []


async def test_post_without_any_cookie_is_csrf_failure(oc, transport):
    r = await post(oc, "request-code", csrf="anything")
    assert r.status_code == 403 and codes(r) == "owner_csrf_failed"
    assert transport.sent == []


async def test_csrf_token_of_another_browser_is_rejected(oc, transport, db_session):
    csrf_a = await boot(oc)
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as other:
        csrf_b = await boot(other)
        assert csrf_a != csrf_b
        assert codes(await post(other, "request-code", csrf=csrf_a)) == "owner_csrf_failed"
    assert transport.sent == []


# ── 번호 확인 ─────────────────────────────────────────────────────────────────────────────────

async def test_verify_success_rotates_cookie_and_csrf_and_sets_10_minute_session(oc, clock):
    csrf = await boot(oc)
    old_cookie = oc.cookies.get(svc.COOKIE_NAME)
    await request_code(oc, csrf)
    r = await verify(oc, csrf)
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["authenticated"] is True and b["code_sent"] is False
    assert b["expires_at"] == iso(clock.now + timedelta(minutes=10))
    assert b["csrf_token"] and b["csrf_token"] != csrf
    new_cookie = oc.cookies.get(svc.COOKIE_NAME)
    assert new_cookie and new_cookie != old_cookie
    low = r.headers["set-cookie"].lower()
    for attr in ("httponly", "secure", "samesite=strict", "path=/", "max-age=600"):
        assert attr in low
    assert r.headers["cache-control"] == "no-store"
    st = (await get_status(oc)).json()
    assert st["authenticated"] is True and st["csrf_token"] == b["csrf_token"]


async def test_old_context_is_dead_after_rotation(oc):
    csrf = await boot(oc)
    old_cookie = oc.cookies.get(svc.COOKIE_NAME)
    await request_code(oc, csrf)
    assert (await verify(oc, csrf)).status_code == 200
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, cookies={svc.COOKIE_NAME: old_cookie}) as stale:
        st = (await get_status(stale)).json()
        assert st["authenticated"] is False


async def test_wrong_code_five_times_discards_challenge(oc, transport):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    for left in (4, 3, 2, 1):
        r = await verify(oc, csrf, code="000000")
        assert r.status_code == 400 and codes(r) == "owner_code_invalid", r.text
        assert str(left) in r.json()["detail"]["message"]
    r = await verify(oc, csrf, code="000000")
    assert r.status_code == 403 and codes(r) == "owner_attempts_exceeded"
    r = await verify(oc, csrf, code=CODE)                       # 폐기 후에는 맞는 번호도 거절
    assert r.status_code == 403 and codes(r) == "owner_attempts_exceeded"
    assert (await get_status(oc)).json()["authenticated"] is False


async def test_four_wrong_then_correct_still_succeeds(oc):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    for _ in range(4):
        assert (await verify(oc, csrf, code="999999")).status_code == 400
    assert (await verify(oc, csrf)).status_code == 200


async def test_code_expires_exactly_at_five_minutes(oc, clock):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    clock.advance(299)
    st = (await get_status(oc)).json()
    assert st["code_sent"] is True
    clock.advance(1)
    assert (await get_status(oc)).json()["code_sent"] is False
    r = await verify(oc, csrf)
    assert r.status_code == 410 and codes(r) == "owner_code_expired"


async def test_code_just_before_expiry_is_accepted(oc, clock):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    clock.advance(299)
    assert (await verify(oc, csrf)).status_code == 200


async def test_code_is_single_use_even_with_old_cookie(oc):
    csrf = await boot(oc)
    old_cookie = oc.cookies.get(svc.COOKIE_NAME)
    await request_code(oc, csrf)
    assert (await verify(oc, csrf)).status_code == 200
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, cookies={svc.COOKIE_NAME: old_cookie}) as replay:
        r = await verify(replay, csrf)
        assert r.status_code == 409 and codes(r) == "owner_code_consumed"
    st = (await get_status(oc)).json()
    assert st["authenticated"] is True
    assert (await _count(oc, OwnerAuthContext)) == 2   # 이전(폐기)+새 세션 — 세션이 하나 더 만들어지지 않았다
    db = await _db(oc)
    live = (await db.execute(sa.select(sa.func.count()).select_from(OwnerAuthContext).where(
        OwnerAuthContext.authenticated_at.is_not(None), OwnerAuthContext.revoked_at.is_(None)))).scalar_one()
    assert live == 1


async def test_new_request_replaces_previous_code(oc, clock, monkeypatch):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    clock.advance(61)
    monkeypatch.setattr(svc, "_new_code", lambda: "654321")
    await request_code(oc, csrf)
    r = await verify(oc, csrf, code=CODE)
    assert r.status_code == 400 and codes(r) == "owner_code_invalid"
    assert (await verify(oc, csrf, code="654321")).status_code == 200


@pytest.mark.parametrize("body", [{}, {"code": 123456}, {"code": None}, {"code": "12345"}, {"code": "1234567"}, {"code": "abcdef"},
                                  {"code": "１２３４５６"}, {"code": " 135790"}, {"code": "135790\n"}, [], "x"])
async def test_malformed_codes_are_invalid_without_stack_or_422(oc, body):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    r = await post(oc, "verify-code", csrf=csrf, body=body)
    assert r.status_code == 400 and codes(r) == "owner_code_invalid", r.text
    assert CODE not in r.text


async def test_verify_without_challenge_is_invalid(oc):
    csrf = await boot(oc)
    r = await verify(oc, csrf)
    assert r.status_code == 400 and codes(r) == "owner_code_invalid"


async def test_unsent_or_failed_challenge_cannot_be_verified(oc):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    db = await _db(oc)
    for state in ("pending_send", "failed", "revoked"):
        await db.execute(sa.update(OwnerAuthChallenge).values(status=state, attempts=0))
        await db.commit()
        r = await verify(oc, csrf)
        assert r.status_code == 400 and codes(r) == "owner_code_invalid", state
    assert (await get_status(oc)).json()["authenticated"] is False


# ── 세션 10분·로그아웃 ────────────────────────────────────────────────────────────────────────

async def test_session_is_absolute_ten_minutes_without_renewal(oc, clock):
    csrf = await login(oc)
    clock.advance(599)
    st = (await get_status(oc)).json()
    assert st["authenticated"] is True
    clock.advance(1)
    st = (await get_status(oc)).json()
    assert st["authenticated"] is False and st["expires_at"] is None


async def test_logout_revokes_server_session_deletes_cookie_and_keeps_counters(oc, transport, clock):
    csrf = await login(oc)
    old = oc.cookies.get(svc.COOKIE_NAME)
    assert codes(await post(oc, "logout", csrf=None)) == "owner_csrf_failed"
    assert codes(await post(oc, "logout", csrf=csrf, origin="https://evil.example.test")) == "owner_origin_forbidden"
    r = await post(oc, "logout", csrf=csrf)
    assert r.status_code == 200 and r.json()["authenticated"] is False and r.json()["csrf_token"] is None
    assert "max-age=0" in r.headers["set-cookie"].lower() or "expires=" in r.headers["set-cookie"].lower()
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, cookies={svc.COOKIE_NAME: old}) as stale:
        assert (await get_status(stale)).json()["authenticated"] is False        # 서버 쪽에서도 폐기됨
    # 로그아웃이 소유자 시간당 발송 기록을 지우지 않는다(재발송 60초는 브라우저 context 별 정책이라 새 context 는 즉시 가능)
    csrf2 = await boot(oc)
    r = await request_code(oc, csrf2)
    assert r.status_code == 200
    assert len(transport.sent) == 2 and len(await _send_stamps(oc)) == 2


async def test_logout_without_cookie_is_idempotent_after_origin_check(oc):
    r = await post(oc, "logout", csrf=None)
    assert r.status_code == 200 and r.json()["authenticated"] is False
    assert codes(await post(oc, "logout", csrf=None, origin="https://evil.example.test")) == "owner_origin_forbidden"


async def test_reauth_in_same_browser_replaces_existing_session(oc, clock):
    csrf = await login(oc)
    first = oc.cookies.get(svc.COOKIE_NAME)
    clock.advance(61)
    assert (await request_code(oc, csrf)).status_code == 200
    r = await verify(oc, csrf)
    assert r.status_code == 200
    second = oc.cookies.get(svc.COOKIE_NAME)
    assert second != first
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, cookies={svc.COOKIE_NAME: first}) as stale:
        assert (await get_status(stale)).json()["authenticated"] is False


# ── 재발송·소유자 시간 한도·앱 전체 한도 ──────────────────────────────────────────────────────

async def _send_stamps(oc) -> list:
    db = await _db(oc)
    row = (await db.execute(sa.select(OwnerAuthLimit).where(OwnerAuthLimit.key == svc.LIMIT_SEND)
                            .execution_options(populate_existing=True))).scalar_one()
    return json.loads(row.stamps)


async def test_resend_wait_60_seconds_is_per_browser_context_not_global(oc, transport, clock):
    """원 승인: 재발송 60초는 동일 브라우저 context 에만. 다른 브라우저는 60초 전에도 소유자 시간 한도 안에서 요청할 수 있다."""
    csrf = await boot(oc)
    assert (await request_code(oc, csrf)).status_code == 200
    clock.advance(30)
    r = await request_code(oc, csrf)                                                     # 같은 브라우저: 차단
    assert r.status_code == 429 and codes(r) == "owner_rate_limited" and r.headers["retry-after"] == "30"
    assert (await get_status(oc)).json()["retry_after_seconds"] == 30
    assert len(transport.sent) == 1 and len(await _send_stamps(oc)) == 1                  # 차단된 요청은 한도를 소모하지 않는다
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as fresh:   # 다른 브라우저: 60초 전이라도 가능
        csrf2 = await boot(fresh)
        assert (await get_status(fresh)).json()["retry_after_seconds"] == 0
        r = await request_code(fresh, csrf2)
        assert r.status_code == 200, r.text
        assert r.json()["retry_after_seconds"] == 60                                      # 자기 context 의 재발송 대기만 표시
        r = await request_code(fresh, csrf2)                                              # 그 브라우저의 재전송도 차단
        assert r.status_code == 429 and r.headers["retry-after"] == "60"
    assert len(transport.sent) == 2 and len(await _send_stamps(oc)) == 2                  # 소유자 시간 한도에는 둘 다 반영
    clock.advance(30)                                                                     # 첫 브라우저 기준 60초 경과
    assert (await request_code(oc, csrf)).status_code == 200
    assert len(transport.sent) == 3


async def test_owner_hourly_limit_is_not_reset_by_new_browsers_logout_or_relogin(oc, transport, clock):
    """5회/시간 한도: 새 context·쿠키·로그아웃·재인증으로 초기화되지 않는다(60초 대기는 브라우저별이지만 총량은 소유자 전체)."""
    for i in range(5):
        async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as b:
            assert (await request_code(b, await boot(b))).status_code == 200, i
    assert len(transport.sent) == 5
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as sixth:
        csrf = await boot(sixth)
        r = await request_code(sixth, csrf)
        assert r.status_code == 429 and codes(r) == "owner_rate_limited" and r.headers["retry-after"] == "3600"
        assert (await get_status(sixth)).json()["retry_after_seconds"] == 3600
        await post(sixth, "logout", csrf=csrf)
        csrf = await boot(sixth)                                                          # 로그아웃 뒤 새 context
        assert (await request_code(sixth, csrf)).status_code == 429
    assert len(transport.sent) == 5 and len(await _send_stamps(oc)) == 5


async def test_five_sends_per_hour_for_whole_owner(oc, transport, clock):
    csrf = await boot(oc)
    for _ in range(5):
        assert (await request_code(oc, csrf)).status_code == 200
        clock.advance(61)
    r = await request_code(oc, csrf)
    assert r.status_code == 429 and codes(r) == "owner_rate_limited"
    assert r.headers["retry-after"] == str(3600 - 305)
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN) as fresh:
        r = await request_code(fresh, await boot(fresh))
        assert r.status_code == 429
    assert len(transport.sent) == 5
    clock.advance(3600 - 305)
    assert codes(await request_code(oc, csrf)) == "owner_csrf_failed"      # 인증 전 context 는 1시간 뒤 만료 → 상태 조회로 새로 받는다
    csrf = await boot(oc)
    assert (await request_code(oc, csrf)).status_code == 200


async def test_auth_endpoints_are_limited_to_30_per_minute_but_general_api_is_not(oc, clock):
    for _ in range(30):
        assert (await get_status(oc)).status_code == 200
    r = await get_status(oc)
    assert r.status_code == 429 and codes(r) == "owner_rate_limited" and r.headers["retry-after"] == "60"
    assert r.headers["cache-control"] == "no-store"
    r = await post(oc, "verify-code", csrf="x", body={"code": CODE})
    assert r.status_code == 429
    for _ in range(40):                                        # 일반 API 는 이 제한을 받지 않는다
        assert (await oc.get(f"{BASE}/accounts")).status_code == 200
    clock.advance(59)
    assert (await get_status(oc)).status_code == 429
    clock.advance(1)
    assert (await get_status(oc)).status_code == 200


# ── 메일 실패 ─────────────────────────────────────────────────────────────────────────────────

async def test_not_sent_failure_reports_error_releases_reservation_and_leaves_no_usable_code(oc, transport, clock, caplog):
    caplog.set_level(logging.DEBUG)
    csrf = await boot(oc)
    transport.mode = "not_sent"
    r = await request_code(oc, csrf)
    assert r.status_code == 502 and codes(r) == "owner_mail_unavailable"
    assert SMTP_PASSWORD not in r.text and CODE not in r.text and SMTP_PASSWORD not in caplog.text and CODE not in caplog.text
    assert (await verify(oc, csrf)).status_code == 400
    assert (await get_status(oc)).json()["code_sent"] is False and (await get_status(oc)).json()["retry_after_seconds"] == 0
    transport.mode = "ok"
    assert (await request_code(oc, csrf)).status_code == 200          # 예약이 정리되어 바로 재시도 가능


async def test_unknown_outcome_keeps_wait_and_quota_and_is_never_reported_as_success(oc, transport, clock):
    csrf = await boot(oc)
    transport.mode = "unknown"
    r = await request_code(oc, csrf)
    assert r.status_code == 502 and codes(r) == "owner_mail_unavailable"
    assert SMTP_PASSWORD not in r.text
    assert r.headers["retry-after"] == "60"
    transport.mode = "ok"
    r = await request_code(oc, csrf)                                   # 자동 재발송 없음, 대기 유지
    assert r.status_code == 429 and transport.sent == []
    db = await _db(oc)
    row = (await db.execute(sa.select(OwnerAuthChallenge).order_by(OwnerAuthChallenge.id.desc()))).scalars().first()
    assert row.status == "unknown"
    assert (await verify(oc, csrf)).status_code == 200                 # 메일이 실제 도착했을 수 있으므로 번호 확인은 허용


async def _latest_status(oc) -> str:
    db = await _db(oc)
    row = (await db.execute(sa.select(OwnerAuthChallenge).order_by(OwnerAuthChallenge.id.desc())
                            .execution_options(populate_existing=True))).scalars().first()
    return row.status


async def test_state_save_failure_after_mail_sent_is_unknown_outcome_not_plain_500(oc, transport, clock, monkeypatch, caplog):
    """메일은 이미 나갔는데 결과 저장(_finish_send)이 계속 실패: 일반 500/미발송 오해 대신 기존 결과 불명 계약(502+Retry-After 60)."""
    caplog.set_level(logging.DEBUG)
    csrf = await boot(oc)
    real_finish = svc._finish_send

    async def broken(*a, **k):
        raise RuntimeError("synthetic db outage " + SMTP_PASSWORD)

    monkeypatch.setattr(svc, "_finish_send", broken)
    r = await request_code(oc, csrf)
    assert r.status_code == 502 and codes(r) == "owner_mail_unavailable", r.text
    assert r.headers["retry-after"] == "60" and r.headers["cache-control"] == "no-store"
    assert "확인하지 못했습니다" in r.json()["detail"]["message"] and "않았습니다" not in r.json()["detail"]["message"]
    assert SMTP_PASSWORD not in r.text and CODE not in r.text and SMTP_PASSWORD not in caplog.text and CODE not in caplog.text
    assert len(transport.sent) == 1                                                       # 실제로는 1통 발송됨
    monkeypatch.setattr(svc, "_finish_send", real_finish)                                 # 장애 해소
    r = await request_code(oc, csrf)                                                      # 자동 재발송 없음, 한도·대기 유지
    assert r.status_code == 429 and len(transport.sent) == 1 and len(await _send_stamps(oc)) == 1
    assert (await verify(oc, csrf)).status_code == 400                                    # 저장 전(pending_send)에는 확인 불가
    clock.advance(121)                                                                    # 오래된 pending_send 는 결과 불명으로 정리되어 번호 확인 가능
    db = await _db(oc)
    await svc._cleanup(db, clock.now)
    await db.commit()
    assert await _latest_status(oc) == "unknown"
    assert (await verify(oc, csrf)).status_code == 200


async def test_transient_state_save_failure_is_retried_once_and_recorded_unknown(oc, transport, monkeypatch):
    csrf = await boot(oc)
    real, calls = svc._finish_send, []

    async def flaky(db, ch_id, ts, outcome):
        calls.append(outcome)
        if len(calls) == 1:
            raise RuntimeError("synthetic transient failure")
        return await real(db, ch_id, ts, outcome)

    monkeypatch.setattr(svc, "_finish_send", flaky)
    r = await request_code(oc, csrf)
    assert r.status_code == 502 and codes(r) == "owner_mail_unavailable" and r.headers["retry-after"] == "60"
    assert calls == ["sent", "unknown"] and len(transport.sent) == 1
    assert await _latest_status(oc) == "unknown" and len(await _send_stamps(oc)) == 1
    assert (await verify(oc, csrf)).status_code == 200                                    # 메일이 도착했을 수 있으므로 확인 허용


async def test_verify_success_survives_status_lookup_failure_after_commit(oc, monkeypatch):
    """번호 소비 커밋 뒤 응답용 상태 조회가 실패해도 쿠키/성공 응답을 잃지 않는다(재시도하면 이미 사용됨)."""
    csrf = await boot(oc)
    old_cookie = oc.cookies.get(svc.COOKIE_NAME)
    await request_code(oc, csrf)
    real = svc.build_status

    async def broken_after_auth(db, ctx, now):
        if ctx is not None and ctx.authenticated_at is not None:
            raise RuntimeError("synthetic status lookup outage")
        return await real(db, ctx, now)

    monkeypatch.setattr(svc, "build_status", broken_after_auth)
    r = await verify(oc, csrf)
    assert r.status_code == 200, r.text
    b = r.json()
    assert set(b) == {"enabled", "authenticated", "code_sent", "recipient", "expires_at", "retry_after_seconds", "csrf_token"}
    assert b["authenticated"] is True and b["code_sent"] is False and b["csrf_token"] and b["csrf_token"] != csrf
    assert "max-age=600" in r.headers["set-cookie"].lower() and r.headers["cache-control"] == "no-store"
    monkeypatch.setattr(svc, "build_status", real)
    st = (await get_status(oc)).json()
    assert st["authenticated"] is True and st["csrf_token"] == b["csrf_token"]
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, cookies={svc.COOKIE_NAME: old_cookie}) as replay:
        assert (await verify(replay, csrf)).status_code == 409                            # 번호는 한 번만 소비


async def test_verify_commit_failure_is_not_reported_as_success_and_code_stays_usable(oc, monkeypatch):
    csrf = await boot(oc)
    await request_code(oc, csrf)
    db = await _db(oc)
    real_commit = db.commit
    state = {"fail": True}

    async def failing_commit():
        if state["fail"] and any(isinstance(o, OwnerAuthChallenge) and o.status == "consumed"
                                 for o in db.sync_session.identity_map.values()):
            await db.rollback()                                                           # 실제 commit 실패 뒤 세션이 롤백되는 것과 같다
            raise RuntimeError("synthetic commit failure")
        return await real_commit()

    monkeypatch.setattr(db, "commit", failing_commit)
    async with AsyncClient(transport=ASGITransport(app=app, raise_app_exceptions=False), base_url=ORIGIN, cookies=oc.cookies) as c:
        r = await verify(c, csrf)
    assert r.status_code >= 500 and "set-cookie" not in r.headers
    assert (await _count(oc, OwnerAuthContext)) == 1                                      # 새 세션이 만들어지지 않았다
    state["fail"] = False
    assert (await get_status(oc)).json()["authenticated"] is False
    assert await _latest_status(oc) == "sent"
    assert (await verify(oc, csrf)).status_code == 200                                    # 번호는 소비되지 않았으므로 재입력 가능


async def test_secrets_never_in_responses_or_logs(oc, transport, caplog):
    caplog.set_level(logging.DEBUG)
    csrf = await login(oc)
    await post(oc, "logout", csrf=csrf)
    assert CODE not in caplog.text and SMTP_PASSWORD not in caplog.text and SECRET not in caplog.text


# ── 백업 경로 권한 ────────────────────────────────────────────────────────────────────────────

def bk(path):
    return f"{BASE}/backups/{path}"


async def session_headers(c, csrf):
    return {"Origin": ORIGIN, "X-CSRF-Token": csrf}


async def test_backup_matrix_key_only_session_only_neither(oc, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", API_KEY)
    # 아무것도 없음 — 인증 수단이 준비되어 있으므로 401 owner_auth_required
    for m, p in (("GET", "download"), ("POST", "preview"), ("POST", "restore")):
        r = await oc.request(m, bk(p), content=b"x")
        assert r.status_code == 401 and codes(r) == "owner_auth_required", (p, r.text)
        assert r.headers["cache-control"] == "no-store"
    # 키만 — 기존 서버 호출 경로 유지(인증 통과 후 파일 검증에서 거절)
    r = await oc.post(bk("preview"), content=b"garbage", headers={"X-API-Key": API_KEY})
    assert r.status_code == 422 and codes(r) == "bad_zip"
    r = await oc.get(bk("download"), headers={"X-API-Key": API_KEY})
    assert r.status_code == 501 and codes(r) == "unsupported_db"          # SQLite 라 PostgreSQL 전용 거절 — 인증은 통과
    # 틀린 키
    r = await oc.get(bk("download"), headers={"X-API-Key": "wrong"})
    assert r.status_code == 401 and codes(r) == "invalid_api_key"
    # 세션만(키 없음)
    csrf = await login(oc)
    h = await session_headers(oc, csrf)
    r = await oc.post(bk("preview"), content=b"garbage", headers=h)
    assert r.status_code == 422 and codes(r) == "bad_zip"
    r = await oc.get(bk("download"))
    assert r.status_code == 501 and codes(r) == "unsupported_db"
    # 틀린 키 + 유효 세션 → 세션과 무관하게 401
    for m, p in (("GET", "download"), ("POST", "preview"), ("POST", "restore")):
        r = await oc.request(m, bk(p), content=b"x", headers={**h, "X-API-Key": "wrong"})
        assert r.status_code == 401 and codes(r) == "invalid_api_key", p
    r = await oc.get(bk("download"), headers={"X-API-Key": ""})            # 빈 값도 '명시된 틀린 키'
    assert r.status_code == 401 and codes(r) == "invalid_api_key"
    # 유효 키 + 유효 세션 → 키 경로(CSRF 불필요)
    r = await oc.post(bk("preview"), content=b"garbage", headers={"X-API-Key": API_KEY})
    assert r.status_code == 422


async def test_session_preview_and_restore_require_csrf_and_origin(oc, monkeypatch):
    csrf = await login(oc)
    h = await session_headers(oc, csrf)
    for p in ("preview", "restore"):
        r = await oc.post(bk(p), content=b"x", headers={"Origin": ORIGIN})
        assert r.status_code == 403 and codes(r) == "owner_csrf_failed", p
        r = await oc.post(bk(p), content=b"x", headers={"Origin": ORIGIN, "X-CSRF-Token": "wrong"})
        assert codes(r) == "owner_csrf_failed"
        r = await oc.post(bk(p), content=b"x", headers={"X-CSRF-Token": csrf})
        assert r.status_code == 403 and codes(r) == "owner_origin_forbidden"
        r = await oc.post(bk(p), content=b"x", headers={"Origin": "https://evil.example.test", "X-CSRF-Token": csrf})
        assert codes(r) == "owner_origin_forbidden"
    # 올바른 CSRF/origin 이면 인증을 통과하고 기존 계약(확인 헤더/토큰)이 그대로 적용된다
    r = await oc.post(bk("restore"), content=b"x", headers=h)
    assert r.status_code == 400 and codes(r) == "confirm_required"
    r = await oc.post(bk("restore"), content=b"x", headers={**h, "X-Backup-Confirm": "RESTORE"})
    assert r.status_code == 400 and codes(r) == "bad_token"         # 인증 완료가 복원 승인 토큰을 대신하지 않는다
    # 다운로드(GET)는 CSRF 불필요하지만 다른 origin 이 명시되면 거절
    r = await oc.get(bk("download"), headers={"Origin": "https://evil.example.test"})
    assert r.status_code == 403 and codes(r) == "owner_origin_forbidden"


async def test_session_expired_and_pre_auth_context_are_distinguished(oc, clock):
    csrf = await boot(oc)
    r = await oc.get(bk("download"))                                          # 인증 전 context 는 세션이 아니다
    assert r.status_code == 401 and codes(r) == "owner_auth_required"
    await request_code(oc, csrf)
    csrf = (await verify(oc, csrf)).json()["csrf_token"]
    clock.advance(599)
    assert (await oc.get(bk("download"))).status_code == 501                  # 인증 통과(SQLite 거절)
    assert (await oc.get(bk("download"))).status_code == 501                  # 사용해도 연장되지 않음
    clock.advance(1)
    r = await oc.get(bk("download"))
    assert r.status_code == 401 and codes(r) == "owner_auth_expired"
    r = await oc.post(bk("preview"), content=b"x", headers=await session_headers(oc, csrf))
    assert r.status_code == 401 and codes(r) == "owner_auth_expired"


async def test_logged_out_session_cannot_download(oc):
    csrf = await login(oc)
    old = oc.cookies.get(svc.COOKIE_NAME)
    await post(oc, "logout", csrf=csrf)
    async with AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, cookies={svc.COOKIE_NAME: old}) as stale:
        r = await stale.get(bk("download"))
        assert r.status_code == 401 and codes(r) == "owner_auth_required"


async def test_both_methods_disabled_keeps_existing_403(oc, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", "")
    owner_settings(monkeypatch, OWNER_AUTH_ENABLED=False)
    for m, p in (("GET", "download"), ("POST", "preview"), ("POST", "restore")):
        for hdr in ({}, {"X-API-Key": "anything"}):
            r = await oc.request(m, bk(p), content=b"x", headers=hdr)
            assert r.status_code == 403 and codes(r) == "backup_disabled", (p, hdr)


async def test_owner_only_mode_without_api_key_still_requires_session(oc, monkeypatch):
    # API_KEY 미설정 + 소유자 인증 켜짐: 키 헤더는 유효할 수 없다
    r = await oc.get(bk("download"), headers={"X-API-Key": "anything"})
    assert r.status_code == 401 and codes(r) == "invalid_api_key"
    r = await oc.get(bk("download"))
    assert r.status_code == 401 and codes(r) == "owner_auth_required"


async def test_api_key_only_mode_when_owner_auth_disabled_keeps_key_path(oc, monkeypatch):
    owner_settings(monkeypatch, OWNER_AUTH_ENABLED=False)
    monkeypatch.setattr(config_module.settings, "API_KEY", API_KEY)
    r = await oc.post(bk("preview"), content=b"garbage", headers={"X-API-Key": API_KEY})
    assert r.status_code == 422
    r = await oc.post(bk("preview"), content=b"garbage")
    assert r.status_code == 401 and codes(r) == "owner_auth_required"
    r = await oc.post(bk("preview"), content=b"garbage", headers={"X-API-Key": "wrong"})
    assert r.status_code == 401 and codes(r) == "invalid_api_key"


async def test_session_does_not_open_general_api_or_other_paths(oc, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", API_KEY)
    csrf = await login(oc)
    for m, p in (("GET", "/accounts"), ("GET", "/transactions"), ("GET", "/dashboard"), ("POST", "/accounts"),
                 ("GET", "/backups/download/"), ("POST", "/backups/preview/"), ("DELETE", "/backups/preview"),
                 ("PUT", "/backups/restore"), ("GET", "/backups"), ("GET", "/backups/download/x"),
                 ("POST", "/owner-auth/status"), ("GET", "/owner-auth/request-code"), ("GET", "/owner-auth/status/"),
                 ("PUT", "/owner-auth/logout"), ("GET", "/owner-auth/unknown")):
        r = await oc.request(m, f"{BASE}{p}", content=b"x", headers={"Origin": ORIGIN, "X-CSRF-Token": csrf})
        assert r.status_code == 401 and r.json()["detail"] == "Invalid or missing API key", (m, p, r.status_code, r.text[:120])
    assert (await oc.get(f"{BASE}/health")).status_code == 200


async def test_similar_paths_and_redirects_do_not_leak_or_write_without_auth(oc, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", "")           # 개발 모드: 미들웨어는 통과시키되 라우트가 닫는다
    for m, p in (("GET", "/backups/download/"), ("POST", "/backups/restore/"), ("POST", "/backups/preview/")):
        r = await oc.request(m, f"{BASE}{p}", content=b"x", follow_redirects=True)
        assert r.status_code == 401 and codes(r) == "owner_auth_required", (m, p, r.status_code)
        assert r.headers.get("content-type", "").startswith("application/json")
    for m, p in (("DELETE", "/backups/download"), ("PUT", "/backups/preview"), ("GET", "/backups/restore"), ("HEAD", "/backups/download")):
        r = await oc.request(m, f"{BASE}{p}")
        assert r.status_code in (404, 405) and not r.content.startswith(b"PK"), (m, p, r.status_code)


async def test_general_api_policy_unchanged_with_owner_auth_enabled(oc, monkeypatch):
    assert (await oc.get(f"{BASE}/accounts")).status_code == 200            # API_KEY 미설정 개발 모드 유지
    monkeypatch.setattr(config_module.settings, "API_KEY", API_KEY)
    assert (await oc.get(f"{BASE}/accounts")).status_code == 401
    assert (await oc.get(f"{BASE}/accounts", headers={"X-API-Key": API_KEY})).status_code == 200
    assert (await oc.get(f"{BASE}/health")).status_code == 200


async def test_wrong_explicit_key_is_refused_on_owner_auth_paths_too(oc, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", API_KEY)
    r = await oc.get(URL("status"), headers={"X-API-Key": "wrong"})
    assert r.status_code == 401
    assert (await oc.get(URL("status"))).status_code == 200                  # 키 없는 브라우저는 부트스트랩 가능
    assert (await oc.get(URL("status"), headers={"X-API-Key": API_KEY})).status_code == 200


# ── 합성 상태 모델 ────────────────────────────────────────────────────────────────────────────

async def test_new_code_is_six_digits_and_uses_secrets():
    import re
    import app.services.owner_auth_service as real
    from importlib import reload  # noqa: F401
    vals = {real._new_code() for _ in range(50)}
    assert all(re.fullmatch(r"[0-9]{6}", v) for v in vals) and len(vals) > 1


async def test_status_response_shape_is_exact(oc):
    r = await get_status(oc)
    assert set(r.json()) == {"enabled", "authenticated", "code_sent", "recipient", "expires_at", "retry_after_seconds", "csrf_token"}
    csrf = r.json()["csrf_token"]
    r = await request_code(oc, csrf)
    assert set(r.json()) == {"enabled", "authenticated", "code_sent", "recipient", "expires_at", "retry_after_seconds", "csrf_token"}
    assert r.json()["expires_at"].endswith("Z") and isinstance(r.json()["retry_after_seconds"], int)


async def test_expired_metadata_is_cleaned_but_live_state_is_not(oc, clock, db_session):
    csrf = await login(oc)
    db = await _db(oc)
    old = clock.now - timedelta(days=3)
    await db.execute(sa.insert(OwnerAuthContext), [{"token_hash": f"{i:064d}", "created_at": old, "expires_at": old} for i in range(3)])
    await db.commit()
    assert await _count(oc, OwnerAuthContext) >= 4
    clock.advance(61)
    assert (await request_code(oc, csrf)).status_code == 200
    db = await _db(oc)
    hashes = {h for (h,) in (await db.execute(sa.select(OwnerAuthContext.token_hash))).all()}
    assert not any(h == f"{i:064d}" for i in range(3) for h in hashes)
    assert (await get_status(oc)).json()["authenticated"] is True                  # 유효 세션 유지
    assert (await _count(oc, OwnerAuthLimit)) >= 2                               # 유효 카운터 유지


async def test_auth_tables_are_not_part_of_ledger_metadata_or_backup_order():
    from app.services import backup_format as bf
    names = {"owner_auth_contexts", "owner_auth_challenges", "owner_auth_limits"}
    assert names == set(OwnerAuthBase.metadata.tables)
    assert not names & set(Base.metadata.tables) and not names & set(bf.TABLE_ORDER)
    for t in OwnerAuthBase.metadata.tables.values():
        assert all(fk.column.table.name in names for c in t.columns for fk in c.foreign_keys)    # 장부 FK 없음
    for t in Base.metadata.tables.values():
        assert all(fk.column.table.name not in names for c in t.columns for fk in c.foreign_keys)
