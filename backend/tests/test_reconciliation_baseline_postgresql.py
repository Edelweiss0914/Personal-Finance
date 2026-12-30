"""Real 0015→0016 migration and financial-lock tests in guarded synthetic PG schemas."""
import asyncio
import contextlib

import pytest
import sqlalchemy as sa

from app.core.database import require_schema_0016
from app.models.account import Account, AccountKind
from app.models.account_reconciliation import AccountReconciliation
from app.schemas.account import AccountUpdate
from app.services import account_service
from app.services.financial_lock_service import acquire_financial_lock
from tests.test_backup_postgresql import (  # noqa: F401 -- pytest fixture reuse
    PG_URL, NOW, _alembic_upgrade, _open_dbs, dbs, seed, seed_rows,
)
from tests.test_owner_auth_postgresql import _alembic_downgrade

pytestmark = [pytest.mark.asyncio, pytest.mark.skipif(
    not PG_URL, reason="BACKUP_TEST_DATABASE_URL unset: isolated PostgreSQL required")]


async def old_tables(engine):
    async with engine.connect() as conn:
        names = await conn.run_sync(lambda c: sa.inspect(c).get_table_names())
        return {name: (await conn.execute(sa.text(f'SELECT * FROM "{name}" ORDER BY 1'))).all()
                for name in names if name not in {"alembic_version", "account_reconciliations"}}


