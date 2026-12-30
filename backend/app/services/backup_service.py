"""CSV 백업 내보내기·미리보기·복원 서비스.

- 내보내기: PostgreSQL 읽기 전용 REPEATABLE READ 트랜잭션 하나에서 21개 테이블을 같은 시점으로 읽는다.
- 미리보기: 쓰지 않는다(PostgreSQL 에서는 읽기 전용 트랜잭션). 서명된 확인 토큰을 돌려준다.
- 복원: 단일 트랜잭션, 21개 테이블에 SHARE ROW EXCLUSIVE 잠금(일반 쓰기와 다른 복원을 모두 막음) 후
  스키마·빈 상태·미리보기 표식을 다시 검사하고, 명시 ID 로 테이블 단위 INSERT, 시퀀스 RESTART(트랜잭션
  안에서 롤백됨), 커밋 전 정규화 비교. 하나라도 실패하면 전부 롤백.
오류에는 파일 본문·행 값·키·토큰을 넣지 않는다.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from datetime import datetime, timezone

import sqlalchemy as sa
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.services import backup_format as bf
from app.services.financial_lock_service import acquire_financial_lock
from app.services.backup_format import BackupError, TABLE_ORDER, TABLES

TOKEN_TTL_SECONDS = 600
LOCK_TIMEOUT = "2s"


async def _checkpoint(name: str) -> None:
    """테스트 전용 관찰 지점(운영에서는 아무 일도 하지 않는다)."""
    return None


# ── 공통 ──────────────────────────────────────────────────────────────────────────────────────

def _q(name: str) -> str:
    assert name.replace("_", "").isalnum()
    return '"' + name + '"'


async def _is_pg(conn) -> bool:
    return conn.dialect.name == "postgresql"


async def _snapshot_conn(db: AsyncSession, *, read_only_snapshot: bool):
    """연결을 얻는다. PostgreSQL 이고 read_only_snapshot 이면 읽기 전용 REPEATABLE READ."""
    bind = db.get_bind()
    if bind.dialect.name == "postgresql" and read_only_snapshot:
        return await db.connection(execution_options={"isolation_level": "REPEATABLE READ", "postgresql_readonly": True})
    if bind.dialect.name == "postgresql":
        return await db.connection(execution_options={"isolation_level": "READ COMMITTED"})
    return await db.connection()


def _legacy_rev(rev: str) -> bool:
    """0013/0014 DB: card_statements 에 명세서 기준 3열이 없다(0013 열 계약)."""
    return rev in bf.LEGACY_DB_REVISIONS


async def _check_schema(conn) -> str:
    """Require schema0016, exact financial columns and existing auth tables."""
    def inspect_all(sync_conn):
        insp = sa.inspect(sync_conn)
        if not insp.has_table("alembic_version"):
            return None, {}, {}
        rev = sync_conn.execute(sa.text("SELECT version_num FROM alembic_version")).scalars().all()
        cols = {t: {c["name"] for c in insp.get_columns(t)} if insp.has_table(t) else None for t in TABLE_ORDER}
        auth = {t: {c["name"] for c in insp.get_columns(t)} if insp.has_table(t) else None for t in bf.AUTH_TABLE_COLUMNS}
        return rev, cols, auth

    rev, cols, auth = await conn.run_sync(inspect_all)
    if not rev or len(rev) != 1 or rev[0] not in bf.ACCEPTED_DB_REVISIONS:
        raise BackupError("schema_mismatch", "DB 스키마 리비전이 백업 형식이 지원하는 0016 과 다릅니다. 변경된 내용은 없습니다.", 409)
    legacy = _legacy_rev(rev[0])
    for t in TABLE_ORDER:
        if cols[t] != set(bf._spec_for(t, legacy).names):
            raise BackupError("schema_mismatch", "DB 테이블/열 구성이 백업 형식과 다릅니다. 변경된 내용은 없습니다.", 409)
    if rev[0] != "0013":
        for t, expected in bf.AUTH_TABLE_COLUMNS.items():
            if auth[t] != set(expected):
                raise BackupError("schema_mismatch", "DB 인증 테이블 구성이 0014 와 다릅니다. 변경된 내용은 없습니다.", 409)
    return rev[0]


async def _identity(conn) -> str:
    if await _is_pg(conn):
        row = (await conn.execute(sa.text("SELECT current_database(), current_schema()"))).one()
        return f"pg:{row[0]}:{row[1]}"
    return "sqlite:" + str(conn.engine.url.database)


async def _counts(conn) -> dict[str, int]:
    out = {}
    for t in TABLE_ORDER:
        out[t] = (await conn.execute(sa.text(f"SELECT COUNT(*) FROM {_q(t)}"))).scalar_one()
    return out


async def _sequence_name(conn, t: str) -> str:
    name = (await conn.execute(sa.text("SELECT pg_get_serial_sequence(:t, 'id')"), {"t": _q(t)})).scalar_one()
    if not name:
        raise BackupError("schema_mismatch", "id 시퀀스를 찾지 못해 중단합니다. 변경된 내용은 없습니다.", 409)
    return name


async def _sequence_state(conn, t: str) -> tuple[int, bool]:
    seq = await _sequence_name(conn, t)
    row = (await conn.execute(sa.text(f"SELECT last_value, is_called FROM {seq}"))).one()
    return int(row[0]), bool(row[1])


async def _marker(conn) -> str:
    """미리보기 당시 상태 표식. PostgreSQL: 테이블별 건수·id 시퀀스 상태·relfilenode(비우기/재시작 감지).
    삽입 후 삭제는 시퀀스가 전진하므로 건수가 같아도 달라진다. 무관한 쓰기에도 달라질 수 있다(허용)."""
    counts = await _counts(conn)
    parts: list = [sorted(counts.items())]
    if await _is_pg(conn):
        for t in TABLE_ORDER:
            fn = (await conn.execute(sa.text("SELECT relfilenode::text FROM pg_class WHERE oid = to_regclass(:t)"), {"t": _q(t)})).scalar_one()
            parts.append([t, await _sequence_state(conn, t), fn])
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


# ── 확인 토큰 ─────────────────────────────────────────────────────────────────────────────────

def _key() -> bytes:
    return hashlib.sha256(f"{settings.SECRET_KEY}\x00{settings.API_KEY}".encode()).digest()


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def make_token(file_sha256: str, identity: str, marker: str, now: float | None = None) -> str:
    now = time.time() if now is None else now
    body = _b64(json.dumps({
        "v": 1, "fh": file_sha256, "db": identity, "rev": bf.SCHEMA_REVISION, "mk": marker,
        "exp": int(now) + TOKEN_TTL_SECONDS,
    }, sort_keys=True).encode())
    sig = _b64(hmac.new(_key(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{sig}"


def verify_token(token: str, file_sha256: str, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    bad = BackupError("bad_token", "확인 토큰이 올바르지 않습니다. 파일을 다시 미리보기 해 주세요. 변경된 내용은 없습니다.", 400)
    try:
        body, sig = token.split(".")
        expect = _b64(hmac.new(_key(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, expect):
            raise bad
        claims = json.loads(_unb64(body))
    except BackupError:
        raise
    except Exception:
        raise bad from None
    if claims.get("v") != 1 or claims.get("rev") != bf.SCHEMA_REVISION:
        raise bad
    if claims.get("fh") != file_sha256:
        raise BackupError("token_file_mismatch", "미리보기 한 파일과 다른 파일입니다. 다시 미리보기 해 주세요. 변경된 내용은 없습니다.", 400)
    if int(claims.get("exp", 0)) < now:
        raise BackupError("token_expired", "확인 토큰이 만료되었습니다. 다시 미리보기 해 주세요. 변경된 내용은 없습니다.", 409)
    return claims


# ── 읽기 ──────────────────────────────────────────────────────────────────────────────────────

async def _read_tables(conn, hook: bool = False, legacy: bool = False) -> dict[str, list[tuple]]:
    """legacy=True(0013/0014 DB)는 없는 명세서 기준 3열을 질의하지 않고 0013 열 구성으로만 읽는다."""
    out: dict[str, list[tuple]] = {}
    for t in TABLE_ORDER:
        cols = ", ".join(_q(c) for c in bf._spec_for(t, legacy).names)
        res = await conn.execute(sa.text(f"SELECT {cols} FROM {_q(t)} ORDER BY {_q('id')}"))
        out[t] = [tuple(r) for r in res.all()]
        if hook and t == TABLE_ORDER[0]:
            await _checkpoint("export_first_table_read")
    return out


async def _safe_rollback(db: AsyncSession) -> bool:
    """정리용 rollback. 실패해도 예외를 밖으로 내지 않고 성공 여부만 돌려준다(원래 오류·결과를 덮지 않기 위함)."""
    try:
        await db.rollback()
        return True
    except Exception:
        return False


_ROLLBACK_NOTE = " 다만 취소(정리) 처리가 정상 완료됐는지 확인하지 못했습니다. 화면을 새로고침해 데이터 상태를 확인하세요."


def _with_rollback_note(e: BackupError) -> BackupError:
    """원래 오류의 코드·상태는 유지하고, '변경 없음' 단정은 빼고 확인 안내를 붙인다."""
    msg = (e.message.replace(" 변경된 내용은 없습니다.", "")
           .replace("실패해 취소했습니다.", "실패했습니다. 취소를 시도했습니다.")
           .replace("모두 취소했습니다.", "취소를 시도했습니다."))
    return BackupError(e.code, msg + _ROLLBACK_NOTE, e.status)


def _require_pg(conn, what: str) -> None:
    if conn.dialect.name != "postgresql":
        raise BackupError("unsupported_db", f"{what}은 PostgreSQL 에서만 지원합니다.", 501)


async def export_backup(db: AsyncSession) -> tuple[bytes, dict[str, int]]:
    try:
        conn = await _snapshot_conn(db, read_only_snapshot=True)
        _require_pg(conn, "백업 내려받기")
        legacy = _legacy_rev(await _check_schema(conn))
        rows = await _read_tables(conn, hook=True, legacy=legacy)
        data = bf.build_backup_zip(rows, legacy_contract=legacy)     # 0013/0014 DB 는 0013 계약 ZIP, 0015 DB 는 새 계약 ZIP
        return data, {t: len(rows[t]) for t in TABLE_ORDER}
    except BackupError:
        raise
    except Exception:
        raise BackupError("export_failed", "백업을 만들지 못했습니다.", 500) from None
    finally:
        await _safe_rollback(db)  # 읽기 전용: 정리 실패가 결과·원래 오류를 덮지 않는다


# ── 미리보기 ──────────────────────────────────────────────────────────────────────────────────

def _not_empty_error(counts: dict[str, int]) -> BackupError:
    used = ", ".join(f"{t} {n}건" for t, n in counts.items() if n)
    return BackupError(
        "not_empty",
        f"기존 데이터가 있어 복원할 수 없습니다({used}). 변경된 내용은 없습니다. 이미 복원이 끝났다면 화면을 새로고침해 상태를 확인하세요.",
        409,
    )


def _check_contract(parsed: bf.ParsedBackup, db_rev: str) -> None:
    """Baseline A restores normalized supported archives only into schema0016."""
    if db_rev != "0016" or parsed.source_revision not in bf.INPUT_SCHEMA_REVISIONS:
        raise BackupError("schema_mismatch", "지원하지 않는 DB 또는 백업 리비전입니다. 변경된 내용은 없습니다.", 409)


async def preview_backup(db: AsyncSession, data: bytes) -> dict:
    parsed = bf.read_backup(data)  # DB 접근 전에 파일 검증 — 실패하면 DB 를 건드리지 않는다
    try:
        conn = await _snapshot_conn(db, read_only_snapshot=True)
        _check_contract(parsed, await _check_schema(conn))
        existing = await _counts(conn)
        if any(existing.values()):
            raise _not_empty_error(existing)
        token = make_token(parsed.file_sha256, await _identity(conn), await _marker(conn))
    except BackupError:
        raise
    except Exception:
        raise BackupError("preview_failed", "미리보기를 하지 못했습니다. 변경된 내용은 없습니다.", 500) from None
    finally:
        await _safe_rollback(db)  # 읽기 전용: 정리 실패가 결과·원래 오류를 덮지 않는다
    counts = parsed.counts
    total = sum(counts.values())
    return {
        "status": "ok",
        "format_version": bf.FORMAT_VERSION,
        "schema_revision": bf.SCHEMA_REVISION,
        "source_revision": parsed.source_revision,
        "created_at": parsed.created_at,
        "tables": counts,
        "total_rows": total,
        "no_change": total == 0,
        "confirm_token": token,
        "expires_in_seconds": TOKEN_TTL_SECONDS,
        "message": "복원 가능한 파일입니다. 아직 변경된 내용은 없습니다." if total else "모든 테이블이 0건인 백업입니다. 복원해도 변경되는 내용이 없습니다.",
    }


# ── 복원 ──────────────────────────────────────────────────────────────────────────────────────

def _json_rows(name: str, rows: list[tuple], legacy: bool = False) -> str:
    spec = bf._spec_for(name, legacy)
    out = []
    for r in rows:
        d = {}
        for c, v in zip(spec.cols, r):
            if v is None or c.kind in ("str", "enum", "int", "bool"):
                d[c.name] = v
            else:
                d[c.name] = bf.encode_cell(c, v)
        out.append(d)
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))


def _sqlstate(e: BaseException) -> str | None:
    cur: object = e
    for _ in range(5):
        if cur is None:
            break
        for attr in ("sqlstate", "pgcode"):
            v = getattr(cur, attr, None)
            if v:
                return str(v)
        cur = getattr(cur, "orig", None) or getattr(cur, "__cause__", None)
    return None


async def _restart_sequences(conn, parsed: bf.ParsedBackup) -> None:
    for t in TABLE_ORDER:
        rows = parsed.rows[t]
        tops = [r[0] for r in rows]
        if t == "transactions":
            # 삭제된 거래 번호가 정정 이력(외래키 없음)에 남아 있으므로, 거래 행이 0건이어도 그 번호를 재사용하지 않는다.
            for ref_t in ("budget_correction_operations", "budget_correction_events"):
                i = TABLES[ref_t].names.index("transaction_id")
                tops += [r[i] for r in parsed.rows[ref_t] if r[i] is not None]
        if not tops:
            continue
        top = max(tops)
        seq = await _sequence_name(conn, t)
        last, called = await _sequence_state(conn, t)
        nxt = max(top + 1, last + 1 if called else last)  # 시퀀스를 뒤로 되돌리지 않는다
        await conn.execute(sa.text(f"ALTER SEQUENCE {seq} RESTART WITH {int(nxt)}"))


async def restore_backup(db: AsyncSession, data: bytes, token: str) -> dict:
    parsed = bf.read_backup(data)
    claims = verify_token(token, parsed.file_sha256)
    committed = False
    committing = False
    err: BackupError | None = None
    try:
        conn = await _snapshot_conn(db, read_only_snapshot=False)
        _require_pg(conn, "복원")
        try:
            await acquire_financial_lock(db)
            await _check_schema(conn)
            await conn.execute(sa.text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
            await conn.execute(sa.text(
                "LOCK TABLE " + ", ".join(_q(t) for t in TABLE_ORDER) + " IN SHARE ROW EXCLUSIVE MODE"
            ))
        except DBAPIError as e:
            if _sqlstate(e) in ("55P03", "40P01"):
                raise BackupError("busy", "다른 쓰기 또는 복원이 진행 중이라 시작하지 못했습니다. 잠시 후 다시 시도하세요. 변경된 내용은 없습니다.", 409) from None
            raise
        await _checkpoint("restore_locked")
        db_rev = await _check_schema(conn)
        _check_contract(parsed, db_rev)
        legacy = _legacy_rev(db_rev)
        existing = await _counts(conn)
        if any(existing.values()):
            raise _not_empty_error(existing)
        if claims.get("db") != await _identity(conn) or claims.get("mk") != await _marker(conn):
            raise BackupError("state_changed", "미리보기 이후 DB 상태가 바뀌었습니다. 다시 미리보기 해 주세요. 변경된 내용은 없습니다.", 409)

        counts = parsed.counts
        total = sum(counts.values())
        if total:
            target_rows = parsed.rows_for(legacy)                 # 0013/0014 DB 에는 없는 기준 열을 넣지 않는다
            for t in TABLE_ORDER:
                if not target_rows[t]:
                    continue
                cols = ", ".join(_q(c) for c in bf._spec_for(t, legacy).names)
                batches = [target_rows[t]]
                if t == "account_reconciliations":
                    kind_idx = TABLES[t].names.index("kind")
                    batches = [
                        [r for r in target_rows[t] if r[kind_idx] != "reverse"],
                        [r for r in target_rows[t] if r[kind_idx] == "reverse"],
                    ]
                for batch in batches:
                    if batch:
                        await conn.execute(
                            sa.text(f"INSERT INTO {_q(t)} ({cols}) SELECT {cols} FROM jsonb_populate_recordset(NULL::{_q(t)}, CAST(:rows AS jsonb))"),
                            {"rows": _json_rows(t, batch, legacy)},
                        )
            await _checkpoint("restore_inserted")
            await _restart_sequences(conn, parsed)
            await _verify_restored(conn, parsed, legacy)
        committing = True  # 이 시점부터의 실패는 '저장됐는지 아닌지' 알 수 없다
        await db.commit()
        committed = True
    except BackupError as e:
        err = e
    except Exception:
        if committing:
            err = BackupError(
                "restore_outcome_unknown",
                "복원이 저장됐는지 확인하지 못했습니다. 저장이 끝났을 수도, 되지 않았을 수도 있습니다. "
                "같은 파일로 바로 다시 시도하지 말고, 먼저 화면을 새로고침해 데이터가 들어와 있는지 확인하세요.",
                500,
            )
        else:
            err = BackupError("restore_failed", "복원 중 오류가 발생해 모두 취소했습니다. 변경된 내용은 없습니다.", 500)
    except BaseException:  # 취소 등: 기존과 같이 정리 후 그대로 전파
        if not committed:
            await _safe_rollback(db)
        raise
    if not committed:
        rolled_back = await _safe_rollback(db)  # 정리 실패가 원래 오류를 덮지 않는다
        if err is not None and not rolled_back and not committing:
            err = _with_rollback_note(err)
    if err is not None:
        raise err from None
    return {
        "status": "restored" if total else "no_change",
        "tables": counts,
        "total_rows": total,
        "message": "복원이 끝났습니다." if total else "빈 백업이라 변경된 내용이 없습니다.",
    }


async def _verify_restored(conn, parsed: bf.ParsedBackup, legacy: bool = False) -> None:
    """커밋 전: DB 에 들어간 행을 다시 읽어 파일에서 읽은 행과 정규화 비교한다(DB 의 열 구성 기준)."""
    actual = await _read_tables(conn, legacy=legacy)
    expected = parsed.rows_for(legacy)
    for t in TABLE_ORDER:
        if len(actual[t]) != len(expected[t]) or bf.table_digest(t, actual[t], legacy) != bf.table_digest(t, expected[t], legacy):
            raise BackupError("verify_failed", "복원 결과 검증에 실패해 취소했습니다.", 500)
