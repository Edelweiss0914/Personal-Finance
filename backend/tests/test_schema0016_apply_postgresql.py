"""One-time transition tests use only a guarded synthetic PostgreSQL schema."""
import importlib.util
import json
from pathlib import Path
import sys
from unittest import mock
import uuid

import pytest
import pytest_asyncio
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import create_async_engine

from tests import test_backup_postgresql as pg

ROOT = Path(__file__).resolve().parents[2]
probe_spec = importlib.util.spec_from_file_location("apply_test_probe", ROOT / "scripts/migrations/schema0016_probe.py")
probe = importlib.util.module_from_spec(probe_spec)
probe_spec.loader.exec_module(probe)
apply_spec = importlib.util.spec_from_file_location("schema0016_apply_tested", ROOT / "scripts/migrations/schema0016_apply.py")
driver = importlib.util.module_from_spec(apply_spec)
with mock.patch.dict(sys.modules, {"schema0016_probe": probe}):
    apply_spec.loader.exec_module(driver)
pytestmark = pg.pytestmark


@pytest_asyncio.fixture
async def old_engine():
    # Unlike _open_dbs, keep no administrator or target pool alive: the real
    # migration guard must reject every additional client in this database.
    pg._require_isolated_url()
    schema = "bkt_apply_" + uuid.uuid4().hex[:10]
    admin = create_async_engine(pg.PG_URL)
    engine = None
    try:
        async with admin.begin() as conn:
            await conn.execute(sa.text(f'CREATE SCHEMA "{schema}"'))
        await admin.dispose()
        engine = pg._engine(schema)
        async with engine.begin() as conn:
            await conn.run_sync(lambda sync_conn: pg._alembic_upgrade(sync_conn, "0015"))
        rows = pg.seed_rows(bulk=3)
        rows["account_reconciliations"] = []
        await pg.seed(engine, rows, source_revision="0015")
        await pg.seed_auth(engine, "z")
        yield engine
    finally:
        if engine is not None:
            await engine.dispose()
        async with admin.begin() as conn:
            await conn.execute(sa.text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        await admin.dispose()


async def snapshot(engine, revision="0015"):
    async with engine.begin() as conn:
        return await probe.snapshot(conn, revision)


async def test_apply_preserves_old_financial_auth_sequence_structure_and_balance_state(old_engine):
    before = await snapshot(old_engine)
    rows = await pg.legacy_tables(old_engine, "0015")
    auth = await pg.auth_rows(old_engine)
    sequences = await pg.seq_state(old_engine, "0015")
    async with old_engine.connect() as conn:
        result = await driver.apply(conn, str(pg.MIGRATIONS))
    after = await snapshot(old_engine, "0016")
    probe.compare_snapshots(before, after)
    assert await pg.legacy_tables(old_engine, "0015") == rows
    assert await pg.auth_rows(old_engine) == auth
    assert await pg.seq_state(old_engine, "0015") == sequences
    assert await pg.db_revisions(old_engine) == ["0016"]
    assert result == {
        "status": "applied", "from_revision": "0015", "to_revision": "0016",
        "old_tables_equal": True, "sequences_equal": True, "balances_equal": True,
        "structure_equal": True, "old_table_count": 23,
        "old_row_count": before["old_row_count"], "new_table_rows": 0,
    }
    assert "z" * 64 not in json.dumps(result)


@pytest.mark.parametrize("sql", [
    "UPDATE alembic_version SET version_num = '0014'",
    "ALTER TABLE accounts DROP COLUMN note",
    "CREATE TABLE unexpected_table (id integer PRIMARY KEY)",
])
async def test_apply_rejects_unexpected_old_contract_without_migration(old_engine, sql):
    async with old_engine.begin() as conn:
        await conn.execute(sa.text(sql))
    expected_revision = await pg.db_revisions(old_engine)
    async with old_engine.connect() as conn:
        with pytest.raises(probe.RehearsalError):
            await driver.apply(conn, str(pg.MIGRATIONS))
    assert await pg.db_revisions(old_engine) == expected_revision
    async with old_engine.connect() as conn:
        assert (await conn.execute(sa.text("SELECT to_regclass('account_reconciliations')"))).scalar_one() is None


async def test_failed_preservation_check_rolls_back_schema_and_ddl(old_engine, monkeypatch):
    before = await snapshot(old_engine)
    def reject(*args):
        raise probe.RehearsalError("synthetic preservation mismatch")
    monkeypatch.setattr(probe, "compare_snapshots", reject)
    async with old_engine.connect() as conn:
        with pytest.raises(probe.RehearsalError):
            await driver.apply(conn, str(pg.MIGRATIONS))
    assert await pg.db_revisions(old_engine) == ["0015"]
    assert await snapshot(old_engine) == before


async def test_additional_database_client_blocks_apply_before_migration(old_engine):
    before = await snapshot(old_engine)
    async with old_engine.connect() as other:
        await other.execute(sa.text("SELECT 1"))
        async with old_engine.connect() as conn:
            with pytest.raises(probe.RehearsalError):
                await driver.apply(conn, str(pg.MIGRATIONS))
    assert await pg.db_revisions(old_engine) == ["0015"]
    assert await snapshot(old_engine) == before