"""B reconciliation contracts. Synthetic data only; SQLite is not concurrency evidence."""
import pytest
import sqlalchemy as sa

from app.core.database import Base
from app.services import account_service
from tests.test_reconciliation_baseline import seed_financial_rows

pytestmark = pytest.mark.asyncio
BASE = "/api/v1/accounts"
MAX = 9007199254740991


def write_body(kind="adjust", *, observed=980_500, expected=980_000, key="adjust-1", reason="잔액 대조", reverses_id=None):
    body = dict(kind=kind, expected_balance=expected, reason=reason, request_key=key)
    if kind == "reverse":
        body["reverses_id"] = reverses_id
    else:
        body["observed_balance"] = observed
    return body


async def create(client, body, account_id=1):
    return await client.post(f"{BASE}/{account_id}/reconciliations", json=body)


async def all_old_rows(db):
    result = {}
    for name, table in sorted(Base.metadata.tables.items()):
        if name in {"account_reconciliations", "alembic_version"}:
            continue
        result[name] = (await db.execute(sa.select(table).order_by(table.c.id))).all()
    return result


async def history(client, account_id=1):
    response = await client.get(f"{BASE}/{account_id}/reconciliations")
    assert response.status_code == 200, response.text
    return response.json()


async def test_preview_is_read_only_and_check_does_not_change_balance(client, db_session):
    await seed_financial_rows(db_session)
    before = await all_old_rows(db_session)
    response = await client.post(f"{BASE}/1/reconciliations/preview", json={"kind": "adjust", "observed_balance": 980_500})
    assert response.status_code == 200, response.text
    preview = response.json()
    assert (preview["current_balance"], preview["delta"], preview["balance_after"]) == (980_000, 500, 980_500)
    assert await history(client) == []
    assert await all_old_rows(db_session) == before
    saved = await create(client, write_body("check", observed=999_000, reason="", key="check-gap"))
    assert saved.status_code in (200, 201), saved.text
    assert saved.json()["delta"] == 0
    assert saved.json()["observed_balance"] == 999_000
    assert saved.json()["book_balance_before"] == 980_000
    assert await account_service.get_balance(db_session, 1) == 980_000
    assert await all_old_rows(db_session) == before


async def test_adjustment_and_reversal_preserve_every_old_table(client, db_session):
    await seed_financial_rows(db_session)
    before = await all_old_rows(db_session)
    saved = await create(client, write_body())
    assert saved.status_code in (200, 201), saved.text
    adjustment = saved.json()
    assert adjustment["delta"] == 500 and adjustment["book_balance_before"] == 980_000
    assert await account_service.get_balance(db_session, 1) == 980_500
    assert await all_old_rows(db_session) == before
    preview = await client.post(f"{BASE}/1/reconciliations/preview", json={"kind": "reverse", "reverses_id": adjustment["id"]})
    assert preview.status_code == 200, preview.text
    assert (preview.json()["delta"], preview.json()["balance_after"], preview.json()["difference"]) == (-500, 980_000, None)
    reverse = await create(client, write_body("reverse", expected=980_500, key="reverse-1", reverses_id=adjustment["id"]))
    assert reverse.status_code in (200, 201), reverse.text
    assert reverse.json()["delta"] == -500 and reverse.json()["observed_balance"] is None
    assert await account_service.get_balance(db_session, 1) == 980_000
    assert await all_old_rows(db_session) == before
    rows = await history(client)
    assert next(row for row in rows if row["id"] == adjustment["id"]) == adjustment
    assert len(rows) == 2


