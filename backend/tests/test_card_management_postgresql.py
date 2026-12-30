"""카드 관리(편집·삭제·비활성·명세서 계좌 기준)의 PostgreSQL 합격 시험. 격리 PG(finance_backup_test)의 전용 스키마에서
실제 alembic 체인으로 구성한 DB와 합성 자료만 쓴다. BACKUP_TEST_DATABASE_URL 이 없으면 건너뛰며 SQLite 로 대체하지 않는다."""
import asyncio
import json
from datetime import date

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from app.models.card import Card
from app.schemas.card import CardStatementCreate, CardUpdate
from app.services import backup_format as bf
from app.services import card_service
from app.services.card_service import CardError
from tests.test_backup_postgresql import (  # noqa: F401  (dbs/client 는 pytest fixture 로 재사용)
    BASE, H, PG_URL, _alembic_upgrade, _open_dbs, _with_client, client, dbs, legacy_tables, raw_tables, seed, seed_rows, NOW,
)
from tests.test_owner_auth_postgresql import _alembic_downgrade

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(not PG_URL, reason="BACKUP_TEST_DATABASE_URL 미설정: 격리 PostgreSQL 시험은 건너뜀"),
]


async def post(c, path, body, which="src"):
    return await c.post(f"{BASE}{path}", json=body, headers=H(which))


async def get(c, path, which="src", **params):
    return await c.get(f"{BASE}{path}", params=params, headers=H(which))


