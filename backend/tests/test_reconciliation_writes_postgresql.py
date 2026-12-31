"""Real PostgreSQL serialization/preservation for B, only in guarded synthetic schemas."""
import asyncio
import contextlib
import importlib
from datetime import date

import pytest
import sqlalchemy as sa

from app.models.account import Account
from app.schemas.account import AccountUpdate
from app.schemas.transaction import TransactionCreate
from app.services import account_service, transaction_service
from app.services.financial_lock_service import acquire_financial_lock
from tests.test_backup_postgresql import (  # noqa: F401 -- pytest fixture imports
    H, PG_URL, auth_rows, client, dbs, download, legacy_tables, preview, restore, seed, seed_auth, seed_rows,
)
from tests.test_reconciliation_baseline_postgresql import old_tables, wait_for_advisory_waiter
from tests.test_reconciliation_writes import write_body

pytestmark = [pytest.mark.asyncio, pytest.mark.skipif(not PG_URL, reason="BACKUP_TEST_DATABASE_URL unset: isolated PostgreSQL required")]
BASE = "/api/v1/accounts/1/reconciliations"


def service():
    return importlib.import_module("app.services.reconciliation_service")


async def seeded(dbs, which="src"):
    rows = seed_rows()
    rows["account_reconciliations"] = []
    await seed(dbs.engines[which], rows)
    await seed_auth(dbs.engines[which], "r" if which == "src" else "s")


async def post(client, body, which="src"):
    return await client.post(BASE, headers=H(which), json=body)


async def recs(dbs, which="src"):
    async with dbs.engines[which].connect() as conn:
        return (await conn.execute(sa.text("SELECT * FROM account_reconciliations ORDER BY id"))).all()


async def balance(dbs, which="src"):
    async with dbs.session(which) as session:
        return await account_service.get_balance(session, 1)


async def cancel(task):
    if not task.done():
        task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task


def observe_reconciliation_pid(monkeypatch):
    svc = service()
    original = svc.acquire_financial_lock
    future = asyncio.get_running_loop().create_future()
    async def observed(db):
        pid = await db.scalar(sa.text("SELECT pg_backend_pid()"))
        if not future.done():
            future.set_result(pid)
        await original(db)
    monkeypatch.setattr(svc, "acquire_financial_lock", observed)
    return future


async def test_actual_api_adjust_check_reverse_preserve_all_23_old_tables(dbs, client):
    await seeded(dbs)
    before = await old_tables(dbs.engines["src"])
    assert len(before) == 23
    for body in (write_body("check", observed=999_000, key="check"), write_body()):
        response = await post(client, body)
        assert response.status_code in (200, 201), response.text
        assert await old_tables(dbs.engines["src"]) == before
    target = response.json()["id"]
    response = await post(client, write_body("reverse", expected=980_500, key="reverse", reverses_id=target))
    assert response.status_code in (200, 201), response.text
    assert await old_tables(dbs.engines["src"]) == before
    assert await balance(dbs) == 980_000
    assert len(await recs(dbs)) == 3


@pytest.mark.parametrize("same_key", [False, True])
async def test_parallel_adjustments_apply_once_or_return_stale_conflict(dbs, client, same_key):
    await seeded(dbs)
    before = await old_tables(dbs.engines["src"])
    bodies = [write_body(key="first"), write_body(key="first" if same_key else "second", observed=980_500 if same_key else 980_700)]
    responses = await asyncio.gather(*(post(client, body) for body in bodies))
    good = [r for r in responses if r.status_code in (200, 201)]
    if same_key:
        assert len(good) == 2, [(r.status_code, r.text) for r in responses]
        assert good[0].json() == good[1].json()
    else:
        assert len(good) == 1 and sorted(r.status_code for r in responses).count(409) == 1
    assert len(await recs(dbs)) == 1
    assert await balance(dbs) == good[0].json()["observed_balance"]
    assert await old_tables(dbs.engines["src"]) == before


