"""전체 장부 삭제(앱 안 버튼) 서비스.

- 미리보기: 쓰지 않는다(PostgreSQL 읽기 전용 트랜잭션). 21개 장부 테이블의 건수·전체 행 digest·id 시퀀스 상태와 실제 DB
  신원으로 만든 표식을 서명한 '삭제 전용' 확인 토큰을 돌려준다. 복원 미리보기 토큰과는 서명 영역이 달라 서로 대신할 수 없다.
- 삭제: 단일 트랜잭션. 짧은 lock/statement timeout, 21개 장부 표 ACCESS EXCLUSIVE + 보존 4표(인증 3 + alembic_version)
  SHARE 잠금을 먼저 잡고, 잠금 아래에서 구조·상태를 미리보기와 다시 대조한 뒤 고정된 21개 표(스키마 한정, ONLY)만
  TRUNCATE ... CONTINUE IDENTITY RESTRICT 한다(CASCADE 없음). 커밋 전에 21표가 비었고 보존 표·시퀀스·구조가 그대로인지
  다시 검증하고, 하나라도 어긋나면 전부 롤백한다. 커밋 이후에는 별도 연결로 읽기 전용 확인을 한다.
- 결과 분류: 커밋 전 실패(롤백 확인됨 / 롤백 확인 못 함), 커밋 시도 중 실패(저장 여부 불명, 자동 재시도 없음),
  커밋 확정 뒤 정리·확인 실패(삭제는 확정, cleanup_error 로만 표시).
오류와 로그에는 건수만 남기고 행 값·인증 해시·비밀·원 SQL 오류 문구를 넣지 않는다.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import re
import time

import sqlalchemy as sa
from sqlalchemy.exc import DBAPIError

from app.services import backup_format as bf
from app.services.financial_lock_service import acquire_financial_lock
from app.services import backup_service as bs
from app.services.backup_format import BackupError, TABLE_ORDER

logger = logging.getLogger("app.ledger_reset")

PURPOSE = "ledger_reset"
TOKEN_TTL_SECONDS = bs.TOKEN_TTL_SECONDS
RESET_DB_REVISION = bf.HEAD_DB_REVISION           # 기본(현재 head) 리비전
RESET_DB_REVISIONS = bf.RESET_DB_REVISIONS        # Baseline A supports schema0016 only; auth tables remain preserved.
AUTH_TABLES: tuple[str, ...] = tuple(bf.AUTH_TABLE_COLUMNS)
PRESERVED_TABLES: tuple[str, ...] = AUTH_TABLES + ("alembic_version",)
ALLOWED_TABLES = frozenset(TABLE_ORDER) | frozenset(PRESERVED_TABLES)
LOCK_TIMEOUT = "2s"
STATEMENT_TIMEOUT = "30s"
_SCHEMA_RE = re.compile(r"[a-z_][a-z0-9_]{0,62}")


async def _checkpoint(name: str, conn=None) -> None:
    """테스트 전용 관찰 지점(운영에서는 아무 일도 하지 않는다)."""
    return None


# ── 확인 토큰(삭제 전용) ──────────────────────────────────────────────────────────────────────

def _sign(body: str) -> str:
    # 복원 토큰과 같은 서버 비밀에서 파생하되 용도 접두어로 서명 영역을 분리한다(새 암호 설계 없음, HMAC-SHA256).
    mac = hmac.new(bs._key(), (PURPOSE + "\x00" + body).encode(), hashlib.sha256).digest()
    return bs._b64(mac)


def make_token(identity: str, marker: str, now: float | None = None, rev: str = RESET_DB_REVISION) -> str:
    now = time.time() if now is None else now
    body = bs._b64(json.dumps({
        "v": 1, "pu": PURPOSE, "db": identity, "rev": rev, "mk": marker, "exp": int(now) + TOKEN_TTL_SECONDS,
    }, sort_keys=True).encode())
    return f"{body}.{_sign(body)}"


def verify_token(token: str, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    bad = BackupError("bad_token", "삭제 확인 토큰이 올바르지 않습니다. 새로 미리보기를 해 주세요. 변경된 내용은 없습니다.", 400)
    try:
        body, sig = token.split(".")
        if not hmac.compare_digest(sig, _sign(body)):
            raise bad
        claims = json.loads(bs._unb64(body))
    except BackupError:
        raise
    except Exception:
        raise bad from None
    if not isinstance(claims, dict) or claims.get("v") != 1 or claims.get("pu") != PURPOSE or claims.get("rev") not in RESET_DB_REVISIONS:
        raise bad
    try:
        expired = int(claims.get("exp", 0)) < now
    except (TypeError, ValueError):
        raise bad from None
    if expired:
        raise BackupError("token_expired", "삭제 확인 토큰이 만료되었습니다. 새로 미리보기를 해 주세요. 변경된 내용은 없습니다.", 409)
    return claims


# ── 구조 검사(카탈로그 읽기 전용) ─────────────────────────────────────────────────────────────

_NS = "(SELECT oid FROM pg_namespace WHERE nspname = :s)"
_Q_RELATIONS = f"SELECT c.relname, c.relkind::text, c.relispartition, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c WHERE c.relnamespace = {_NS}"
_Q_FKS = (
    "SELECT cn.nspname, cl.relname, fn.nspname, fr.relname FROM pg_constraint con "
    "JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace cn ON cn.oid = cl.relnamespace "
    "JOIN pg_class fr ON fr.oid = con.confrelid JOIN pg_namespace fn ON fn.oid = fr.relnamespace "
    "WHERE con.contype = 'f' AND (cn.nspname = :s OR fn.nspname = :s)")
_Q_TRIGGERS = f"SELECT count(*) FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid WHERE c.relnamespace = {_NS} AND NOT tg.tgisinternal"
_Q_INHERIT = f"SELECT count(*) FROM pg_inherits i JOIN pg_class c ON c.oid IN (i.inhrelid, i.inhparent) WHERE c.relnamespace = {_NS}"
_Q_RULES = f"SELECT count(*) FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class WHERE c.relnamespace = {_NS} AND c.relkind = 'r'"
_Q_POLICIES = f"SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = {_NS}"
_Q_DEP_VIEWS = (
    "SELECT count(*) FROM pg_rewrite r JOIN pg_depend d ON d.objid = r.oid AND d.classid = 'pg_rewrite'::regclass "
    "AND d.refclassid = 'pg_class'::regclass JOIN pg_class t ON t.oid = d.refobjid JOIN pg_class v ON v.oid = r.ev_class "
    f"WHERE t.relnamespace = {_NS} AND t.relkind = 'r' AND v.relkind IN ('v', 'm')")
_Q_COLUMNS = (
    "SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity::text, a.attgenerated::text, "
    "pg_get_expr(d.adbin, d.adrelid) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid "
    "LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum "
    f"WHERE c.relnamespace = {_NS} AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum")
_Q_CONSTRAINTS = (
    "SELECT cl.relname, con.conname, con.contype::text, con.condeferrable, con.condeferred, con.convalidated, pg_get_constraintdef(con.oid, false) "
    f"FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid WHERE cl.relnamespace = {_NS} AND cl.relkind = 'r'")
_Q_INDEXES = (
    "SELECT t.relname, i.relname, pg_get_indexdef(ix.indexrelid) FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid "
    f"JOIN pg_class t ON t.oid = ix.indrelid WHERE t.relnamespace = {_NS}")


def _sha(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()


async def _structure(conn, schema: str) -> str:
    """허용된 금융·인증 표 + alembic_version 외의 것이 있거나 TRUNCATE 가 다른 객체로 번질 수 있으면 거절한다.
    통과하면 구조 지문을 돌려준다(커밋 전 재검증용). 거절 사유는 코드만 남긴다."""
    p = {"s": schema}

    async def rows(sql: str):
        return (await conn.execute(sa.text(sql), p)).all()

    async def scalar(sql: str) -> int:
        return (await conn.execute(sa.text(sql), p)).scalar_one()

    reasons: list[str] = []

    def add(r: str) -> None:
        if r not in reasons:
            reasons.append(r)

    fin = set(TABLE_ORDER)
    seen_tables: set[str] = set()
    for name, kind, ispart, rls, frls in await rows(_Q_RELATIONS):
        if kind == "r":
            seen_tables.add(name)
            if name not in ALLOWED_TABLES:
                add("unexpected_table")
            if rls or frls:
                add("row_security_present")
        elif kind in ("v", "m", "f", "c"):
            add("unexpected_relation")
        if kind == "p" or ispart:
            add("partition_present")
    if not ALLOWED_TABLES <= seen_tables:
        add("missing_table")
    for cn, cl, fn, fr in await rows(_Q_FKS):
        if cn != schema or fn != schema:
            add("external_fk")
        elif (cl in fin) != (fr in fin):
            add("fk_crosses_financial_boundary")
    if await scalar(_Q_TRIGGERS):
        add("trigger_present")
    if await scalar(_Q_INHERIT):
        add("inheritance_present")
    if await scalar(_Q_RULES):
        add("rule_present")
    if await scalar(_Q_POLICIES):
        add("row_security_present")
    if await scalar(_Q_DEP_VIEWS):
        add("dependent_view")
    if reasons:
        raise BackupError(
            "unsupported_structure",
            "이 DB 구조는 안전하게 전체 삭제할 수 없어 중단했습니다(" + ", ".join(reasons) + "). 변경된 내용은 없습니다.", 409)
    # TRUNCATE 는 인덱스를 다시 만들어 카탈로그 행 순서가 바뀔 수 있으므로 정렬해서 지문을 만든다.
    return _sha([sorted([str(list(r)) for r in await rows(q)]) for q in (_Q_COLUMNS, _Q_CONSTRAINTS, _Q_INDEXES)])


# ── 상태 표식 ─────────────────────────────────────────────────────────────────────────────────

async def _identity(conn) -> tuple[str, str]:
    row = (await conn.execute(sa.text(
        "SELECT current_database(), (SELECT oid FROM pg_database WHERE datname = current_database()), current_schema(), "
        "(SELECT oid FROM pg_namespace WHERE nspname = current_schema())"))).one()
    schema = str(row[2])
    if not _SCHEMA_RE.fullmatch(schema):
        raise BackupError("unsupported_structure", "스키마 이름이 지원 범위 밖이라 중단했습니다. 변경된 내용은 없습니다.", 409)
    return f"pg:{row[0]}:{row[1]}:{schema}:{row[3]}", schema


async def _sequences(conn) -> dict[str, list]:
    return {t: list(await bs._sequence_state(conn, t)) for t in TABLE_ORDER}


async def _snapshot(conn, schema: str, identity: str) -> dict:
    """한 연결에서 리비전·구조·21표 전체 행 digest·시퀀스 상태를 읽어 표식을 만든다(쓰지 않는다)."""
    db_rev = await bs._check_schema(conn)
    revs = (await conn.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all()
    if revs != [db_rev] or db_rev not in RESET_DB_REVISIONS:
        raise BackupError("schema_mismatch", "DB 스키마 리비전이 0014/0015 가 아니라 전체 삭제를 지원하지 않습니다. 변경된 내용은 없습니다.", 409)
    legacy = bs._legacy_rev(db_rev)                  # 0014 에는 명세서 기준 열이 없다: 있는 열로만 읽는다
    fingerprint = await _structure(conn, schema)
    rows = await bs._read_tables(conn, legacy=legacy)
    counts = {t: len(rows[t]) for t in TABLE_ORDER}
    digests = {t: bf.table_digest(t, rows[t], legacy) for t in TABLE_ORDER}
    seqs = await _sequences(conn)
    marker = _sha({"id": identity, "f": fingerprint, "c": counts, "d": digests, "s": seqs, "r": db_rev})
    return {"identity": identity, "schema": schema, "counts": counts, "seqs": seqs, "structure": fingerprint, "marker": marker, "rev": db_rev}


async def _preserved_digests(conn, schema: str) -> dict[str, str]:
    """보존 4표의 전체 행을 메모리에서만 해시한다(값은 어디에도 기록·반환하지 않는다)."""
    out = {}
    for t in PRESERVED_TABLES:
        res = await conn.execute(sa.text(f'SELECT * FROM "{schema}"."{t}" ORDER BY 1'))
        out[t] = hashlib.sha256(repr([tuple(r) for r in res.all()]).encode()).hexdigest()
    return out


# ── 미리보기 ──────────────────────────────────────────────────────────────────────────────────

async def preview_reset(db) -> dict:
    try:
        conn = await bs._snapshot_conn(db, read_only_snapshot=True)
        bs._require_pg(conn, "전체 장부 삭제")
        await conn.execute(sa.text(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'"))
        identity, schema = await _identity(conn)
        snap = await _snapshot(conn, schema, identity)
        token = make_token(snap["identity"], snap["marker"], rev=snap["rev"])
    except BackupError:
        raise
    except Exception:
        raise BackupError("preview_failed", "삭제 미리보기를 하지 못했습니다. 변경된 내용은 없습니다.", 500) from None
    finally:
        await bs._safe_rollback(db)                    # 읽기 전용: 정리 실패가 결과·원래 오류를 덮지 않는다
    total = sum(snap["counts"].values())
    return {
        "status": "ok",
        "tables": snap["counts"],
        "total_rows": total,
        "no_change": total == 0,
        "confirm_token": token,
        "expires_in_seconds": TOKEN_TTL_SECONDS,
        "message": ("삭제 대상 건수입니다. 아직 아무것도 삭제되지 않았습니다. 계정 인증 정보·서버 설정·백업 파일은 그대로 남습니다."
                    if total else "삭제할 장부 데이터가 없습니다."),
    }


# ── 삭제 ──────────────────────────────────────────────────────────────────────────────────────

def _fq(schema: str, table: str) -> str:
    return '"' + schema + '"."' + table + '"'


async def _post_commit_verified(db) -> bool:
    """커밋 뒤 별도 읽기 전용 연결로 21표가 모두 비었는지 확인한다(쓰지 않는다)."""
    bind = db.bind
    if bind is None:
        return False
    async with bind.connect() as ro:
        await ro.execution_options(isolation_level="REPEATABLE READ", postgresql_readonly=True)
        await ro.execute(sa.text(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'"))
        return not any((await bs._counts(ro)).values())


_UNKNOWN = BackupError(
    "reset_outcome_unknown",
    "삭제가 저장됐는지 확인하지 못했습니다. 저장이 끝났을 수도, 되지 않았을 수도 있습니다. "
    "같은 요청을 바로 다시 보내지 말고, 먼저 화면을 새로고침해 장부 상태를 확인하세요.",
    500,
)


async def reset_ledger(db, token: str) -> dict:
    claims = verify_token(token)
    committed = False
    committing = False
    err: BackupError | None = None
    result: dict = {}
    try:
        if db.in_transaction():                          # 인증 확인 등이 남긴 읽기 트랜잭션: 쓰기 전에 정리(격리 수준은 건드리지 않는다)
            await db.rollback()
        conn = await bs._snapshot_conn(db, read_only_snapshot=False)
        bs._require_pg(conn, "전체 장부 삭제")
        try:
            await acquire_financial_lock(db)
            await bs._check_schema(conn)
        except DBAPIError as e:
            if bs._sqlstate(e) in ("55P03", "40P01", "57014"):
                raise BackupError("busy", "다른 쓰기 또는 작업이 진행 중이라 시작하지 못했습니다. 잠시 후 다시 시도하세요. 변경된 내용은 없습니다.", 409) from None
            raise
        await conn.execute(sa.text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
        await conn.execute(sa.text(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'"))
        identity, schema = await _identity(conn)
        await _checkpoint("reset_before_lock", conn)
        fin = ", ".join("ONLY " + _fq(schema, t) for t in TABLE_ORDER)
        keep = ", ".join("ONLY " + _fq(schema, t) for t in PRESERVED_TABLES)
        try:
            await conn.execute(sa.text(f"LOCK TABLE {fin} IN ACCESS EXCLUSIVE MODE"))
            await conn.execute(sa.text(f"LOCK TABLE {keep} IN SHARE MODE"))          # 보존 표가 커밋 전에 바뀌지 않게 한다
        except DBAPIError as e:
            if bs._sqlstate(e) in ("55P03", "40P01", "57014"):
                raise BackupError("busy", "다른 쓰기 또는 작업이 진행 중이라 시작하지 못했습니다. 잠시 후 다시 시도하세요. 변경된 내용은 없습니다.", 409) from None
            raise
        await _checkpoint("reset_locked", conn)
        snap = await _snapshot(conn, schema, identity)            # 잠금 아래에서 구조·상태를 미리보기와 다시 대조
        if claims.get("db") != snap["identity"] or claims.get("mk") != snap["marker"] or claims.get("rev") != snap["rev"]:
            raise BackupError("state_changed", "미리보기 이후 장부 상태가 바뀌었습니다. 새로 미리보기를 해 주세요. 변경된 내용은 없습니다.", 409)
        total = sum(snap["counts"].values())
        if total == 0:
            raise BackupError("already_empty", "삭제할 장부 데이터가 없습니다. 변경된 내용은 없습니다.", 409)
        preserved = await _preserved_digests(conn, schema)
        await conn.execute(sa.text(f"TRUNCATE TABLE {fin} CONTINUE IDENTITY RESTRICT"))
        await _checkpoint("reset_truncated", conn)
        # 커밋 전 검증: 21표 비어 있음 + 보존 표·시퀀스·구조 불변. 하나라도 다르면 롤백.
        failed = []
        if any((await bs._counts(conn)).values()):
            failed.append("not_empty")
        if await _preserved_digests(conn, schema) != preserved:
            failed.append("preserved_changed")
        if await _sequences(conn) != snap["seqs"]:
            failed.append("sequence_changed")
        if await _structure(conn, schema) != snap["structure"]:
            failed.append("structure_changed")
        if failed:
            logger.warning("ledger reset verification failed checks=%s", ",".join(failed))   # 검사 이름만(값 없음)
            raise BackupError("verify_failed", "삭제 결과 검증에 실패해 취소했습니다. 변경된 내용은 없습니다.", 500)
        await _checkpoint("reset_verified", conn)
        committing = True                                # 이 시점부터의 실패는 '저장됐는지 아닌지' 알 수 없다
        await db.commit()
        committed = True
        result = {"status": "cleared", "tables": snap["counts"], "total_rows": total, "message": "전체 장부를 삭제했습니다."}
    except BackupError as e:
        err = e
    except Exception:
        err = _UNKNOWN if committing else BackupError("reset_failed", "삭제 중 오류가 발생해 모두 취소했습니다. 변경된 내용은 없습니다.", 500)
    except BaseException:                                # 취소 등: 정리 후 그대로 전파
        if not committed:
            await bs._safe_rollback(db)
        raise
    if not committed:
        rolled_back = await bs._safe_rollback(db)        # 정리 실패가 원래 오류를 덮지 않는다
        if err is not None and err is not _UNKNOWN and not rolled_back:
            err = bs._with_rollback_note(err)
    if err is not None:
        logger.warning("ledger reset not completed code=%s", err.code)
        raise err from None
    # 커밋은 확정됐다. 이후 확인·정리 실패는 삭제 결과를 바꾸지 않고 표시만 한다.
    cleanup_error = False
    verified = False
    try:
        await _checkpoint("reset_committed")
        verified = await _post_commit_verified(db)
    except Exception:
        cleanup_error = True
        verified = False
    logger.info("ledger reset committed total_rows=%d post_commit_verified=%s cleanup_error=%s", result["total_rows"], verified, cleanup_error)
    return {**result, "post_commit_verified": verified, "cleanup_error": cleanup_error}