async def mk_account(c, name, kind, opening=0):
    r = await post(c, "/accounts", {"name": name, "kind": kind, "opening_balance": opening, "opening_date": "2026-12-01"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def setup_card(c):
    cash = await mk_account(c, "국민", "checking", 500_000)
    liab = await mk_account(c, "카드채무", "card")
    card = (await post(c, "/cards", {"name": "삼성", "liability_account_id": liab, "settlement_account_id": cash, "payment_day": 13})).json()["id"]
    tx = (await post(c, "/transactions", {"kind": "expense", "amount": 45_000, "occurred_on": "2026-12-12", "account_id": liab, "merchant": "식당"})).json()["id"]
    return {"cash": cash, "liab": liab, "card": card, "tx": tx}


async def confirm(c, s, tx=None, amount=45_000, start="2026-11-14", end="2026-12-13", due="2027-01-13"):
    r = await post(c, "/card-statements", {"card_id": s["card"], "cycle_start": start, "cycle_end": end, "due_date": due,
                                           "billed_amount": amount, "transaction_ids": [tx or s["tx"]]})
    assert r.status_code == 201, r.text
    return r.json()


# ── 실제 alembic 0014 → 0015 ────────────────────────────────────────────────────────────────

async def test_real_upgrade_0014_to_0015_copies_card_reference_flags_legacy_and_keeps_rows():
    async with _open_dbs("0014", "0014") as d:
        e = d.engines["src"]
        rows = seed_rows(bulk=30)
        rows["accounts"].append((4, "다른출금", "checking", 0, date(2026, 12, 1), True, False, None, NOW))
        await seed(e, rows, legacy_statements=True)
        before = await legacy_tables(e)
        async with e.begin() as c:
            await c.run_sync(lambda sc: _alembic_upgrade(sc, "0015"))
        async with e.connect() as c:
            assert (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all() == ["0015"]
        assert await legacy_tables(e) == before                                   # 기존 열·행·ID 그대로, 원장 재분류 없음
        got = (await legacy_tables(e, source_revision="0015"))["card_statements"]
        card = rows["cards"][0]
        assert [r[-3:] for r in got] == [(card[2], card[3], True)]                # 현재 Card 참조값 복사 + 이관 표시
        # NOT NULL / FK 가 실제로 걸려 있다
        with pytest.raises(IntegrityError):
            async with e.begin() as c:
                await c.execute(sa.text("UPDATE card_statements SET liability_account_id = NULL"))
        with pytest.raises(IntegrityError):
            async with e.begin() as c:
                await c.execute(sa.text("UPDATE card_statements SET settlement_account_id = 99999"))
        # 명세서가 있으면 downgrade 는 거절되고 그대로 남는다(손실 복원 금지)
        with pytest.raises(RuntimeError):
            async with e.begin() as c:
                await c.run_sync(lambda sc: _alembic_downgrade(sc, "0014"))
        async with e.connect() as c:
            assert (await c.execute(sa.text("SELECT version_num FROM alembic_version"))).scalars().all() == ["0015"]
        assert (await legacy_tables(e, source_revision="0015"))["card_statements"] == got


async def test_upgrade_0014_to_0015_on_empty_ledger_and_lossless_downgrade():
    async with _open_dbs("0014", "0014") as d:
        e = d.engines["src"]
        async with e.begin() as c:
            await c.run_sync(lambda sc: _alembic_upgrade(sc, "0015"))
        async with e.begin() as c:
            await c.run_sync(lambda sc: _alembic_downgrade(sc, "0014"))          # 명세서가 없으면 손실 없이 가능
        async with e.connect() as c:
            cols = set((await c.execute(sa.text(
                "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'card_statements'"))).scalars())
        assert cols == set(bf.LEGACY_STATEMENT_SPEC.names)


# ── API 왕복: 편집·삭제·비활성 ─────────────────────────────────────────────────────────────

async def test_account_change_keeps_old_statement_and_new_statement_uses_new_account_on_pg(dbs, client):
    s = await setup_card(client)
    st = await confirm(client, s)
    liab2 = await mk_account(client, "새채무", "card")
    cash2 = await mk_account(client, "신한", "checking", 100_000)
    ledger_before = await raw_tables(dbs.engines["src"])
    r = await client.patch(f"{BASE}/cards/{s['card']}", json={"liability_account_id": liab2, "settlement_account_id": cash2}, headers=H("src"))
    assert r.status_code == 200, r.text
    after = await raw_tables(dbs.engines["src"])
    for t in bf.TABLE_ORDER:
        if t != "cards":
            assert after[t] == ledger_before[t], t                                # 원장·명세서·납부 연결은 그대로
    old = (await get(client, "/card-statements")).json()[0]
    assert (old["liability_account_id"], old["settlement_account_id"], old["due_date"], old["billed_amount"]) == (s["liab"], s["cash"], "2027-01-13", 45_000)
    # 실제 저장 열도 확인
    assert [r[-3:] for r in after["card_statements"]] == [(s["liab"], s["cash"], False)]
    tx2 = (await post(client, "/transactions", {"kind": "expense", "amount": 9_000, "occurred_on": "2027-01-20", "account_id": liab2})).json()["id"]
    new = await confirm(client, s, tx=tx2, amount=9_000, start="2027-01-14", end="2027-02-13", due="2027-02-13")
    assert (new["liability_account_id"], new["settlement_account_id"]) == (liab2, cash2)
    # 기존 명세서 납부는 저장된 기준 계좌로 기록된다
    pay = await post(client, f"/card-statements/{st['id']}/payments", {
        "mode": "create", "amount": 45_000, "paid_on": "2027-01-13", "from_account_id": s["cash"],
        "expected_remaining": 45_000, "expected_payment_version": st["payment_link_version"]})
    assert pay.status_code == 200 and pay.json()["status"] == "paid", pay.text
    led = await raw_tables(dbs.engines["src"])
    pay_tx = max(led["transactions"], key=lambda r: r[0])
    assert sorted((r[2], r[3]) for r in led["ledger_entries"] if r[1] == pay_tx[0]) == sorted([(s["cash"], -45_000), (s["liab"], 45_000)])


async def test_failed_edit_rolls_back_and_inactive_history_stays_on_pg(dbs, client):
    s = await setup_card(client)
    st = await confirm(client, s)
    cash2 = await mk_account(client, "신한", "checking")
    other_liab = await mk_account(client, "다른채무", "card")
    other = (await post(client, "/cards", {"name": "다른", "liability_account_id": other_liab, "settlement_account_id": cash2, "payment_day": 1})).json()["id"]
    before = await raw_tables(dbs.engines["src"])
    # 활성 카드의 채무 계좌로 옮기려는 편집: 충돌로 거절, 이름 변경도 함께 롤백
    r = await client.patch(f"{BASE}/cards/{s['card']}", json={"name": "바뀜", "liability_account_id": other_liab}, headers=H("src"))
    assert r.status_code == 409, r.text
    assert await raw_tables(dbs.engines["src"]) == before
    # 직접 이력이 있는 카드 삭제 차단, 없는 카드 삭제는 계좌·원장 보존
    assert (await client.delete(f"{BASE}/cards/{s['card']}", headers=H("src"))).status_code == 409
    assert (await client.delete(f"{BASE}/cards/{other}", headers=H("src"))).status_code == 204
    after = await raw_tables(dbs.engines["src"])
    assert [r[0] for r in after["cards"]] == [s["card"]]
    for t in bf.TABLE_ORDER:
        if t != "cards":
            assert after[t] == before[t], t
    # 비활성: 과거 조회·기존 납부 허용, 새 명세서 차단
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"active": False}, headers=H("src"))).status_code == 200
    assert [x["id"] for x in (await get(client, "/card-statements", card_id=s["card"])).json()] == [st["id"]]
    pc = (await get(client, f"/card-statements/{st['id']}/payment-candidates")).status_code
    assert pc == 200
    assert (await get(client, f"/cards/{s['card']}/statement-candidates")).status_code == 409
    paid = await post(client, f"/card-statements/{st['id']}/payments", {
        "mode": "create", "amount": 10_000, "paid_on": "2027-01-13", "from_account_id": s["cash"],
        "expected_remaining": 45_000, "expected_payment_version": st["payment_link_version"]})
    assert paid.status_code == 200, paid.text


