"""Version A read compatibility; all reconciliation writes are synthetic fixtures."""
import pytest
import sqlalchemy as sa
from app.core.database import Base
from app.models.account_reconciliation import AccountReconciliation
from app.services import account_service, backup_format as bf, export_service
from tests.test_backup_format import NOW, sample_rows

BASE = "/api/v1/accounts"
pytestmark = pytest.mark.asyncio


async def seed_financial_rows(db):
    rows = sample_rows()
    rows["account_reconciliations"] = []
    for name in bf.TABLE_ORDER:
        if rows[name]:
            await db.execute(sa.insert(Base.metadata.tables[name]),
                             [dict(zip(bf.TABLES[name].names, row)) for row in rows[name]])
    await db.commit()


async def old_rows(db):
    result = {}
    for name in bf.TABLE_ORDER:
        if name != "account_reconciliations":
            table = Base.metadata.tables[name]
            result[name] = (await db.execute(sa.select(table).order_by(table.c.id))).all()
    return result


async def history(db, kind="adjust", *, delta=500, before=980_000, observed=980_500,
                  reverses_id=None, key="adjust-1", account_id=1):
    row = AccountReconciliation(account_id=account_id, kind=kind, observed_balance=observed,
                                book_balance_before=before, delta=delta, reason="synthetic fixture",
                                request_key=key, reverses_id=reverses_id, created_at=NOW)
    db.add(row)
    await db.commit()
    return row


async def test_empty_history_preserves_old_rows_and_balance(client, db_session):
    await seed_financial_rows(db_session)
    before = await old_rows(db_session)
    result = await client.get(BASE)
    assert result.status_code == 200
    account = next(a for a in result.json() if a["id"] == 1)
    assert account["balance"] == 980_000
    assert account["reconciliation_adjustment_total"] == 0
    assert account["has_reconciliation_adjustments"] is False
    assert (await client.get(f"{BASE}/1/reconciliations")).json() == []
    assert await old_rows(db_session) == before


async def test_balance_one_sql_no_join_multiplication_and_no_old_row_changes(client, db_session):
    await seed_financial_rows(db_session)
    before = await old_rows(db_session)
    await history(db_session)
    await history(db_session, delta=-200, before=980_500, observed=980_300, key="adjust-2")
    await history(db_session, "check", delta=0, before=980_300, observed=999_999, key="check")
    statements = []
    engine = db_session.get_bind()

    def capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    sa.event.listen(engine, "before_cursor_execute", capture)
    try:
        assert await account_service.get_balance(db_session, 1) == 980_300
    finally:
        sa.event.remove(engine, "before_cursor_execute", capture)
    assert len(statements) == 1, statements
    account = next(a for a in (await client.get(BASE)).json() if a["id"] == 1)
    assert account["reconciliation_adjustment_total"] == 300
    assert account["has_reconciliation_adjustments"] is True
    assert await old_rows(db_session) == before


async def test_reversal_offsets_only_adjustment_and_preserves_snapshot(client, db_session):
    await seed_financial_rows(db_session)
    adjustment = await history(db_session)
    table = Base.metadata.tables["ledger_entries"]
    await db_session.execute(sa.update(table).where(table.c.id == 2).values(signed_amount=-30_200))
    await db_session.commit()
    before = await old_rows(db_session)
    assert await account_service.get_balance(db_session, 1) == 980_300
    await history(db_session, "reverse", delta=-500, before=980_300, observed=None,
                  reverses_id=adjustment.id, key="reverse")
    assert await account_service.get_balance(db_session, 1) == 979_800
    account = next(a for a in (await client.get(BASE)).json() if a["id"] == 1)
    assert account["reconciliation_adjustment_total"] == 0
    assert account["has_reconciliation_adjustments"] is True
    rows = (await client.get(f"{BASE}/1/reconciliations")).json()
    original = next(r for r in rows if r["id"] == adjustment.id)
    assert (original["book_balance_before"], original["observed_balance"], original["delta"]) == (980_000, 980_500, 500)
    assert await old_rows(db_session) == before