async def version(engine):
    async with engine.connect() as conn:
        return (await conn.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all()


async def test_real_0015_upgrade_preserves_every_old_row_and_balance_then_empty_downgrade():
    async with _open_dbs("0015", "0015") as d:
        engine = d.engines["src"]
        rows = seed_rows(bulk=7)
        rows["account_reconciliations"] = []
        await seed(engine, rows)
        before = await old_tables(engine)
        balances = {a[0]: a[3] + sum(e[3] for e in rows["ledger_entries"] if e[2] == a[0])
                    for a in rows["accounts"]}
        async with engine.connect() as conn:
            with pytest.raises(RuntimeError):
                await require_schema_0016(conn)
        async with engine.begin() as conn:
            await conn.run_sync(lambda c: _alembic_upgrade(c, "0016"))
        assert await version(engine) == ["0016"]
        assert await old_tables(engine) == before
        async with engine.connect() as conn:
            await require_schema_0016(conn)
            assert (await conn.execute(sa.text("SELECT count(*) FROM account_reconciliations"))).scalar_one() == 0
        async with d.session("src") as session:
            for aid, expected in balances.items():
                assert await account_service.get_balance(session, aid) == expected
        async with engine.begin() as conn:
            await conn.run_sync(lambda c: _alembic_downgrade(c, "0015"))
        assert await version(engine) == ["0015"]
        assert await old_tables(engine) == before
        async with engine.connect() as conn:
            assert "account_reconciliations" not in await conn.run_sync(lambda c: sa.inspect(c).get_table_names())


@pytest.mark.parametrize("kind", ["check", "adjust", "reverse"])
async def test_downgrade_refuses_any_history_including_zero_delta(dbs, kind):
    engine = dbs.engines["src"]
    rows = seed_rows()
    rows["account_reconciliations"] = []
    await seed(engine, rows)
    async with dbs.session("src") as session:
        original = AccountReconciliation(account_id=1, kind="check" if kind == "check" else "adjust",
            observed_balance=980_500, book_balance_before=980_000, delta=0 if kind == "check" else 500,
            reason="fixture", request_key="original", reverses_id=None, created_at=NOW)
        session.add(original)
        await session.flush()
        if kind == "reverse":
            session.add(AccountReconciliation(account_id=1, kind="reverse", observed_balance=None,
                book_balance_before=980_500, delta=-500, reason="fixture", request_key="reverse",
                reverses_id=original.id, created_at=NOW))
        await session.commit()
    before = await old_tables(engine)
    async with engine.connect() as conn:
        history = (await conn.execute(sa.text("SELECT * FROM account_reconciliations ORDER BY id"))).all()
    with pytest.raises(RuntimeError):
        async with engine.begin() as conn:
            await conn.run_sync(lambda c: _alembic_downgrade(c, "0015"))
    assert await version(engine) == ["0016"]
    assert await old_tables(engine) == before
    async with engine.connect() as conn:
        assert (await conn.execute(sa.text("SELECT * FROM account_reconciliations ORDER BY id"))).all() == history


async def wait_for_advisory_waiter(engine, pid):
    deadline = asyncio.get_running_loop().time() + 3
    async with engine.connect() as conn:
        while asyncio.get_running_loop().time() < deadline:
            blocked = await conn.scalar(sa.text(
                "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=:pid "
                "AND locktype='advisory' AND NOT granted)"), {"pid": pid})
            if blocked:
                return
            await asyncio.sleep(0.02)
    pytest.fail("account update never waited for the shared financial advisory lock")


@pytest.mark.parametrize("field", ["opening_balance", "kind"])
async def test_account_update_waits_for_lock_and_refreshes_stale_identity(dbs, field):
    engine = dbs.engines["src"]
    rows = seed_rows()
    rows["account_reconciliations"] = []
    await seed(engine, rows)
    async with dbs.session("src") as holder, dbs.session("src") as editor:
        stale = await editor.get(Account, 1)
        original = stale.opening_balance if field == "opening_balance" else stale.kind
        pid = await editor.scalar(sa.text("SELECT pg_backend_pid()"))
        await acquire_financial_lock(holder)
        # Concurrent writer changes the value and adds history before releasing the lock.
        new = 2_000_000 if field == "opening_balance" else AccountKind.savings
        await holder.execute(sa.update(Account).where(Account.id == 1).values(**{field: new}))
        holder.add(AccountReconciliation(account_id=1, kind="adjust", observed_balance=1_980_500,
            book_balance_before=1_980_000, delta=500, reason="fixture", request_key="concurrent",
            reverses_id=None, created_at=NOW))
        await holder.flush()
        task = asyncio.create_task(account_service.update_account(editor, stale, AccountUpdate(**{field: original})))
        try:
            await wait_for_advisory_waiter(engine, pid)
            assert not task.done()
            await holder.commit()
            with pytest.raises(account_service.AccountHistoryConflict):
                await asyncio.wait_for(task, timeout=4)
            # Service rejection must release its transaction lock before caller cleanup.
            async with dbs.session("src") as follower:
                await asyncio.wait_for(acquire_financial_lock(follower), timeout=1)
                await follower.rollback()
            await editor.rollback()
        finally:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            await holder.rollback()
    async with dbs.session("src") as session:
        current = await session.get(Account, 1)
        assert getattr(current, field) == new
        assert await session.scalar(sa.select(sa.func.count()).select_from(AccountReconciliation)) == 1


async def test_startup_schema_guard_rejects_missing_and_multiple_heads(dbs):
    engine = dbs.engines["src"]
    # DDL and version rows are rolled back; never alter a shared/public schema.
    async with engine.connect() as conn:
        async with conn.begin():
            await conn.execute(sa.text("INSERT INTO alembic_version(version_num) VALUES ('0015')"))
            with pytest.raises(RuntimeError):
                await require_schema_0016(conn)
            await conn.rollback()
    async with engine.connect() as conn:
        async with conn.begin():
            await conn.execute(sa.text("DROP TABLE alembic_version"))
            with pytest.raises(RuntimeError):
                await require_schema_0016(conn)
            await conn.rollback()
    assert await version(engine) == ["0016"]


async def test_downgrade_waits_for_inflight_insert_then_refuses_data_loss(dbs):
    engine = dbs.engines["src"]
    rows = seed_rows()
    rows["account_reconciliations"] = []
    await seed(engine, rows)
    before = await old_tables(engine)
    migration_pid = asyncio.get_running_loop().create_future()

    async def downgrade():
        async with engine.begin() as conn:
            migration_pid.set_result(await conn.scalar(sa.text("SELECT pg_backend_pid()")))
            await conn.run_sync(lambda c: _alembic_downgrade(c, "0015"))

    async with dbs.session("src") as writer:
        row = AccountReconciliation(account_id=1, kind="check", observed_balance=980_500,
            book_balance_before=980_000, delta=0, reason="in-flight fixture",
            request_key="inflight-check", reverses_id=None, created_at=NOW)
        writer.add(row)
        await writer.flush()  # Holds RowExclusiveLock, but the row is not yet visible to migration.
        row_id = row.id
        writer_pid = await writer.scalar(sa.text("SELECT pg_backend_pid()"))
        task = asyncio.create_task(downgrade())
        try:
            pid = await asyncio.wait_for(migration_pid, timeout=3)
            deadline = asyncio.get_running_loop().time() + 3
            async with engine.connect() as observer:
                assert await observer.scalar(sa.text(
                    "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=:pid "
                    "AND relation='account_reconciliations'::regclass "
                    "AND mode='RowExclusiveLock' AND granted)"), {"pid": writer_pid})
                while asyncio.get_running_loop().time() < deadline:
                    waiting = await observer.scalar(sa.text(
                        "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid=:pid "
                        "AND relation='account_reconciliations'::regclass "
                        "AND mode='AccessExclusiveLock' AND NOT granted)"), {"pid": pid})
                    if waiting:
                        break
                    await asyncio.sleep(0.02)
                else:
                    pytest.fail("downgrade did not wait for AccessExclusiveLock on reconciliation history")
            assert not task.done()
            await writer.commit()
            with pytest.raises(RuntimeError):
                await asyncio.wait_for(task, timeout=4)
        finally:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            await writer.rollback()
    assert await version(engine) == ["0016"]
    assert await old_tables(engine) == before
    async with dbs.session("src") as session:
        saved = await session.get(AccountReconciliation, row_id)
        assert saved is not None
        assert saved.request_key == "inflight-check" and saved.kind == "check" and saved.delta == 0
        assert await session.scalar(sa.select(sa.func.count()).select_from(AccountReconciliation)) == 1