async def test_card_row_lock_serializes_delete_against_statement_confirmation(dbs):
    """삭제와 명세서 확정이 같은 카드 행 잠금으로 직렬화된다: 먼저 잠근 쪽이 끝난 뒤 다른 쪽이 현재 상태를 본다."""
    async with dbs.session("src") as db:
        from app.models.account import Account, AccountKind
        db.add_all([Account(name="국민", kind=AccountKind.checking, opening_balance=0, opening_date=date(2026, 12, 1), active=True, created_at=NOW),
                    Account(name="채무", kind=AccountKind.card, opening_balance=0, opening_date=date(2026, 12, 1), active=True, created_at=NOW)])
        await db.commit()
        ids = {a.name: a.id for a in (await db.execute(sa.select(Account))).scalars()}
        db.add(Card(name="임시", liability_account_id=ids["채무"], settlement_account_id=ids["국민"], payment_day=3, active=True, created_at=NOW))
        await db.commit()
        card_id = (await db.execute(sa.select(Card.id))).scalar_one()
    body = CardStatementCreate(card_id=card_id, cycle_start=date(2026, 11, 1), cycle_end=date(2026, 11, 30),
                               due_date=date(2026, 12, 13), billed_amount=1_000, transaction_ids=[1])
    async with dbs.session("src") as a_sess, dbs.session("src") as b_sess:
        await card_service._locked_card(a_sess, card_id)                          # 삭제 쪽이 행을 먼저 잠근다
        task = asyncio.create_task(card_service.create_statement(b_sess, body))
        await asyncio.sleep(0.5)
        assert not task.done()                                                    # 확정은 잠금이 풀릴 때까지 기다린다
        await card_service.delete_card(a_sess, card_id)                           # 같은 세션이 잠금을 쥔 채 삭제·커밋
        with pytest.raises(CardError) as ei:
            await asyncio.wait_for(task, 10)
        assert ei.value.status_code == 404                                        # 지워진 카드로는 명세서를 만들 수 없다
    async with dbs.engines["src"].connect() as c:
        assert (await c.execute(sa.text("SELECT count(*) FROM cards"))).scalar_one() == 0
        assert (await c.execute(sa.text("SELECT count(*) FROM card_statements"))).scalar_one() == 0
        assert (await c.execute(sa.text("SELECT count(*) FROM accounts"))).scalar_one() == 2


async def test_backup_roundtrip_keeps_stored_basis_after_card_edit(dbs, client):
    s = await setup_card(client)
    await confirm(client, s)
    liab2 = await mk_account(client, "새채무", "card")
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"liability_account_id": liab2}, headers=H("src"))).status_code == 200
    z = (await client.get(f"{BASE}/backups/download", headers=H("src"))).content
    pv = await client.post(f"{BASE}/backups/preview", content=z, headers=H("tgt"))
    assert pv.status_code == 200, pv.text
    rs = await client.post(f"{BASE}/backups/restore", content=z, headers=H("tgt", **{"X-Backup-Confirm": "RESTORE", "X-Backup-Confirm-Token": pv.json()["confirm_token"]}))
    assert rs.status_code == 200, rs.text
    assert await raw_tables(dbs.engines["src"]) == await raw_tables(dbs.engines["tgt"])
    got = (await raw_tables(dbs.engines["tgt"]))["card_statements"]
    assert [r[-3:] for r in got] == [(s["liab"], s["cash"], False)]               # 카드 현재값(liab2)이 아니라 저장 기준 왕복
