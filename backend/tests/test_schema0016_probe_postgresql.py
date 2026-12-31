"""Clone probe tests: synthetic rows in guarded private PostgreSQL schemas."""
import importlib.util
import json
from pathlib import Path

import pytest
import pytest_asyncio
import sqlalchemy as sa

from tests import test_backup_postgresql as pg

PROBE_PATH = Path(__file__).resolve().parents[2] / "scripts" / "migrations" / "schema0016_probe.py"
spec = importlib.util.spec_from_file_location("schema0016_probe", PROBE_PATH)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)
pytestmark = pg.pytestmark


@pytest_asyncio.fixture
async def old_engine():
    async with pg._open_dbs("0015", "0015") as dbs:
        engine = dbs.engines["src"]
        rows = pg.seed_rows(bulk=3)
        rows["account_reconciliations"] = []
        await pg.seed(engine, rows, source_revision="0015")
        await pg.seed_auth(engine, "q")
        yield engine


async def take_snapshot(engine, revision="0015"):
    async with engine.begin() as conn:
        return await probe.snapshot(conn, revision)


async def test_rehearsal_preserves_all_old_rows_sequences_structure_and_balances(old_engine, monkeypatch):
    before = await take_snapshot(old_engine)
    raw_before = await pg.legacy_tables(old_engine, "0015")
    auth_before = await pg.auth_rows(old_engine)
    seq_before = await pg.seq_state(old_engine, "0015")
    observed = []
    original_snapshot = probe.snapshot

    async def record_snapshot(conn, revision):
        value = await original_snapshot(conn, revision)
        if not observed or observed[-1] != revision:
            observed.append(revision)
        return value

    monkeypatch.setattr(probe, "snapshot", record_snapshot)
    async with old_engine.connect() as conn:
        result = await probe.rehearse(conn, str(pg.MIGRATIONS))
    assert observed == ["0015", "0016", "0015", "0016"]
    after = await take_snapshot(old_engine, "0016")
    probe.compare_snapshots(before, after)
    assert await pg.legacy_tables(old_engine, "0015") == raw_before
    assert await pg.auth_rows(old_engine) == auth_before
    assert await pg.seq_state(old_engine, "0015") == seq_before
    assert await pg.db_revisions(old_engine) == ["0016"]
    assert result == {
        "status": "rehearsal-ok", "from_revision": "0015", "to_revision": "0016",
        "roundtrip_verified": True, "old_tables_equal": True, "sequences_equal": True,
        "balances_equal": True, "structure_equal": True, "old_table_count": 23,
        "old_row_count": sum(map(len, raw_before.values())) + sum(map(len, auth_before.values())),
        "new_table_rows": 0, "postgres_version_num": before["postgres_version_num"],
    }
    serialized = json.dumps([before, after, result], ensure_ascii=False)
    for private_value in ("q" * 64, "국민", "식당", "넷플릭스", "key-1"):
        assert private_value not in serialized


@pytest.mark.parametrize("change", ["extra_table", "wrong_head", "missing_column"])
async def test_snapshot_rejects_unexpected_contract(old_engine, change):
    sql = {
        "extra_table": "CREATE TABLE unexpected_table (id integer PRIMARY KEY)",
        "wrong_head": "UPDATE alembic_version SET version_num = '0014'",
        "missing_column": "ALTER TABLE accounts DROP COLUMN note",
    }[change]
    async with old_engine.begin() as conn:
        await conn.execute(sa.text(sql))
    with pytest.raises(probe.RehearsalError):
        await take_snapshot(old_engine)


@pytest.mark.parametrize(("sql", "changed_field"), [
    ("UPDATE accounts SET name = 'changed synthetic name' WHERE id = 1", "tables"),
    ("SELECT nextval(pg_get_serial_sequence('accounts', 'id'))", "sequences"),
    ("ALTER TABLE accounts ALTER COLUMN name TYPE varchar(250)", "structure_sha256"),
    ("UPDATE ledger_entries SET signed_amount = signed_amount + 1 WHERE id = 2", "balances_sha256"),
    ("UPDATE owner_auth_limits SET stamps = '[2.0]'", "tables"),
])
async def test_compare_detects_old_state_changes(old_engine, sql, changed_field):
    before = await take_snapshot(old_engine)
    async with old_engine.begin() as conn:
        await conn.execute(sa.text(sql))
    after = await take_snapshot(old_engine)
    assert before[changed_field] != after[changed_field]
    with pytest.raises(probe.RehearsalError):
        probe.compare_snapshots(before, after)


async def test_cli_guard_rejects_test_database_before_any_ddl(old_engine):
    log = pg.StatementLog(old_engine)
    async with old_engine.connect() as conn:
        with pytest.raises(probe.RehearsalError):
            await probe.assert_rehearsal_target(conn)
    assert not log.writes()
    assert await pg.db_revisions(old_engine) == ["0015"]