async def test_history_pagination_filter_validation_and_no_mutation_routes(client, db_session):
    await seed_financial_rows(db_session)
    ids = [(await history(db_session, "check", delta=0, key=f"check-{i}")).id for i in range(52)]
    default = await client.get(f"{BASE}/1/reconciliations")
    assert default.status_code == 200
    assert [r["id"] for r in default.json()] == list(reversed(ids))[:50]
    page = await client.get(f"{BASE}/1/reconciliations", params={"limit": 2, "before_id": ids[-1]})
    assert [r["id"] for r in page.json()] == [ids[-2], ids[-3]]
    exact = await client.get(f"{BASE}/1/reconciliations", params={"request_key": "check-4"})
    assert [r["id"] for r in exact.json()] == [ids[4]]
    assert (await client.get(f"{BASE}/3/reconciliations", params={"request_key": "check-4"})).json() == []
    for params in ({"limit": 0}, {"limit": 201}, {"before_id": 0}, {"before_id": -1}):
        assert (await client.get(f"{BASE}/1/reconciliations", params=params)).status_code == 422
    assert (await client.get(f"{BASE}/99999/reconciliations")).status_code == 404
    for path in ("", "/preview"):
        assert (await client.post(f"{BASE}/1/reconciliations{path}", json={})).status_code == 422
    assert (await client.post(f"{BASE}/1/reconciliations/reverse", json={})).status_code in (404, 405)
    for method in (client.patch, client.delete):
        assert (await method(f"{BASE}/1/reconciliations/{ids[0]}")).status_code in (404, 405)
    await client.patch(f"{BASE}/1", json={"active": False})
    assert len((await client.get(f"{BASE}/1/reconciliations")).json()) == 50


@pytest.mark.parametrize("reversed_adjustment", [False, True])
async def test_adjustments_block_changes_even_at_zero_net(client, db_session, reversed_adjustment):
    await seed_financial_rows(db_session)
    adjustment = await history(db_session)
    if reversed_adjustment:
        await history(db_session, "reverse", delta=-500, before=980_500, observed=None,
                      reverses_id=adjustment.id, key="reverse")
    before = await old_rows(db_session)
    for change in ({"opening_balance": 1_000_001, "name": "must not change"}, {"kind": "savings"}):
        response = await client.patch(f"{BASE}/1", json=change)
        assert response.status_code == 409, response.text
        assert await old_rows(db_session) == before
    response = await client.patch(f"{BASE}/1", json={"opening_balance": 1_000_000, "kind": "checking",
                                  "name": "renamed", "note": "allowed", "include_in_spendable": False})
    assert response.status_code == 200, response.text
    assert response.json()["name"] == "renamed"
    assert response.json()["note"] == "allowed"
    assert response.json()["include_in_spendable"] is False


async def test_check_only_blocks_kind_but_allows_opening_balance(client, db_session):
    await seed_financial_rows(db_session)
    await history(db_session, "check", delta=0)
    response = await client.patch(f"{BASE}/1", json={"opening_balance": 2_000_000})
    assert response.status_code == 200, response.text
    assert response.json()["has_reconciliation_adjustments"] is False
    assert (await client.patch(f"{BASE}/1", json={"kind": "savings"})).status_code == 409


async def test_json_export_includes_history_and_preserves_other_data(db_session):
    await seed_financial_rows(db_session)
    before = await export_service.export_all(db_session)
    adjustment = await history(db_session)
    after = await export_service.export_all(db_session)
    assert before["account_reconciliations"] == []
    assert len(after["account_reconciliations"]) == 1
    row = after["account_reconciliations"][0]
    assert row["id"] == adjustment.id and row["request_key"] == "adjust-1" and row["delta"] == 500
    assert {c.name for c in AccountReconciliation.__table__.columns} <= row.keys()
    assert next(a for a in after["accounts"] if a["id"] == 1)["balance"] == 980_500
    for key in before.keys() - {"accounts", "account_reconciliations", "exported_at"}:
        assert after[key] == before[key], key