async def test_inflight_real_transaction_forces_reconciliation_to_recheck_balance(dbs, client, monkeypatch):
    await seeded(dbs)
    pid_future = observe_reconciliation_pid(monkeypatch)
    async with dbs.session("src") as holder:
        await transaction_service.create_transaction(holder, TransactionCreate(
            kind="expense", amount=200, account_id=1, occurred_on=date(2026, 12, 31)), commit=False)
        task = asyncio.create_task(post(client, write_body()))
        try:
            pid = await asyncio.wait_for(pid_future, 2)
            await wait_for_advisory_waiter(dbs.engines["src"], pid)
            assert not task.done()
            await holder.commit()
            response = await asyncio.wait_for(task, 4)
            assert response.status_code == 409, response.text
        finally:
            await holder.rollback()
            await cancel(task)
    assert await recs(dbs) == []
    assert await balance(dbs) == 979_800


@pytest.mark.parametrize("field", ["opening_balance", "active"])
async def test_account_edit_serializes_before_reconciliation(dbs, client, monkeypatch, field):
    await seeded(dbs)
    pid_future = observe_reconciliation_pid(monkeypatch)
    committed = asyncio.Event()
    release = asyncio.Event()
    async with dbs.session("src") as editor:
        acc = await editor.get(Account, 1)
        real_commit = editor.commit
        async def gated_commit():
            committed.set()
            await release.wait()
            await real_commit()
        monkeypatch.setattr(editor, "commit", gated_commit)
        editing = asyncio.create_task(account_service.update_account(editor, acc, AccountUpdate(**({"opening_balance": 2_000_000} if field == "opening_balance" else {"active": False}))))
        task = None
        try:
            await asyncio.wait_for(committed.wait(), 2)
            task = asyncio.create_task(post(client, write_body()))
            pid = await asyncio.wait_for(pid_future, 2)
            await wait_for_advisory_waiter(dbs.engines["src"], pid)
            release.set()
            await asyncio.wait_for(editing, 4)
            response = await asyncio.wait_for(task, 4)
            assert response.status_code == (409 if field == "opening_balance" else 422), response.text
        finally:
            release.set()
            await cancel(editing)
            if task is not None:
                await cancel(task)
            await editor.rollback()
    assert await recs(dbs) == []
    assert await balance(dbs) == (1_980_000 if field == "opening_balance" else 980_000)


async def test_parallel_reversals_never_offset_same_adjustment_twice(dbs, client):
    await seeded(dbs)
    first = await post(client, write_body())
    assert first.status_code in (200, 201), first.text
    before = await old_tables(dbs.engines["src"])
    target = first.json()["id"]
    responses = await asyncio.gather(*(post(client, write_body("reverse", expected=980_500, key=f"reverse-{i}", reverses_id=target)) for i in range(2)))
    assert sum(r.status_code in (200, 201) for r in responses) == 1
    assert sum(r.status_code == 409 for r in responses) == 1
    assert len(await recs(dbs)) == 2
    assert await balance(dbs) == 980_000
    assert await old_tables(dbs.engines["src"]) == before


@pytest.mark.parametrize("operation", ["write", "preview"])
async def test_lock_timeout_returns_conflict_and_releases_transaction(dbs, client, operation):
    await seeded(dbs)
    async with dbs.session("src") as holder:
        await acquire_financial_lock(holder)
        request = post(client, write_body()) if operation == "write" else client.post(BASE + "/preview", headers=H("src"), json={"kind": "adjust", "observed_balance": 980_500})
        response = await asyncio.wait_for(request, timeout=8)
        assert response.status_code == 409, response.text
        await holder.rollback()
    assert await recs(dbs) == []
    response = await post(client, write_body())
    assert response.status_code in (200, 201), response.text
    assert len(await recs(dbs)) == 1


