"""CSV 백업·복원의 PostgreSQL 합격 시험. 격리된 로컬 PG(소켓)의 finance_backup_test DB 안에서 테스트마다 전용
스키마(bkt_*)를 만들고, 실제 alembic 체인(0001→0016)으로 스키마를 구성한 뒤 합성 자료만 쓴다.
BACKUP_TEST_DATABASE_URL 이 없으면 건너뛰며, SQLite 로 대체하지 않는다. public 스키마·실제 자료에는 접근하지 않는다."""
import asyncio
import contextlib
import io
import json
import os
import uuid
import zipfile
from datetime import date, datetime, timezone
from pathlib import Path

import pytest
import pytest_asyncio
import sqlalchemy as sa
from alembic.config import Config
from alembic.runtime.environment import EnvironmentContext
from alembic.script import ScriptDirectory
from fastapi import Request
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core import config as config_module
from app.core.database import Base, get_db
from app.main import app
from app.services import backup_format as bf
from app.services import backup_service as svc
from tests.test_backup_format import NOW, sample_rows

PG_URL = os.environ.get("BACKUP_TEST_DATABASE_URL", "")
pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(not PG_URL, reason="BACKUP_TEST_DATABASE_URL 미설정: 격리 PostgreSQL 시험은 건너뜀"),
]

AUTH_COLUMNS = {
    "owner_auth_contexts": ("id", "token_hash", "created_at", "expires_at", "authenticated_at", "revoked_at"),
    "owner_auth_challenges": ("id", "context_id", "code_salt", "code_hash", "status", "attempts", "created_at", "expires_at",
                              "sent_at", "consumed_at"),
    "owner_auth_limits": ("id", "key", "stamps", "updated_at"),
}
AUTH_TABLES = set(AUTH_COLUMNS)

BASE = "/api/v1"
KEY = "pg-test-key"
HDR = {"X-API-Key": KEY}
MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"


def _require_isolated_url() -> None:
    # 격리 시험 DB 외에는 절대 쓰지 않는다.
    assert "finance_backup_test" in PG_URL and "hermes-finance-test/socket" in PG_URL, "격리 로컬 PG 가 아닙니다"


def _alembic_upgrade(sync_conn, target="head") -> None:
    cfg = Config()
    cfg.set_main_option("script_location", str(MIGRATIONS))
    script = ScriptDirectory.from_config(cfg)
    with EnvironmentContext(cfg, script, fn=lambda rev, ctx: script._upgrade_revs(target, rev),
                            as_sql=False, destination_rev=target) as env:
        env.configure(connection=sync_conn, target_metadata=None)
        with env.begin_transaction():
            env.run_migrations()


def _engine(schema: str):
    return create_async_engine(PG_URL, connect_args={"server_settings": {"search_path": schema}})


class Dbs:
    def __init__(self):
        self.engines: dict[str, object] = {}
        self.factories: dict[str, async_sessionmaker] = {}

    def session(self, which: str) -> AsyncSession:
        return self.factories[which]()


@pytest_asyncio.fixture
async def dbs():
    _require_isolated_url()
    admin = create_async_engine(PG_URL)
    tag = uuid.uuid4().hex[:10]
    schemas = {"src": f"bkt_src_{tag}", "tgt": f"bkt_tgt_{tag}"}
    out = Dbs()
    try:
        async with admin.begin() as c:
            for s in schemas.values():
                await c.execute(sa.text(f'CREATE SCHEMA "{s}"'))
        for which, s in schemas.items():
            eng = _engine(s)
            out.engines[which] = eng
            out.factories[which] = async_sessionmaker(eng, expire_on_commit=False)
            async with eng.begin() as c:
                await c.run_sync(_alembic_upgrade)          # 실제 alembic 체인(수작업 fixture 아님)
        yield out
    finally:
        for eng in out.engines.values():
            await eng.dispose()
        async with admin.begin() as c:
            for s in schemas.values():
                await c.execute(sa.text(f'DROP SCHEMA IF EXISTS "{s}" CASCADE'))
        await admin.dispose()