async def test_reversal_offsets_only_adjustment_after_later_expense(client, db_session):
    await seed_financial_rows(db_session)
    adjustment = await create(client, write_body())
    assert adjustment.status_code in (200, 201), adjustment.text
    expense = await client.post("/api/v1/transactions", json={
        "kind": "expense", "amount": 200, "account_id": 1, "occurred_on": "2026-12-31", "merchant": "합성 시험",
    })
    assert expense.status_code == 201, expense.text
    before_reverse = await all_old_rows(db_session)
    reverse = await create(client, write_body("reverse", expected=980_300, key="reverse-later", reverses_id=adjustment.json()["id"]))
    assert reverse.status_code in (200, 201), reverse.text
    assert reverse.json()["book_balance_before"] == 980_300
    assert await account_service.get_balance(db_session, 1) == 979_800
    assert await all_old_rows(db_session) == before_reverse


async def test_same_key_replays_original_after_balance_and_account_state_change(client, db_session):
    await seed_financial_rows(db_session)
    body = write_body()
    first = await create(client, body)
    assert first.status_code in (200, 201), first.text
    await client.post("/api/v1/transactions", json={"kind": "income", "amount": 100, "account_id": 1, "occurred_on": "2026-12-31"})
    await client.patch(f"{BASE}/1", json={"active": False})
    before = await all_old_rows(db_session)
    replay = await create(client, body)
    assert replay.status_code in (200, 201), replay.text
    assert replay.json() == first.json()
    assert len(await history(client)) == 1
    assert await all_old_rows(db_session) == before


@pytest.mark.parametrize("change", [{"expected_balance": 980_500}, {"observed_balance": 980_600}, {"reason": "다른 사유"}, {"kind": "check"}])
async def test_same_key_different_body_conflicts_without_second_effect(client, db_session, change):
    await seed_financial_rows(db_session)
    body = write_body()
    assert (await create(client, body)).status_code in (200, 201)
    before = await all_old_rows(db_session)
    response = await create(client, {**body, **change})
    assert response.status_code == 409, response.text
    assert len(await history(client)) == 1
    assert await account_service.get_balance(db_session, 1) == 980_500
    assert await all_old_rows(db_session) == before


async def test_stale_expected_balance_returns_conflict_without_history(client, db_session):
    await seed_financial_rows(db_session)
    response = await create(client, write_body(expected=979_999))
    assert response.status_code == 409, response.text
    assert await history(client) == []
    assert await account_service.get_balance(db_session, 1) == 980_000


@pytest.mark.parametrize("field", ["observed_balance", "expected_balance"])
@pytest.mark.parametrize("bad", [True, False, 1.5, "980000", MAX + 1, -MAX - 1, None])
async def test_money_inputs_are_strict_safe_integers(client, db_session, field, bad):
    await seed_financial_rows(db_session)
    response = await create(client, {**write_body(), field: bad})
    assert response.status_code == 422, response.text
    assert await history(client) == []


@pytest.mark.parametrize("bad", [True, 1.5, "980000", MAX + 1, -MAX - 1, None])
async def test_preview_rejects_invalid_money_without_writes(client, db_session, bad):
    await seed_financial_rows(db_session)
    response = await client.post(f"{BASE}/1/reconciliations/preview", json={"kind": "check", "observed_balance": bad})
    assert response.status_code == 422, response.text
    assert await history(client) == []


@pytest.mark.parametrize("change", [
    {"delta": 1}, {"created_at": "2026-12-31T00:00:00Z"}, {"reason": "   "}, {"reason": "x" * 501},
    {"request_key": ""}, {"request_key": "  "}, {"request_key": "x" * 101}, {"reverses_id": 1},
])
async def test_write_rejects_invalid_shape_reason_key_and_derived_fields(client, db_session, change):
    await seed_financial_rows(db_session)
    response = await create(client, {**write_body(), **change})
    assert response.status_code == 422, response.text
    assert await history(client) == []


async def test_zero_adjustment_is_rejected_and_negative_observed_balance_is_supported(client, db_session):
    await seed_financial_rows(db_session)
    zero = await create(client, write_body(observed=980_000))
    assert zero.status_code == 422, zero.text
    saved = await create(client, write_body(observed=-100))
    assert saved.status_code in (200, 201), saved.text
    assert saved.json()["delta"] == -980_100
    assert await account_service.get_balance(db_session, 1) == -100