async def test_reset_commits_before_waiting_reconciliation_and_keeps_auth(dbs, client, monkeypatch):
    from app.services import ledger_reset_service as rs
    from tests.test_ledger_reset_postgresql import key_preview, key_reset
    await seeded(dbs)
    auth_before = await auth_rows(dbs.engines["src"])
    preview_response = await key_preview(client)
    assert preview_response.status_code == 200, preview_response.text
    locked = asyncio.Event()
    release = asyncio.Event()
    original = rs._checkpoint
    async def checkpoint(name, conn=None):
        if name == "reset_locked":
            locked.set()
            await release.wait()
        await original(name, conn)
    monkeypatch.setattr(rs, "_checkpoint", checkpoint)
    pid_future = observe_reconciliation_pid(monkeypatch)
    reset_task = asyncio.create_task(key_reset(client, preview_response.json()["confirm_token"]))
    task = None
    try:
        await asyncio.wait_for(locked.wait(), 3)
        task = asyncio.create_task(post(client, write_body()))
        pid = await asyncio.wait_for(pid_future, 2)
        await wait_for_advisory_waiter(dbs.engines["src"], pid)
        release.set()
        response = await asyncio.wait_for(reset_task, 5)
        assert response.status_code == 200, response.text
        response = await asyncio.wait_for(task, 5)
        assert response.status_code == 404, response.text
    finally:
        release.set()
        await cancel(reset_task)
        if task is not None:
            await cancel(task)
    assert await recs(dbs) == []
    assert await auth_rows(dbs.engines["src"]) == auth_before


async def test_restore_commits_before_waiting_reconciliation_reads_new_account(dbs, client, monkeypatch):
    from app.services import backup_service as bs
    await seeded(dbs)
    target_auth_before = await auth_rows(dbs.engines["tgt"])
    archive = await download(client)
    pre = await preview(client, archive)
    assert pre.status_code == 200, pre.text
    locked = asyncio.Event()
    release = asyncio.Event()
    original = bs._checkpoint
    async def checkpoint(name):
        if name == "restore_locked":
            locked.set()
            await release.wait()
        await original(name)
    monkeypatch.setattr(bs, "_checkpoint", checkpoint)
    pid_future = observe_reconciliation_pid(monkeypatch)
    restoring = asyncio.create_task(restore(client, archive, pre.json()["confirm_token"]))
    task = None
    try:
        await asyncio.wait_for(locked.wait(), 3)
        task = asyncio.create_task(post(client, write_body(), "tgt"))
        pid = await asyncio.wait_for(pid_future, 2)
        await wait_for_advisory_waiter(dbs.engines["tgt"], pid)
        release.set()
        response = await asyncio.wait_for(restoring, 5)
        assert response.status_code == 200, response.text
        response = await asyncio.wait_for(task, 5)
        assert response.status_code in (200, 201), response.text
    finally:
        release.set()
        await cancel(restoring)
        if task is not None:
            await cancel(task)
    assert await legacy_tables(dbs.engines["src"], "0016") == await legacy_tables(dbs.engines["tgt"], "0016")
    assert await auth_rows(dbs.engines["tgt"]) == target_auth_before
    assert await balance(dbs, "tgt") == 980_500
    assert len(await recs(dbs, "tgt")) == 1

async def test_large_identifiers_rejected_before_any_postgresql_bind(dbs, client, monkeypatch):
    statements = []
    engine = dbs.engines["src"].sync_engine
    def observe(conn, cursor, statement, parameters, context, many):
        statements.append(statement)
    async def unexpected_lock(db):
        pytest.fail("invalid identifier reached PostgreSQL financial service")
    monkeypatch.setattr(service(), "acquire_financial_lock", unexpected_lock)
    sa.event.listen(engine, "before_cursor_execute", observe)
    try:
        for value in (2147483648, 9007199254740991):
            for suffix, body in (("", write_body()), ("/preview", {"kind": "check", "observed_balance": 0})):
                response = await client.post(f"/api/v1/accounts/{value}/reconciliations{suffix}", headers=H("src"), json=body)
                assert response.status_code == 422, response.text
            for suffix, body in (("", write_body("reverse", reverses_id=value)), ("/preview", {"kind": "reverse", "reverses_id": value})):
                response = await client.post(BASE + suffix, headers=H("src"), json=body)
                assert response.status_code == 422, response.text
        assert statements == []
    finally:
        sa.event.remove(engine, "before_cursor_execute", observe)