@pytest_asyncio.fixture
async def client(dbs, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", KEY)

    async def override(request: Request):
        async with dbs.session(request.headers.get("X-Test-Db", "src")) as s:
            yield s

    app.dependency_overrides[get_db] = override
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", timeout=60) as ac:
        yield ac
    app.dependency_overrides.clear()


def H(which: str, **extra) -> dict:
    return {**HDR, "X-Test-Db": which, **extra}


# ── 도우미 ────────────────────────────────────────────────────────────────────────────────────

async def legacy_tables(engine, source_revision="0013") -> dict[str, list[tuple]]:
    """0013/0014 DB(명세서 기준 열 없음)도 읽을 수 있는 열 구성(0013 계약)으로 20개 테이블을 읽는다."""
    out = {}
    async with engine.connect() as c:
        for t in (n for n in bf.TABLE_ORDER if n != "account_reconciliations"):
            names = bf.LEGACY_STATEMENT_SPEC.names if t == "card_statements" and source_revision in ("0013", "0014") else bf.TABLES[t].names
            cols = ", ".join(f'"{n}"' for n in names)
            out[t] = [tuple(r) for r in (await c.execute(sa.text(f'SELECT {cols} FROM "{t}" ORDER BY id'))).all()]
    return out


async def seed(engine, rows: dict[str, list[tuple]], legacy_statements: bool = False, source_revision: str = "0016") -> None:
    """합성 자료를 Core INSERT 로 직접 넣는다(복원 경로와 무관). 원래 ID 를 쓰고 시퀀스를 앞으로 맞춘다.
    legacy_statements=True 는 명세서 기준 열이 없는 0013/0014 DB 용(마지막 3열 제외)."""
    table_order = tuple(t for t in bf.TABLE_ORDER if t != "account_reconciliations" or (not legacy_statements and source_revision == "0016"))
    async with engine.begin() as c:
        for t in table_order:
            if not rows[t]:
                continue
            names = bf.TABLES[t].names
            if legacy_statements and t == "card_statements":
                names = bf.LEGACY_STATEMENT_SPEC.names
                rows = {**rows, t: [r[:-3] for r in rows[t]]}
                light = sa.table(t, *[sa.column(n) for n in names])     # 모델의 Python 기본값(account_basis_legacy)이 끼지 않게
                await c.execute(sa.insert(light), [dict(zip(names, r)) for r in rows[t]])
                continue
            await c.execute(sa.insert(Base.metadata.tables[t]), [dict(zip(names, r)) for r in rows[t]])
        for t in table_order:
            if rows[t]:
                await c.execute(sa.text(f"SELECT setval(pg_get_serial_sequence('\"{t}\"', 'id'), (SELECT MAX(id) FROM \"{t}\"))"))


def seed_rows(bulk: int = 0) -> dict[str, list[tuple]]:
    rows = sample_rows()
    rows["account_reconciliations"] = [
        (2, 1, "check", 980_050, 980_000, 0, "", "check-2", None, NOW),
        (7, 1, "adjust", 980_500, 980_000, 500, "bank balance", "adjust-7", None, NOW),
        (11, 1, "reverse", None, 980_300, -500, "undo adjustment", "reverse-11", 7, NOW),
        (19, 1, "adjust", 980_100, 979_800, 300, "later adjustment", "adjust-19", None, NOW),
    ]
    # 계산 결과 비교용으로 일반 거래/원장을 더 넣는다(지출 + 원장).
    for i in range(bulk):
        tid = 1000 + i
        rows["transactions"].append((tid, "expense", 1000 + i, date(2026, 12, 1 + i % 28), 1, f"가맹점{i}", None, "normal", None, NOW))
        rows["ledger_entries"].append((1000 + i, tid, 1, -(1000 + i)))
    return rows


async def raw_tables(engine) -> dict[str, list[tuple]]:
    async with engine.connect() as c:
        return await svc._read_tables(c)


async def counts(engine) -> dict[str, int]:
    async with engine.connect() as c:
        return await svc._counts(c)


async def seq_state(engine, source_revision="0016") -> dict:
    """테이블별 (시퀀스 last_value, is_called, relfilenode) — 롤백 검증용."""
    out = {}
    async with engine.connect() as c:
        for t in (n for n in bf.TABLE_ORDER if n != "account_reconciliations" or source_revision == "0016"):
            fn = (await c.execute(sa.text("SELECT relfilenode::text FROM pg_class WHERE oid = to_regclass(:t)"), {"t": f'"{t}"'})).scalar_one()
            seq = await svc._sequence_name(c, t)
            out[t] = (*await svc._sequence_state(c, t), fn,
                      (await c.execute(sa.text(f"SELECT relfilenode::text FROM pg_class WHERE oid = to_regclass('{seq}')"))).scalar_one())
    return out


async def digests(engine) -> dict[str, str]:
    rows = await raw_tables(engine)
    return {t: bf.table_digest(t, rows[t]) for t in bf.TABLE_ORDER}


class StatementLog:
    """엔진이 실제로 보낸 SQL 을 기록한다(미리보기가 쓰지 않았음을 증명)."""
    def __init__(self, engine):
        self.sql: list[str] = []
        sa.event.listen(engine.sync_engine, "before_cursor_execute", self._on)
        self._engine = engine

    def _on(self, conn, cursor, statement, params, context, executemany):
        self.sql.append(statement.strip().upper())

    def writes(self) -> list[str]:
        return [s for s in self.sql if s.startswith(("INSERT", "UPDATE", "DELETE", "LOCK", "ALTER", "TRUNCATE", "SELECT SETVAL", "CREATE", "DROP"))]


async def download(client, which="src") -> bytes:
    r = await client.get(f"{BASE}/backups/download", headers=H(which))
    assert r.status_code == 200, r.text
    return r.content


async def preview(client, data: bytes, which="tgt"):
    return await client.post(f"{BASE}/backups/preview", content=data, headers=H(which))


async def restore(client, data: bytes, token: str, which="tgt", confirm="RESTORE"):
    return await client.post(f"{BASE}/backups/restore", content=data,
                             headers=H(which, **{"X-Backup-Confirm": confirm, "X-Backup-Confirm-Token": token}))


# ── 스키마 계약 ───────────────────────────────────────────────────────────────────────────────

async def test_real_alembic_chain_matches_backup_contract(dbs):
    async with dbs.engines["tgt"].connect() as c:
        assert (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all() == ["0016"]   # DB/출력 0016; 구 ZIP 0013/0015 읽기 호환
        info = {}
        for r in (await c.execute(sa.text(
            "SELECT table_name, column_name, is_nullable, data_type, udt_name FROM information_schema.columns "
            "WHERE table_schema = current_schema() AND table_name <> 'alembic_version'"))).all():
            info.setdefault(r[0], {})[r[1]] = r
        assert set(info) == set(bf.TABLE_ORDER) | AUTH_TABLES                     # 인증 3개는 장부 21개와 분리
        for t in AUTH_TABLES:
            assert set(info[t]) == set(AUTH_COLUMNS[t]), t
        kind_to_pg = {"bool": {"boolean"}, "date": {"date"}, "dt": {"timestamp with time zone"},
                      "ndt": {"timestamp without time zone"}, "str": {"character varying", "text"},
                      "enum": {"USER-DEFINED"}, "int": {"integer", "bigint"}}
        for t, spec in bf.TABLES.items():
            assert set(info[t]) == set(spec.names), t
            for col in spec.cols:
                r = info[t][col.name]
                assert r[3] in kind_to_pg[col.kind], (t, col.name, r[3])
                assert (r[2] == "YES") == col.nullable, (t, col.name)
                if col.kind == "enum":
                    vals = (await c.execute(sa.text("SELECT enumlabel FROM pg_enum e JOIN pg_type ty ON ty.oid=e.enumtypid WHERE ty.typname=:n"), {"n": r[4]})).scalars().all()
                    assert set(vals) == set(col.values), (t, col.name)
        # 모든 id 에 시퀀스가 있다(복원 RESTART 대상)
        for t in bf.TABLE_ORDER:
            async with dbs.engines["tgt"].connect() as c2:
                assert await svc._sequence_name(c2, t)


# ── 왕복(export → 별도 빈 타깃 restore) ───────────────────────────────────────────────────────

COMPARE_GETS = ["/dashboard", "/accounts", "/transactions", "/categories", "/card-statements", "/cards",
                "/budget-periods", "/budget-periods/corrections", "/subscriptions", "/subscriptions/payment-plans",
                "/purchase-goals", "/purpose-funds", "/obligations", "/ingestion/notifications"]


async def test_full_roundtrip_every_row_id_relation_and_computed_result(dbs, client):
    rows = seed_rows(bulk=1500)
    await seed(dbs.engines["src"], rows)
    z = await download(client)
    f = zipfile.ZipFile(io.BytesIO(z))
    assert len(f.namelist()) == 22 and "manifest.json" in f.namelist()

    pv = await preview(client, z)
    assert pv.status_code == 200, pv.text
    body = pv.json()
    assert body["tables"]["transactions"] == len(rows["transactions"]) and all(body["tables"][t] > 0 for t in bf.TABLE_ORDER)
    rs = await restore(client, z, body["confirm_token"])
    assert rs.status_code == 200 and rs.json()["status"] == "restored", rs.text

    # (1) 21개 테이블의 모든 원시 열·ID·관계가 동일
    assert await raw_tables(dbs.engines["src"]) == await raw_tables(dbs.engines["tgt"])
    assert await digests(dbs.engines["src"]) == await digests(dbs.engines["tgt"])
    # 원래 ID 보존(연속이 아닌 5,9,77 참조 포함)
    assert [r[0] for r in (await raw_tables(dbs.engines["tgt"]))["transactions"]][:2] == [5, 9]
    # (2) 같은 기준일의 계산 결과(잔액·카드채무·소비·예산…)가 동일
    for p in COMPARE_GETS:
        a = await client.get(f"{BASE}{p}", headers=H("src"))
        b = await client.get(f"{BASE}{p}", headers=H("tgt"))
        assert a.status_code == b.status_code == 200, (p, a.text[:200], b.text[:200])
        assert a.json() == b.json(), p

    # (3) 복원 후 새 기록: ID 충돌 없음, 시퀀스는 최대 id+1 이상(삭제된 77번 정정 이력 번호도 피함)
    r = await client.post(f"{BASE}/transactions", headers=H("tgt"), json={
        "kind": "expense", "amount": 1_234, "occurred_on": "2026-12-10", "account_id": 1, "category_id": 1, "merchant": "복원 후"})
    assert r.status_code == 201, r.text
    assert r.json()["id"] > max(1000 + 1499, 77)
    got_recs = (await raw_tables(dbs.engines["tgt"]))["account_reconciliations"]
    assert got_recs == rows["account_reconciliations"]
    async with dbs.engines["tgt"].begin() as conn:
        new_rec = (await conn.execute(sa.text(
            "INSERT INTO account_reconciliations (account_id, kind, observed_balance, book_balance_before, delta, reason, request_key, created_at) "
            "VALUES (1, 'check', 0, 0, 0, '', 'after-restore', now()) RETURNING id"))).scalar_one()
    assert new_rec > max(r[0] for r in got_recs)
    # (4) 같은 알림 재수신은 거래를 만들지 않는다(중복방지 키 보존)
    before = (await counts(dbs.engines["tgt"]))["transactions"]
    r = await client.post(f"{BASE}/ingestion/notifications", headers=H("tgt"), json={
        "source": "samsung_card", "external_key": "APPROVAL-1", "merchant": "식당", "amount": 30_000,
        "approved_at": "2026-12-12T19:00:00+09:00", "is_cancel": False, "account_id": 3})
    assert r.status_code == 200 and r.json()["id"] == 1
    assert (await counts(dbs.engines["tgt"]))["transactions"] == before


async def test_second_export_of_restored_target_is_identical_data(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    assert (await restore(client, z, tok)).status_code == 200
    z2 = await download(client, "tgt")
    a, b = zipfile.ZipFile(io.BytesIO(z)), zipfile.ZipFile(io.BytesIO(z2))
    for n in a.namelist():
        if n != "manifest.json":
            assert a.read(n) == b.read(n), n              # 원본→복원본의 CSV 바이트까지 동일


# ── 미리보기: 쓰지 않는다 ─────────────────────────────────────────────────────────────────────

async def test_preview_executes_no_write_statements_and_changes_nothing(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    before = await seq_state(dbs.engines["tgt"])
    log = StatementLog(dbs.engines["tgt"])
    r = await preview(client, z)
    assert r.status_code == 200
    assert log.writes() == [], log.writes()
    assert await seq_state(dbs.engines["tgt"]) == before and sum((await counts(dbs.engines["tgt"])).values()) == 0
    # 비어 있지 않은 대상 미리보기 거부도 쓰지 않는다
    await seed(dbs.engines["tgt"], {**{t: [] for t in bf.TABLE_ORDER}, "categories": [(1, "기존", "expense", True, False, 0)]})
    log2 = StatementLog(dbs.engines["tgt"])
    r = await preview(client, z)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "not_empty" and "변경된 내용은 없습니다" in r.json()["detail"]["message"]
    assert log2.writes() == []


async def test_preview_postgres_transaction_is_read_only(dbs, client, monkeypatch):
    """미리보기 트랜잭션에서 쓰기를 시도하면 PostgreSQL 자체가 거부한다."""
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    seen = {}
    orig = svc._counts

    async def spy(conn):
        seen["ro"] = (await conn.execute(sa.text("SHOW transaction_read_only"))).scalar_one()
        seen["iso"] = (await conn.execute(sa.text("SHOW transaction_isolation"))).scalar_one()
        return await orig(conn)
    monkeypatch.setattr(svc, "_counts", spy)
    assert (await preview(client, z)).status_code == 200
    assert seen == {"ro": "on", "iso": "repeatable read"}


# ── 거부 사례: 쓰기 전에 거부, 대상 불변 ──────────────────────────────────────────────────────

async def test_invalid_files_versions_references_rejected_without_any_write(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    files = {n: zipfile.ZipFile(io.BytesIO(z)).read(n) for n in zipfile.ZipFile(io.BytesIO(z)).namelist()}

    def zipped(d):
        o = io.BytesIO()
        with zipfile.ZipFile(o, "w") as zf:
            for k, v in d.items():
                zf.writestr(k, v)
        return o.getvalue()

    m = json.loads(files["manifest.json"])
    bad_ver = {**files, "manifest.json": json.dumps({**m, "schema_revision": "0012"}).encode()}
    tx = files["transactions.csv"].replace(b",normal,5,", b",normal,6,")
    m2 = json.loads(files["manifest.json"])
    import hashlib
    next(e for e in m2["tables"] if e["name"] == "transactions")["sha256"] = hashlib.sha256(tx).hexdigest()
    bad_ref = {**files, "transactions.csv": tx, "manifest.json": json.dumps(m2).encode()}
    cases = {"not_zip": (b"junk", 422), "truncated": (z[:100], 422), "version": (zipped(bad_ver), 422), "reference": (zipped(bad_ref), 422)}
    log = StatementLog(dbs.engines["tgt"])
    for name, (blob, code) in cases.items():
        r = await preview(client, blob)
        assert r.status_code == code, (name, r.text)
        tok = (await preview(client, z)).json()["confirm_token"]               # 정상 파일의 토큰
        r = await restore(client, blob, tok)
        assert r.status_code in (400, 422), (name, r.text)                      # 다른 파일엔 토큰 무효 / 파일 자체가 무효
    assert log.writes() == [] and sum((await counts(dbs.engines["tgt"])).values()) == 0
    # 권한: 키 없음/오류는 DB 문장 하나도 실행하지 않는다
    for hdr in ({}, {"X-API-Key": "nope"}):
        n = len(log.sql)
        r = await client.post(f"{BASE}/backups/restore", content=z, headers={"X-Test-Db": "tgt", **hdr})
        assert r.status_code == 401 and len(log.sql) == n


async def test_fail_closed_without_api_key_touches_no_database(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    monkeypatch.setattr(config_module.settings, "API_KEY", "")
    log = StatementLog(dbs.engines["src"])
    for m, p in (("GET", "/backups/download"), ("POST", "/backups/preview"), ("POST", "/backups/restore")):
        r = await client.request(m, f"{BASE}{p}", content=b"x", headers={"X-Test-Db": "src"})
        assert r.status_code == 403
    assert log.sql == []


async def test_restore_refused_when_target_not_empty_and_after_success_retry(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    # 미리보기 뒤 기존 데이터가 생기면 거부
    await seed(dbs.engines["tgt"], {**{t: [] for t in bf.TABLE_ORDER}, "categories": [(50, "끼어든", "expense", True, False, 0)]})
    before = await raw_tables(dbs.engines["tgt"])
    r = await restore(client, z, tok)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "not_empty"
    assert await raw_tables(dbs.engines["tgt"]) == before                      # 덮어쓰기·부분 저장 없음


async def test_duplicate_restore_and_lost_response_retry_are_safe(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    assert (await restore(client, z, tok)).status_code == 200                 # 응답이 유실됐다고 가정
    snap = await raw_tables(dbs.engines["tgt"])
    seqs = await seq_state(dbs.engines["tgt"])
    for _ in range(2):                                                          # 같은 토큰으로 재시도
        r = await restore(client, z, tok)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "not_empty"
    r = await preview(client, z)                                                # 새 미리보기도 거부
    assert r.status_code == 409
    assert await raw_tables(dbs.engines["tgt"]) == snap and await seq_state(dbs.engines["tgt"]) == seqs


async def test_confirm_and_token_required_and_bound_to_file(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    assert (await restore(client, z, tok, confirm="yes")).status_code == 400
    other = bf.build_backup_zip({**{t: [] for t in bf.TABLE_ORDER}}, NOW)
    r = await restore(client, other, tok)
    assert r.status_code == 400 and r.json()["detail"]["code"] == "token_file_mismatch"
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0


async def test_wrong_schema_revision_is_refused(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    async with dbs.engines["tgt"].begin() as c:
        await c.execute(sa.text("UPDATE alembic_version SET version_num = '0012'"))
    r = await preview(client, z)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch"
    async with dbs.engines["src"].begin() as c:
        await c.execute(sa.text("UPDATE alembic_version SET version_num = '0012'"))
    assert (await client.get(f"{BASE}/backups/download", headers=H("src"))).status_code == 409


# ── 상태 변화·원자성·시퀀스 롤백 ──────────────────────────────────────────────────────────────

async def test_insert_then_delete_after_preview_is_detected(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    async with dbs.engines["tgt"].begin() as c:                                 # 삽입 후 삭제: 건수는 다시 0
        await c.execute(sa.text("INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('임시','expense',true,false,0)"))
    async with dbs.engines["tgt"].begin() as c:
        await c.execute(sa.text("DELETE FROM categories"))
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0
    r = await restore(client, z, tok)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "state_changed"
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0
    tok2 = (await preview(client, z)).json()["confirm_token"]                   # 새 미리보기로는 가능
    assert (await restore(client, z, tok2)).status_code == 200


async def test_expired_token_refused(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    sha = bf.read_backup(z).file_sha256
    old = svc.make_token(sha, "x", "y", now=1_000)
    r = await restore(client, z, old)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "token_expired"


@pytest.mark.parametrize("stage", ["after_insert", "verify"])
async def test_injected_failure_rolls_back_rows_and_sequences(dbs, client, monkeypatch, stage):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    before_seq = await seq_state(dbs.engines["tgt"])
    marker_before = None
    async with dbs.engines["tgt"].connect() as c:
        marker_before = await svc._marker(c)

    if stage == "after_insert":
        async def boom(name):
            if name == "restore_inserted":
                raise RuntimeError("SECRET-ROW-VALUE injected")
        monkeypatch.setattr(svc, "_checkpoint", boom)
    else:
        calls = {}
        orig = svc._restart_sequences

        async def restart_then_fail(conn, parsed):
            await orig(conn, parsed)                                           # 시퀀스를 실제로 RESTART 한 뒤 실패
            calls["restarted"] = (await svc._sequence_state(conn, "transactions"))
            raise RuntimeError("fail after restart")
        monkeypatch.setattr(svc, "_restart_sequences", restart_then_fail)
    r = await restore(client, z, tok)
    assert r.status_code == 500 and r.json()["detail"]["code"] == "restore_failed"
    assert "SECRET" not in r.text and "변경된 내용은 없습니다" in r.text
    if stage == "verify":
        assert calls["restarted"][0] > 1                                       # 롤백 전에는 시퀀스가 바뀌어 있었다
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0
    assert await seq_state(dbs.engines["tgt"]) == before_seq                   # 시퀀스·relfilenode 까지 복원 전과 같다
    monkeypatch.undo()
    monkeypatch.setattr(config_module.settings, "API_KEY", KEY)
    async with dbs.engines["tgt"].connect() as c:
        assert await svc._marker(c) == marker_before                           # 표식 불변 → 같은 토큰으로 정상 복원 가능
    assert (await restore(client, z, tok)).status_code == 200


async def test_real_database_error_midway_rolls_everything_back(dbs, client):
    """타깃에 (테스트 전용 스키마 안에서) 뒤쪽 테이블 INSERT 를 막는 제약을 걸어 앞 테이블 삽입 뒤에 DB 가 실패하게 한다."""
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    async with dbs.engines["tgt"].begin() as c:
        await c.execute(sa.text("ALTER TABLE obligations ADD CONSTRAINT ck_test_block CHECK (false) NOT VALID"))
    before_seq = await seq_state(dbs.engines["tgt"])
    r = await restore(client, z, tok)
    assert r.status_code == 500 and r.json()["detail"]["code"] == "restore_failed"
    assert "obligations" not in r.text and "빌린 돈" not in r.text
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0
    assert await seq_state(dbs.engines["tgt"]) == before_seq


# ── 동시성 ────────────────────────────────────────────────────────────────────────────────────

async def test_export_is_one_consistent_snapshot_under_concurrent_writes(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    n_before = (await counts(dbs.engines["src"]))["transactions"]
    fired = {}

    async def write_in_the_middle(name):
        if name == "export_first_table_read" and not fired:
            fired["x"] = True
            async with dbs.engines["src"].begin() as c:                         # 다른 연결이 export 도중 커밋
                await c.execute(sa.text("INSERT INTO transactions (kind, amount, occurred_on, status, created_at) VALUES ('expense', 1, '2026-12-11', 'normal', now())"))
                tid = (await c.execute(sa.text("SELECT MAX(id) FROM transactions"))).scalar_one()
                await c.execute(sa.text("INSERT INTO ledger_entries (transaction_id, account_id, signed_amount) VALUES (:t, 1, -1)"), {"t": tid})
                await c.execute(sa.text("DELETE FROM payment_plans"))
    monkeypatch.setattr(svc, "_checkpoint", write_in_the_middle)
    z = await download(client)
    assert fired
    parsed = bf.read_backup(z)
    assert parsed.counts["transactions"] == n_before and parsed.counts["payment_plans"] == 1   # 한 시점(쓰기 전)의 상태
    assert (await counts(dbs.engines["src"]))["transactions"] == n_before + 1                  # 쓰기는 실제로 커밋됐다
    tx_ids = {r[0] for r in parsed.rows["transactions"]}
    assert all(r[1] in tx_ids for r in parsed.rows["ledger_entries"])                           # 파일 안에서 관계가 모두 닫힌다
    # 그 파일은 복원 가능하다
    tok = (await preview(client, z)).json()["confirm_token"]
    assert (await restore(client, z, tok)).status_code == 200


async def test_two_concurrent_restores_exactly_one_applies(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    reached, release = asyncio.Event(), asyncio.Event()
    orig = svc._checkpoint

    async def gate(name):
        if name == "restore_inserted":
            reached.set()
            await release.wait()
    monkeypatch.setattr(svc, "_checkpoint", gate)
    try:
        first = asyncio.create_task(restore(client, z, tok))
        await asyncio.wait_for(reached.wait(), 30)                                  # 첫 복원이 잠금을 쥐고 삽입을 마친 상태
        second = await restore(client, z, tok)                                      # 두 번째: 잠금을 얻지 못해 중단
        assert second.status_code == 409 and second.json()["detail"]["code"] == "busy"
        release.set()
        assert (await first).status_code == 200
        monkeypatch.setattr(svc, "_checkpoint", orig)
        assert (await restore(client, z, tok)).status_code == 409                   # 세 번째(재시도): 빈 상태 검사로 거부
        assert await raw_tables(dbs.engines["src"]) == await raw_tables(dbs.engines["tgt"])        # 한 번만 적용
    finally:
        release.set()


async def test_ordinary_writes_are_blocked_until_restore_commits(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    reached, release = asyncio.Event(), asyncio.Event()

    async def gate(name):
        if name == "restore_inserted":
            reached.set()
            await release.wait()
    monkeypatch.setattr(svc, "_checkpoint", gate)
    try:
        first = asyncio.create_task(restore(client, z, tok))
        await asyncio.wait_for(reached.wait(), 30)
        tx_body = {"kind": "expense", "amount": 777, "occurred_on": "2026-12-10", "account_id": 1, "category_id": 1, "merchant": "경합"}
        ordinary = asyncio.create_task(client.post(f"{BASE}/transactions", headers=H("tgt"), json=tx_body))
        notif = asyncio.create_task(client.post(f"{BASE}/ingestion/notifications", headers=H("tgt"), json={
            "source": "kakao", "external_key": "RACE-1", "merchant": "편의점", "amount": 1_000, "approved_at": "2026-12-12T09:00:00+09:00", "is_cancel": False, "account_id": 1}))
        done, _ = await asyncio.wait({ordinary, notif}, timeout=1.5)
        assert not done, "복원이 커밋하기 전에 일반 쓰기가 끼어들었다"
        release.set()
        assert (await first).status_code == 200
        r1, r2 = await asyncio.wait_for(ordinary, 60), await asyncio.wait_for(notif, 60)
        # 복원이 먼저 모두 반영된 뒤에 일반 쓰기가 들어간다(부분 저장·ID 충돌 없음)
        assert r1.status_code == 201 and r1.json()["id"] > 77 and r2.status_code == 200
        tgt, src = await raw_tables(dbs.engines["tgt"]), await raw_tables(dbs.engines["src"])
        assert tgt["accounts"] == src["accounts"] and tgt["categories"] == src["categories"]
        assert len(tgt["transactions"]) >= len(src["transactions"]) + 1                  # 복원분 전부 + 일반 쓰기 최소 1건(새 ID)
        assert len({r[0] for r in tgt["transactions"]}) == len(tgt["transactions"])
    finally:
        release.set()


async def test_restore_aborts_when_an_ordinary_write_is_in_flight(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    async with dbs.session("tgt") as s:                                          # 아직 커밋하지 않은 쓰기(행 잠금 보유)
        await s.execute(sa.text("INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('진행중','expense',true,false,0)"))
        r = await restore(client, z, tok)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "busy"
        await s.rollback()
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0


async def test_empty_backup_is_confirmable_no_change(dbs, client):
    z = bf.build_backup_zip({t: [] for t in bf.TABLE_ORDER}, NOW)
    before = await seq_state(dbs.engines["tgt"])
    pv = await preview(client, z)
    assert pv.status_code == 200 and pv.json()["no_change"] is True and pv.json()["total_rows"] == 0
    r = await restore(client, z, pv.json()["confirm_token"])
    assert r.status_code == 200 and r.json()["status"] == "no_change"
    assert await seq_state(dbs.engines["tgt"]) == before and sum((await counts(dbs.engines["tgt"])).values()) == 0


async def test_download_works_on_non_empty_ledger_and_is_not_cached(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    r = await client.get(f"{BASE}/backups/download", headers=H("src"))
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    assert r.headers["cache-control"] == "no-store" and "attachment" in r.headers["content-disposition"]
    r2 = await client.get(f"{BASE}/backups/download", headers=H("src"))
    assert bf.read_backup(r.content).rows == bf.read_backup(r2.content).rows


async def test_export_refuses_to_issue_backup_larger_than_restore_limits(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    monkeypatch.setattr(bf, "MAX_CSV_BYTES", 200)                              # 복원 한도와 같은 한도를 생성에도 적용
    r = await client.get(f"{BASE}/backups/download", headers=H("src"))
    assert r.status_code == 413 and r.json()["detail"]["code"] == "too_large"


# ── 커밋 결과 불명 · 정리(rollback) 실패 ──────────────────────────────────────────────────────

def _fail_rollback(mp: pytest.MonkeyPatch) -> None:
    async def broken(self):
        raise ConnectionError("SECRET-ROLLBACK-DETAIL")
    mp.setattr(AsyncSession, "rollback", broken)


async def test_commit_succeeded_but_response_failed_reports_unknown_and_retry_changes_nothing(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    orig = AsyncSession.commit

    async def commit_then_lose_response(self):
        await orig(self)                                       # DB 에는 실제로 커밋됨
        raise ConnectionError("SECRET-RESPONSE-LOST")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(AsyncSession, "commit", commit_then_lose_response)
        r = await restore(client, z, tok)
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "restore_outcome_unknown"
    assert "SECRET" not in r.text
    assert "변경된 내용은 없습니다" not in d["message"] and "모두 취소" not in d["message"]   # 취소/무변경으로 단정하지 않는다
    assert "확인" in d["message"] and "다시 시도" in d["message"]
    snap = await raw_tables(dbs.engines["tgt"])
    assert snap == await raw_tables(dbs.engines["src"]) and sum((await counts(dbs.engines["tgt"])).values()) > 20
    seqs = await seq_state(dbs.engines["tgt"])
    for _ in range(2):                                          # 안내를 못 보고 재시도해도 행은 그대로
        r2 = await restore(client, z, tok)
        assert r2.status_code == 409 and r2.json()["detail"]["code"] == "not_empty"
    assert await raw_tables(dbs.engines["tgt"]) == snap and await seq_state(dbs.engines["tgt"]) == seqs


async def test_commit_failure_is_also_reported_unknown_not_cancelled(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]

    async def commit_fails(self):
        raise ConnectionError("SECRET-COMMIT")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(AsyncSession, "commit", commit_fails)
        r = await restore(client, z, tok)
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "restore_outcome_unknown" and "SECRET" not in r.text
    assert "변경된 내용은 없습니다" not in d["message"]          # 앱은 커밋 성패를 알 수 없으므로 단정 금지
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0   # (이 모의에서는 실제로 저장되지 않았다)


async def test_rollback_failure_before_commit_keeps_original_error_and_hides_nothing(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    before_seq = await seq_state(dbs.engines["tgt"])

    async def boom(name):
        if name == "restore_inserted":
            raise RuntimeError("SECRET-ROW-VALUE injected")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(svc, "_checkpoint", boom)
        _fail_rollback(mp)
        r = await restore(client, z, tok)
    d = r.json()["detail"]
    assert r.status_code == 500 and d["code"] == "restore_failed"            # 원래 오류가 정리 실패로 덮이지 않는다
    assert "SECRET" not in r.text
    assert "변경된 내용은 없습니다" not in d["message"] and "확인" in d["message"]   # 취소 확인 실패를 숨기지 않는다
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0           # 실제로는 연결 종료로 원상(세션 종료 시 서버가 롤백)
    assert await seq_state(dbs.engines["tgt"]) == before_seq
    assert (await restore(client, z, tok)).status_code == 200              # 같은 토큰으로 정상 복원 가능


async def test_rollback_failure_keeps_pre_refusal_codes(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    await seed(dbs.engines["tgt"], {**{t: [] for t in bf.TABLE_ORDER}, "categories": [(50, "끼어든", "expense", True, False, 0)]})
    before = await raw_tables(dbs.engines["tgt"])
    with pytest.MonkeyPatch.context() as mp:
        _fail_rollback(mp)
        r = await restore(client, z, tok)
    d = r.json()["detail"]
    assert r.status_code == 409 and d["code"] == "not_empty" and "SECRET" not in r.text
    assert "기존 데이터가 있어" in d["message"] and "확인" in d["message"]
    assert await raw_tables(dbs.engines["tgt"]) == before


async def test_rollback_failure_does_not_mask_export_or_preview_results(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    with pytest.MonkeyPatch.context() as mp:
        _fail_rollback(mp)
        ok = await client.get(f"{BASE}/backups/download", headers=H("src"))          # 성공은 성공으로
        assert ok.status_code == 200 and bf.read_backup(ok.content).counts["transactions"] == 2
        pv = await preview(client, ok.content)
        assert pv.status_code == 200 and pv.json()["total_rows"] > 20
        await seed(dbs.engines["tgt"], {**{t: [] for t in bf.TABLE_ORDER}, "categories": [(50, "끼어든", "expense", True, False, 0)]})
        r = await preview(client, ok.content)                                          # 원래 오류가 그대로
        assert r.status_code == 409 and r.json()["detail"]["code"] == "not_empty"
        async with dbs.engines["src"].begin() as c:
            await c.execute(sa.text("UPDATE alembic_version SET version_num = '0012'"))
        r = await client.get(f"{BASE}/backups/download", headers=H("src"))
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch"
        assert "SECRET" not in r.text


# ── 후속 보완: 거래 0건 + 삭제된 거래 번호 이력 / 검증 실패 + 정리 실패 안내 ─────────────────────

def _history_only_rows(where: str) -> dict[str, list[tuple]]:
    """거래 행은 0건이고, 외래키 없는 정정 이력만 삭제된 거래 번호 77 을 가리키는 합성 자료."""
    rows = sample_rows()
    for t in ("transactions", "ledger_entries", "card_statement_items", "budget_movements", "ingestion_events"):
        rows[t] = []
    rows["subscriptions"] = [r[:7] + (None,) + r[8:] for r in rows["subscriptions"]]            # 거래 참조 열 비움
    rows["purchase_goals"] = [r[:7] + (None,) + r[8:] for r in rows["purchase_goals"]]
    rows["payment_plans"] = [r[:5] + (None,) + r[6:] for r in rows["payment_plans"]]
    rows["obligations"] = [r[:6] + (None,) + r[7:] for r in rows["obligations"]]
    op = rows["budget_correction_operations"][0]
    if where == "events":
        rows["budget_correction_operations"] = [op[:3] + (None,) + op[4:]]       # 연산 쪽은 번호 없음, 이벤트만 77
    elif where == "operations":
        rows["budget_correction_events"] = []
        rows["budget_correction_entries"] = []
    return rows


@pytest.mark.parametrize("where", ["operations", "events", "both"])
async def test_empty_transactions_with_deleted_id_history_never_reuses_old_number(dbs, client, where):
    await seed(dbs.engines["src"], _history_only_rows(where))
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    r = await restore(client, z, tok)
    assert r.status_code == 200, r.text
    async with dbs.engines["tgt"].begin() as c:
        ids = list((await c.execute(sa.text(
            "INSERT INTO transactions (kind, amount, occurred_on, status, created_at) "
            "SELECT 'income', 1, DATE '2026-12-01', 'normal', now() FROM generate_series(1, 5) RETURNING id"))).scalars())
        past = [v for t in ("budget_correction_operations", "budget_correction_events")
                for v in (await c.execute(sa.text(f'SELECT transaction_id FROM "{t}" WHERE transaction_id IS NOT NULL'))).scalars()]
    assert past and min(ids) > 77 and not set(ids) & set(past)                  # 새 거래가 과거 번호와 겹치지 않는다


async def test_empty_transactions_without_history_sequence_stays_unchanged(dbs, client):
    src = _history_only_rows("both")
    for t in ("budget_correction_operations", "budget_correction_events", "budget_correction_entries"):
        src[t] = []
    await seed(dbs.engines["src"], src)
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    before = (await seq_state(dbs.engines["tgt"]))["transactions"]
    assert (await restore(client, z, tok)).status_code == 200
    assert (await seq_state(dbs.engines["tgt"]))["transactions"][:2] == before[:2]   # 이력도 거래도 없으면 시퀀스 그대로


async def test_history_sequence_restart_is_rolled_back_and_never_lowers_sequence(dbs, client):
    await seed(dbs.engines["src"], _history_only_rows("both"))
    z = await download(client)
    async with dbs.engines["tgt"].begin() as c:                                  # 대상 시퀀스를 이미 200 까지 사용된 상태로
        await c.execute(sa.text("SELECT setval(pg_get_serial_sequence('transactions', 'id'), 200)"))
    tok = (await preview(client, z)).json()["confirm_token"]
    before = await seq_state(dbs.engines["tgt"])
    orig = svc._restart_sequences

    async def restart_then_fail(conn, parsed):
        await orig(conn, parsed)
        raise RuntimeError("fail after restart")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(svc, "_restart_sequences", restart_then_fail)
        assert (await restore(client, z, tok)).status_code == 500
    assert await seq_state(dbs.engines["tgt"]) == before                         # RESTART 도 롤백된다
    assert (await restore(client, z, tok)).status_code == 200
    async with dbs.engines["tgt"].connect() as c:
        last, called = await svc._sequence_state(c, "transactions")
    assert (last + 1 if called else last) >= 201                                 # 다음 번호가 201 보다 뒤로 내려가지 않는다


async def test_verify_failed_with_rollback_failure_keeps_code_without_cancel_claim(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    orig = svc._read_tables
    n = {"c": 0}

    async def tampered(conn, hook=False, legacy=False):
        out = await orig(conn, hook=hook, legacy=legacy)
        n["c"] += 1
        if n["c"] == 1:                                                          # 복원 중 검증 단계의 재읽기만 어긋나게
            out = dict(out)
            out["categories"] = out["categories"][:-1]
        return out
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(svc, "_read_tables", tampered)
        _fail_rollback(mp)
        r = await restore(client, z, tok)
    d = r.json()["detail"]
    assert n["c"] >= 1 and r.status_code == 500 and d["code"] == "verify_failed" and "SECRET" not in r.text
    for claim in ("취소했습니다", "모두 취소", "변경된 내용은 없습니다", "변경 없음"):
        assert claim not in d["message"]                                         # 취소 완료/무변경 단정 금지
    assert "확인" in d["message"]


async def test_with_rollback_note_never_claims_cancelled_for_known_messages():
    for e in (svc.BackupError("verify_failed", "복원 결과 검증에 실패해 취소했습니다.", 500),
              svc.BackupError("restore_failed", "복원 중 오류가 발생해 모두 취소했습니다. 변경된 내용은 없습니다.", 500)):
        out = svc._with_rollback_note(e)
        assert out.code == e.code and out.status == e.status and "확인" in out.message
        assert "취소했습니다" not in out.message and "변경된 내용은 없습니다" not in out.message


# ── 소유자 인증 도입(DB 0014) 호환: 0013/0014 명시 허용, 인증 상태는 ZIP·복원 대상 밖 ──────────────────

@contextlib.asynccontextmanager
async def _open_dbs(src_target: str, tgt_target: str):
    """실제 alembic 체인을 target 까지만 적용한 격리 스키마 두 개(src/tgt). 0013 상태 DB 재현에 쓴다."""
    _require_isolated_url()
    admin = create_async_engine(PG_URL)
    tag = uuid.uuid4().hex[:10]
    schemas = {"src": f"bkt_src_{tag}", "tgt": f"bkt_tgt_{tag}"}
    targets = {"src": src_target, "tgt": tgt_target}
    out = Dbs()
    try:
        async with admin.begin() as c:
            for s in schemas.values():
                await c.execute(sa.text(f'CREATE SCHEMA "{s}"'))
        for which, s in schemas.items():
            eng = _engine(s)
            out.engines[which] = eng
            out.factories[which] = async_sessionmaker(eng, expire_on_commit=False)
            async with eng.begin() as c:
                await c.run_sync(lambda sync_conn, t=targets[which]: _alembic_upgrade(sync_conn, t))
        yield out
    finally:
        for eng in out.engines.values():
            await eng.dispose()
        async with admin.begin() as c:
            for s in schemas.values():
                await c.execute(sa.text(f'DROP SCHEMA IF EXISTS "{s}" CASCADE'))
        await admin.dispose()


@contextlib.asynccontextmanager
async def _with_client(dbs_obj, monkeypatch):
    monkeypatch.setattr(config_module.settings, "API_KEY", KEY)

    async def override(request: Request):
        async with dbs_obj.session(request.headers.get("X-Test-Db", "src")) as s:
            yield s

    app.dependency_overrides[get_db] = override
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", timeout=60) as ac:
            yield ac
    finally:
        app.dependency_overrides.clear()


async def db_revisions(engine) -> list:
    async with engine.connect() as c:
        return (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all()


async def seed_auth(engine, tag: str = "a") -> None:
    now = datetime(2026, 12, 19, 9, 0, 0, tzinfo=timezone.utc)
    exp = datetime(2026, 12, 19, 9, 10, 0, tzinfo=timezone.utc)
    async with engine.begin() as c:
        cid = (await c.execute(sa.text(
            "INSERT INTO owner_auth_contexts (token_hash, created_at, expires_at, authenticated_at) "
            "VALUES (:h, :n, :e, :n) RETURNING id"), {"h": tag * 64, "n": now, "e": exp})).scalar_one()
        await c.execute(sa.text(
            "INSERT INTO owner_auth_challenges (context_id, code_salt, code_hash, status, attempts, created_at, expires_at) "
            "VALUES (:c, 'salt', :h, 'sent', 2, :n, :e)"), {"c": cid, "h": tag * 64, "n": now, "e": exp})
        await c.execute(sa.text(
            "INSERT INTO owner_auth_limits (key, stamps, updated_at) VALUES (:k, '[1.0]', :n)"), {"k": "k-" + tag, "n": now})


async def auth_rows(engine) -> dict:
    out = {}
    async with engine.connect() as c:
        for t in sorted(AUTH_TABLES):
            out[t] = [tuple(r) for r in (await c.execute(sa.text(f'SELECT * FROM "{t}" ORDER BY id'))).all()]
    return out


def _members(z: bytes) -> dict:
    with zipfile.ZipFile(io.BytesIO(z)) as f:
        return {i.filename: f.read(i) for i in f.infolist()}


@pytest.mark.parametrize("src_rev,tgt_rev", [("head", "head")])
async def test_zip_roundtrip_head_to_head_new_contract(monkeypatch, src_rev, tgt_rev):
    async with _open_dbs(src_rev, tgt_rev) as d, _with_client(d, monkeypatch) as c:
        rows = seed_rows(bulk=20)
        await seed(d.engines["src"], rows)
        assert await db_revisions(d.engines["src"]) == ["0016"]
        z = await download(c)
        mf = json.loads(_members(z)["manifest.json"])
        assert mf["format_version"] == 1 and mf["schema_revision"] == "0016"
        assert sorted(_members(z)) == sorted(["manifest.json"] + [f"{t}.csv" for t in bf.TABLE_ORDER])
        pv = await preview(c, z)
        assert pv.status_code == 200, pv.text
        rs = await restore(c, z, pv.json()["confirm_token"])
        assert rs.status_code == 200 and rs.json()["status"] == "restored", rs.text
        assert await raw_tables(d.engines["src"]) == await raw_tables(d.engines["tgt"])
        assert await db_revisions(d.engines["tgt"]) == ["0016"]      # 리비전을 위장·변경하지 않음
        z2 = await download(c, "tgt")
        a, b = _members(z), _members(z2)
        assert {k: v for k, v in a.items() if k != "manifest.json"} == {k: v for k, v in b.items() if k != "manifest.json"}


async def test_unknown_or_incomplete_db_revisions_are_refused_without_changes(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    tgt = dbs.engines["tgt"]
    before = await counts(tgt)

    async def refused():
        r = await preview(client, z)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text
        r = await restore(client, z, svc.make_token(bf.read_backup(z).file_sha256, "x", "y"))
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text
        assert await counts(tgt) == before

    for bad in ("0012", "0013", "0014", "0015", "0099", "0016 ", "9999", ""):
        async with tgt.begin() as c:
            await c.execute(sa.text("UPDATE alembic_version SET version_num = :v"), {"v": bad})
        await refused()
    async with tgt.begin() as c:                                                   # 복수 head
        await c.execute(sa.text("UPDATE alembic_version SET version_num = '0016'"))
        await c.execute(sa.text("INSERT INTO alembic_version (version_num) VALUES ('0013')"))
    await refused()
    async with tgt.begin() as c:                                                   # head 없음
        await c.execute(sa.text("DELETE FROM alembic_version"))
    await refused()
    async with tgt.begin() as c:
        await c.execute(sa.text("INSERT INTO alembic_version (version_num) VALUES ('0016')"))
        await c.execute(sa.text("DROP TABLE owner_auth_limits"))                   # 0016 인데 인증 테이블 누락
    await refused()
    async with tgt.begin() as c:
        await c.execute(sa.text("CREATE TABLE owner_auth_limits (id serial PRIMARY KEY, key varchar(64) UNIQUE NOT NULL, stamps text, updated_at timestamptz)"))
        await c.execute(sa.text("ALTER TABLE owner_auth_contexts DROP COLUMN revoked_at"))      # 필요한 열 누락
    await refused()
    async with tgt.begin() as c:
        await c.execute(sa.text("ALTER TABLE owner_auth_contexts ADD COLUMN revoked_at timestamptz"))
    pv = await preview(client, z)                                                  # 정상 복구하면 다시 허용
    assert pv.status_code == 200, pv.text
    # 장부 열 검사는 그대로: 장부 테이블 열이 어긋나면 0014 여도 거절
    async with tgt.begin() as c:
        await c.execute(sa.text("ALTER TABLE categories ADD COLUMN stray_col integer"))
    await refused()


async def test_ledger_roundtrip_with_auth_rows_excludes_and_never_overwrites_auth_state(dbs, client):
    await seed(dbs.engines["src"], seed_rows(bulk=5))
    await seed_auth(dbs.engines["src"], "a")
    await seed_auth(dbs.engines["tgt"], "b")                       # 대상은 빈 장부 + 인증 행 존재
    src_auth, tgt_auth = await auth_rows(dbs.engines["src"]), await auth_rows(dbs.engines["tgt"])
    assert src_auth != tgt_auth and all(tgt_auth[t] for t in AUTH_TABLES)
    z = await download(client)
    names = set(_members(z))
    assert len(names) == 22 and not any(a in n for a in AUTH_TABLES for n in names)
    assert b"a" * 64 not in b"".join(_members(z).values())          # 인증 해시가 ZIP 어디에도 없다
    pv = await preview(client, z)
    assert pv.status_code == 200, pv.text                          # 인증 행 때문에 '비어 있지 않음' 판정이 되지 않는다
    rs = await restore(client, z, pv.json()["confirm_token"])
    assert rs.status_code == 200 and rs.json()["status"] == "restored", rs.text
    assert await raw_tables(dbs.engines["src"]) == await raw_tables(dbs.engines["tgt"])
    assert await auth_rows(dbs.engines["tgt"]) == tgt_auth          # 복원이 현재 인증 상태를 덮어쓰지 않음
    assert await auth_rows(dbs.engines["src"]) == src_auth


async def test_empty_backup_into_empty_ledger_with_auth_rows_and_download_of_auth_only_db(dbs, client):
    await seed_auth(dbs.engines["src"], "a")
    await seed_auth(dbs.engines["tgt"], "b")
    z = await download(client)                                      # 장부는 비고 인증 행만 있는 DB 의 백업
    assert all(n == 0 for n in bf.read_backup(z).counts.values())
    before = await auth_rows(dbs.engines["tgt"])
    pv = await preview(client, z)
    assert pv.status_code == 200 and pv.json()["no_change"] is True
    rs = await restore(client, z, pv.json()["confirm_token"])
    assert rs.status_code == 200 and rs.json()["status"] == "no_change"
    assert await auth_rows(dbs.engines["tgt"]) == before


async def test_non_empty_ledger_is_still_refused_even_with_auth_rows(dbs, client):
    await seed(dbs.engines["src"], seed_rows())
    z = await download(client)
    await seed_auth(dbs.engines["tgt"], "b")
    pv = await preview(client, z)
    tok = pv.json()["confirm_token"]
    await seed(dbs.engines["tgt"], {**{t: [] for t in bf.TABLE_ORDER}, "categories": [(50, "끼어든", "expense", True, False, 0)]})
    before, auth_before = await raw_tables(dbs.engines["tgt"]), await auth_rows(dbs.engines["tgt"])
    r = await restore(client, z, tok)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "not_empty"
    r = await preview(client, z)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "not_empty"
    assert await raw_tables(dbs.engines["tgt"]) == before and await auth_rows(dbs.engines["tgt"]) == auth_before


async def test_atomic_rollback_and_next_ids_with_auth_rows_present(dbs, client, monkeypatch):
    await seed(dbs.engines["src"], seed_rows())
    await seed_auth(dbs.engines["tgt"], "b")
    z = await download(client)
    tok = (await preview(client, z)).json()["confirm_token"]
    before_seq, auth_before = await seq_state(dbs.engines["tgt"]), await auth_rows(dbs.engines["tgt"])

    async def boom(name):
        if name == "restore_inserted":
            raise RuntimeError("SECRET-ROW-VALUE injected")
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(svc, "_checkpoint", boom)
        r = await restore(client, z, tok)
    assert r.status_code == 500 and r.json()["detail"]["code"] == "restore_failed" and "SECRET" not in r.text
    assert sum((await counts(dbs.engines["tgt"])).values()) == 0
    assert await seq_state(dbs.engines["tgt"]) == before_seq and await auth_rows(dbs.engines["tgt"]) == auth_before
    assert (await restore(client, z, tok)).status_code == 200
    async with dbs.engines["tgt"].begin() as c:                                    # 복원 뒤 새 번호는 기존 최대 id 보다 크다
        new_tx = (await c.execute(sa.text(
            "INSERT INTO transactions (kind, amount, occurred_on, status, created_at) "
            "VALUES ('income', 1, DATE '2026-12-01', 'normal', now()) RETURNING id"))).scalar_one()
        new_cat = (await c.execute(sa.text(
            "INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('새','expense',true,false,0) RETURNING id"))).scalar_one()
    assert new_tx > 9 and new_cat > 4
    assert await auth_rows(dbs.engines["tgt"]) == auth_before


# ── 카드 명세서 계좌 기준(0015): 구형 0013 ZIP → 빈 0015 DB, 새 ZIP 왕복, 0013/0014 DB 거절 ─────────────────

def _statement_rows_with_basis(rows):
    # 카드 설정(채무 3·출금 1)과 다른 저장 기준을 가진 명세서: 새 ZIP 은 이 값을 그대로 왕복해야 한다.
    rows["accounts"].append((4, "다른출금", "checking", 0, date(2026, 12, 1), True, False, None, NOW))
    rows["card_statements"] = [rows["card_statements"][0][:-3] + (3, 4, False)]
    return rows


async def test_new_zip_roundtrips_stored_statement_basis_exactly(dbs, client):
    rows = _statement_rows_with_basis(seed_rows())
    await seed(dbs.engines["src"], rows)
    z = await download(client)
    pv = await preview(client, z)
    assert pv.status_code == 200 and pv.json()["source_revision"] == "0016", pv.text
    rs = await restore(client, z, pv.json()["confirm_token"])
    assert rs.status_code == 200, rs.text
    got = (await raw_tables(dbs.engines["tgt"]))["card_statements"]
    assert [r[-3:] for r in got] == [(3, 4, False)]                        # 카드 현재값(3,1)이 아니라 저장 기준 그대로
    assert await raw_tables(dbs.engines["src"]) == await raw_tables(dbs.engines["tgt"])


async def test_legacy_0013_zip_restores_into_empty_0016_db_with_card_basis_and_flag(dbs, client):
    rows = seed_rows(bulk=3)
    rows["account_reconciliations"] = []
    legacy = bf.build_backup_zip(rows, NOW, legacy_contract=True)
    assert json.loads(_members(legacy)["manifest.json"])["schema_revision"] == "0013"
    before_auth = await auth_rows(dbs.engines["tgt"])
    pv = await preview(client, legacy)
    assert pv.status_code == 200 and pv.json()["source_revision"] == "0013", pv.text
    rs = await restore(client, legacy, pv.json()["confirm_token"])
    assert rs.status_code == 200 and rs.json()["status"] == "restored", rs.text
    got = await raw_tables(dbs.engines["tgt"])
    card = got["cards"][0]
    assert [r[-3:] for r in got["card_statements"]] == [(card[2], card[3], True)]    # 백업 Card 값 + 이관 표시
    assert [r[:-3] for r in got["card_statements"]] == [r[:-3] for r in rows["card_statements"]]
    assert {t: got[t] for t in bf.TABLE_ORDER if t != "card_statements"} == {t: rows[t] for t in bf.TABLE_ORDER if t != "card_statements"}
    assert await auth_rows(dbs.engines["tgt"]) == before_auth
    z2 = await download(client, "tgt")                                     # 이후 내려받기는 새 0016 계약
    assert json.loads(_members(z2)["manifest.json"])["schema_revision"] == "0016"


# ── 기존 0013/0014 DB: 옛 열 구성(0013 계약)으로 내보내기·복원이 계속 된다 ──────────────────────────────────

@pytest.mark.parametrize("old", ["0013", "0014", "0015"])
async def test_old_db_revisions_reject_download_preview_and_restore_without_changes(monkeypatch, old):
    async with _open_dbs(old, old) as d, _with_client(d, monkeypatch) as c:
        rows = seed_rows(bulk=3)
        await seed(d.engines["src"], rows, legacy_statements=old != "0015", source_revision=old)
        if old != "0013":
            await seed_auth(d.engines["src"], "a")
            await seed_auth(d.engines["tgt"], "b")
        src_before, tgt_before = await legacy_tables(d.engines["src"], old), await legacy_tables(d.engines["tgt"], old)
        seq_before = {which: await seq_state(d.engines[which], source_revision=old) for which in ("src", "tgt")}
        auth_before = await auth_rows(d.engines["tgt"]) if old != "0013" else None
        z = bf.build_backup_zip(rows, NOW)
        r = await c.get(f"{BASE}/backups/download", headers=H("src"))
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text
        r = await preview(c, z)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text
        token = svc.make_token(bf.read_backup(z).file_sha256, "x", "y")
        r = await restore(c, z, token)
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text
        assert await legacy_tables(d.engines["src"], old) == src_before
        assert await legacy_tables(d.engines["tgt"], old) == tgt_before
        for which in ("src", "tgt"):
            assert await db_revisions(d.engines[which]) == [old]
            assert await seq_state(d.engines[which], source_revision=old) == seq_before[which]
        if auth_before is not None:
            assert await auth_rows(d.engines["tgt"]) == auth_before


@pytest.mark.parametrize("claimed", ["0013", "0014", "0015"])
async def test_revision_label_must_match_the_real_column_layout(monkeypatch, claimed):
    """리비전 문자열과 실제 card_statements 열 구성이 어긋난 DB 는(위장) 내보내기·미리보기 모두 거절한다."""
    actual = "0014" if claimed == "0015" else "head"
    async with _open_dbs(actual, actual) as d, _with_client(d, monkeypatch) as c:
        async with d.engines["src"].begin() as conn:
            await conn.execute(sa.text("UPDATE alembic_version SET version_num = :v"), {"v": claimed})
        r = await c.get(f"{BASE}/backups/download", headers=H("src"))
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text
        r = await preview(c, bf.build_backup_zip(sample_rows(), NOW), "src")
        assert r.status_code == 409 and r.json()["detail"]["code"] == "schema_mismatch", r.text


@pytest.mark.parametrize("revision", ["0013", "0015"])
async def test_golden_old_zip_restores_to_0016_with_empty_reconciliations(dbs, client, revision):
    data = (Path(__file__).parent / "fixtures" / f"reconciliation-baseline-source-{revision}.zip").read_bytes()
    parsed = bf.read_backup(data)
    await seed_auth(dbs.engines["tgt"], "b")
    auth_before = await auth_rows(dbs.engines["tgt"])
    pv = await preview(client, data)
    assert pv.status_code == 200 and pv.json()["source_revision"] == revision, pv.text
    result = await restore(client, data, pv.json()["confirm_token"])
    assert result.status_code == 200, result.text
    restored = await raw_tables(dbs.engines["tgt"])
    assert restored == parsed.rows and restored["account_reconciliations"] == []
    assert await db_revisions(dbs.engines["tgt"]) == ["0016"]
    assert await auth_rows(dbs.engines["tgt"]) == auth_before
    assert bf.read_backup(await download(client, "tgt")).source_revision == "0016"


async def assert_waiting_on_financial_lock_before_table_locks(engine, pid, holder_pid):
    """Observe the real backend's ungranted advisory lock, not elapsed task timing."""
    async def observe():
        async with engine.connect() as conn:
            while True:
                waiting = (await conn.execute(sa.text(
                    "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=:pid "
                    "AND locktype='advisory' AND NOT granted)"), {"pid": pid})).scalar_one()
                if waiting:
                    blockers = (await conn.execute(sa.text("SELECT pg_blocking_pids(:pid)"), {"pid": pid})).scalar_one()
                    assert holder_pid in blockers
                    finance_locks = (await conn.execute(sa.text(
                        "SELECT c.relname, l.mode, l.granted FROM pg_locks l "
                        "JOIN pg_class c ON c.oid=l.relation JOIN pg_namespace n ON n.oid=c.relnamespace "
                        "WHERE l.pid=:pid AND n.nspname=current_schema() "
                        "AND c.relname = ANY(CAST(:tables AS text[]))"),
                        {"pid": pid, "tables": list(bf.TABLE_ORDER)})).all()
                    assert finance_locks == [], finance_locks
                    return
                await asyncio.sleep(0.01)
    await asyncio.wait_for(observe(), 3)


async def test_restore_waits_for_financial_lock_before_any_financial_table_lock(dbs, client, monkeypatch):
    from app.services.financial_lock_service import acquire_financial_lock
    await seed(dbs.engines["src"], seed_rows())
    data = await download(client)
    token = (await preview(client, data)).json()["confirm_token"]
    pid_ready = asyncio.get_running_loop().create_future()
    original = svc.acquire_financial_lock

    async def capture_pid(session):
        pid = (await session.execute(sa.text("SELECT pg_backend_pid()"))).scalar_one()
        pid_ready.set_result(pid)
        await original(session)
    monkeypatch.setattr(svc, "acquire_financial_lock", capture_pid)
    async with dbs.session("tgt") as holder:
        await acquire_financial_lock(holder)
        holder_pid = (await holder.execute(sa.text("SELECT pg_backend_pid()"))).scalar_one()
        task = asyncio.create_task(restore(client, data, token))
        try:
            pid = await asyncio.wait_for(pid_ready, 3)
            await assert_waiting_on_financial_lock_before_table_locks(dbs.engines["tgt"], pid, holder_pid)
            assert not task.done()
        finally:
            await holder.rollback()
            result = await asyncio.wait_for(task, 10)
    assert result.status_code == 200, result.text
    assert await raw_tables(dbs.engines["tgt"]) == await raw_tables(dbs.engines["src"])