async def test_computed_delta_overflow_is_rejected(client, db_session):
    response = await client.post(BASE, json={"name": "경계 계좌", "kind": "checking", "opening_balance": -MAX, "opening_date": "2026-12-31"})
    assert response.status_code == 201, response.text
    aid = response.json()["id"]
    response = await create(client, write_body(observed=MAX, expected=-MAX), aid)
    assert response.status_code == 422, response.text
    assert await history(client, aid) == []


@pytest.mark.parametrize("state", ["card", "archived"])
async def test_card_and_archived_accounts_reject_new_writes(client, db_session, state):
    await seed_financial_rows(db_session)
    aid = 3 if state == "card" else 1
    if state == "archived":
        assert (await client.patch(f"{BASE}/1", json={"active": False})).status_code == 200
    before = await all_old_rows(db_session)
    for path, body in (("/preview", {"kind": "check", "observed_balance": 0}), ("", write_body("check", observed=0))):
        response = await client.post(f"{BASE}/{aid}/reconciliations{path}", json=body)
        assert response.status_code == 422, response.text
    assert await history(client, aid) == []
    assert await all_old_rows(db_session) == before


async def test_duplicate_and_invalid_reversal_targets_do_not_write(client, db_session):
    await seed_financial_rows(db_session)
    adjustment = await create(client, write_body())
    assert adjustment.status_code in (200, 201), adjustment.text
    target_id = adjustment.json()["id"]
    response = await create(client, write_body("reverse", expected=980_500, key="reverse", reverses_id=target_id))
    assert response.status_code in (200, 201), response.text
    rows = await history(client)
    again = await create(client, write_body("reverse", expected=980_000, key="reverse-again", reverses_id=target_id))
    assert again.status_code == 409, again.text
    for target, status in ((response.json()["id"], 422), (999999, 404)):
        bad = await create(client, write_body("reverse", expected=980_000, key=f"bad-{target}", reverses_id=target))
        assert bad.status_code == status, bad.text
    other = await client.post(BASE, json={"name": "Other synthetic account", "kind": "checking", "opening_balance": 0, "opening_date": "2026-12-31"})
    assert other.status_code == 201, other.text
    other_id = other.json()["id"]
    cross = await create(client, write_body("reverse", expected=0, key="cross-account", reverses_id=target_id), other_id)
    assert cross.status_code == 404, cross.text
    assert await history(client) == rows
    assert await history(client, other_id) == []


async def test_request_key_lookup_and_missing_account(client, db_session):
    await seed_financial_rows(db_session)
    saved = await create(client, write_body())
    assert saved.status_code in (200, 201), saved.text
    lookup = await client.get(f"{BASE}/1/reconciliations", params={"request_key": "adjust-1"})
    assert lookup.json() == [saved.json()]
    for path, body in (("", write_body()), ("/preview", {"kind": "check", "observed_balance": 0})):
        response = await client.post(f"{BASE}/999999/reconciliations{path}", json=body)
        assert response.status_code == 404, response.text

async def test_write_takes_financial_lock_before_any_account_or_history_read(client, db_session, monkeypatch):
    import importlib
    svc = importlib.import_module("app.services.reconciliation_service")
    locked = False
    reads = []
    async def lock(db):
        nonlocal locked
        assert db is db_session
        locked = True
    monkeypatch.setattr(svc, "acquire_financial_lock", lock)
    engine = db_session.get_bind()
    def observe(conn, cursor, statement, parameters, context, many):
        if statement.lstrip().upper().startswith("SELECT") and any(name in statement.lower() for name in ("accounts", "account_reconciliations", "ledger_entries")):
            assert locked, statement
            reads.append(statement)
    sa.event.listen(engine, "before_cursor_execute", observe)
    try:
        response = await create(client, write_body(), 999999)
        assert response.status_code == 404, response.text
        assert locked and reads
    finally:
        sa.event.remove(engine, "before_cursor_execute", observe)


@pytest.mark.parametrize("change", [{"reverses_id": None}, {"reverses_id": 0}, {"reverses_id": True}, {"reverses_id": "1"}, {"observed_balance": 0}, {"reason": "  "}])
async def test_reverse_shape_is_strict_before_target_lookup(client, db_session, change):
    await seed_financial_rows(db_session)
    body = write_body("reverse", expected=980_000, key="bad-reverse", reverses_id=999999)
    response = await create(client, {**body, **change})
    assert response.status_code == 422, response.text
    assert await history(client) == []


async def test_failed_commit_rolls_back_only_pending_reconciliation(db_session, monkeypatch):
    import importlib
    from app.schemas.reconciliation import ReconciliationCreate
    svc = importlib.import_module("app.services.reconciliation_service")
    await seed_financial_rows(db_session)
    before = await all_old_rows(db_session)
    async def fail_commit():
        raise RuntimeError("synthetic failure before commit")
    monkeypatch.setattr(db_session, "commit", fail_commit)
    with pytest.raises(RuntimeError):
        await svc.create_reconciliation(db_session, 1, ReconciliationCreate(**write_body()))
    table = Base.metadata.tables["account_reconciliations"]
    assert await db_session.scalar(sa.select(sa.func.count()).select_from(table)) == 0
    assert await all_old_rows(db_session) == before


async def test_lost_commit_acknowledgement_is_not_a_retryable_conflict(db_session, monkeypatch):
    import importlib
    from app.schemas.reconciliation import ReconciliationCreate
    svc = importlib.import_module("app.services.reconciliation_service")
    await seed_financial_rows(db_session)
    before = await all_old_rows(db_session)
    real_commit = db_session.commit
    class LostCommitAcknowledgement(Exception):
        sqlstate = "55P03"
    async def commit_then_lose_response():
        await real_commit()
        raise sa.exc.DBAPIError("COMMIT", None, LostCommitAcknowledgement("synthetic lost acknowledgement"))
    data = ReconciliationCreate(**write_body())
    with monkeypatch.context() as patch:
        patch.setattr(db_session, "commit", commit_then_lose_response)
        with pytest.raises(sa.exc.DBAPIError):
            await svc.create_reconciliation(db_session, 1, data)
    table = Base.metadata.tables["account_reconciliations"]
    saved_id = await db_session.scalar(sa.select(table.c.id))
    assert saved_id is not None
    assert await db_session.scalar(sa.select(sa.func.count()).select_from(table)) == 1
    replay = await svc.create_reconciliation(db_session, 1, data)
    assert replay.id == saved_id and replay.delta == 500
    assert await db_session.scalar(sa.select(sa.func.count()).select_from(table)) == 1
    assert await account_service.get_balance(db_session, 1) == 980_500
    assert await all_old_rows(db_session) == before


async def test_large_account_and_reversal_ids_are_rejected_before_service(client, monkeypatch):
    import importlib
    svc = importlib.import_module("app.services.reconciliation_service")
    async def unexpected_lock(db):
        pytest.fail("invalid identifiers reached the financial service")
    monkeypatch.setattr(svc, "acquire_financial_lock", unexpected_lock)
    for value in (2147483648, MAX):
        for suffix, body in (("", write_body()), ("/preview", {"kind": "check", "observed_balance": 0})):
            response = await client.post(f"{BASE}/{value}/reconciliations{suffix}", json=body)
            assert response.status_code == 422, response.text
        for suffix, body in (("", write_body("reverse", reverses_id=value)), ("/preview", {"kind": "reverse", "reverses_id": value})):
            response = await client.post(f"{BASE}/1/reconciliations{suffix}", json=body)
            assert response.status_code == 422, response.text
