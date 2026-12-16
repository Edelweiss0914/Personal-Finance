"""
T12: 예정 구독료와 실제 승인 연결 → 같은 의무 중복 예약/차감 없음
     - Create subscription (expected/pending)
     - Record actual transaction
     - Link transaction to subscription
     - Verify subscription.linked_transaction_id set, only one transaction exists

Also covers card statement lifecycle:
     - Card approved → statement item added
     - Card payment recorded → statement status = paid, remaining = 0
     - Expense count unchanged after payment (not a new expense)
"""
import pytest
from httpx import AsyncClient

pytestmark = pytest.mark.asyncio

BASE = "/api/v1"


async def _acc(client, name="KB", opening=1_000_000):
    r = await client.post(f"{BASE}/accounts", json={
        "name": name, "kind": "checking",
        "opening_balance": opening, "opening_date": "2026-12-01"
    })
    assert r.status_code == 201
    return r.json()["id"]


async def _card_acc(client, name="삼성카드 채무"):
    r = await client.post(f"{BASE}/accounts", json={
        "name": name, "kind": "card",
        "opening_balance": 0, "opening_date": "2026-12-01"
    })
    assert r.status_code == 201
    return r.json()["id"]


# ── T12: subscription dedup ───────────────────────────────────────────────────

async def test_T12_subscription_link_no_double_reservation(client: AsyncClient):
    acc_id = await _acc(client, "토스", 100_000)

    # Create subscription (pending reservation)
    r = await client.post(f"{BASE}/subscriptions", json={
        "name": "YouTube Premium",
        "expected_amount": 14_900,
        "recurrence": "monthly",
        "next_due": "2026-12-13",
        "payment_day": 13,
        "account_id": acc_id,
    })
    assert r.status_code == 201
    sub_id = r.json()["id"]
    assert r.json()["linked_transaction_id"] is None, "not yet linked"

    # Actual charge comes in
    tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense",
        "amount": 14_900,
        "occurred_on": "2026-12-13",
        "account_id": acc_id,
        "merchant": "YouTube Premium",
    })
    assert tx_r.status_code == 201
    tx_id = tx_r.json()["id"]

    # Link transaction to subscription
    link_r = await client.post(f"{BASE}/subscriptions/{sub_id}/link", params={"transaction_id": tx_id})
    assert link_r.status_code == 200
    assert link_r.json()["linked_transaction_id"] == tx_id

    # Only one transaction exists
    txs_r = await client.get(f"{BASE}/transactions")
    expense_txs = [t for t in txs_r.json() if t["kind"] == "expense"]
    assert len(expense_txs) == 1, "no double-booking"

    # Link again (idempotent — same tx_id)
    link2_r = await client.post(f"{BASE}/subscriptions/{sub_id}/link", params={"transaction_id": tx_id})
    assert link2_r.status_code == 200
    assert link2_r.json()["linked_transaction_id"] == tx_id
    # Still only one transaction
    txs_r2 = await client.get(f"{BASE}/transactions")
    assert len([t for t in txs_r2.json() if t["kind"] == "expense"]) == 1


# ── Card statement lifecycle ──────────────────────────────────────────────────

async def test_card_statement_lifecycle(client: AsyncClient):
    cash_id = await _acc(client, "KB국민", 500_000)
    card_id = await _card_acc(client, "삼성카드 채무")

    # Create card
    card_r = await client.post(f"{BASE}/cards", json={
        "name": "삼성카드",
        "liability_account_id": card_id,
        "settlement_account_id": cash_id,
        "payment_day": 13,
    })
    assert card_r.status_code == 201
    card_obj_id = card_r.json()["id"]

    # Card expense (승인)
    tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 45_000,
        "occurred_on": "2026-12-12", "account_id": card_id,
        "merchant": "식당"
    })
    tx_id = tx_r.json()["id"]

    # Create statement together with the selected approval (reconciled and confirmed in one save)
    stmt_r = await client.post(f"{BASE}/card-statements", json={
        "card_id": card_obj_id,
        "cycle_start": "2026-11-14",
        "cycle_end": "2026-12-13",
        "due_date": "2027-01-13",
        "billed_amount": 45_000,
        "transaction_ids": [tx_id],
    })
    assert stmt_r.status_code == 201, stmt_r.text
    stmt_id = stmt_r.json()["id"]
    assert stmt_r.json()["billed_amount"] == 45_000
    assert stmt_r.json()["status"] == "billed"

    # Ad-hoc /items can no longer overwrite the confirmed amount
    item_r = await client.post(
        f"{BASE}/card-statements/{stmt_id}/items",
        params={"transaction_id": tx_id, "amount": 45_000}
    )
    assert item_r.status_code == 409

    # Card payment transaction (settlement)
    pay_tx_r = await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 45_000,
        "occurred_on": "2027-01-13",
        "from_account_id": cash_id,
        "card_account_id": card_id,
    })
    assert pay_tx_r.status_code == 201
    pay_tx_id = pay_tx_r.json()["id"]

    # Record payment on statement
    paid_r = await client.post(
        f"{BASE}/card-statements/{stmt_id}/payments",
        json={"amount": 45_000, "payment_transaction_id": pay_tx_id}
    )
    assert paid_r.status_code == 200
    assert paid_r.json()["status"] == "paid"
    assert paid_r.json()["remaining_amount"] == 0

    # Expense count unchanged (card_payment is NOT expense)
    all_txs = (await client.get(f"{BASE}/transactions")).json()
    expense_count = sum(1 for t in all_txs if t["kind"] == "expense")
    assert expense_count == 1, "card_payment does not add to expense count"


# ── M2: 카드 청구·납부 연결 (가상 고정 자료) ─────────────────────────────────────

async def _bal(client, acc_id):
    accs = (await client.get(f"{BASE}/accounts")).json()
    return next(a["balance"] for a in accs if a["id"] == acc_id)


async def _m2_setup(client, db_session):
    from app.models.category import Category
    cat = Category(name="식비", kind="expense")
    db_session.add(cat)
    await db_session.commit()
    await db_session.refresh(cat)
    cat_id = cat.id
    cash = await _acc(client, "KB국민", 500_000)
    liab = await _card_acc(client)
    card = (await client.post(f"{BASE}/cards", json={
        "name": "삼성카드", "liability_account_id": liab,
        "settlement_account_id": cash, "payment_day": 13})).json()["id"]
    period = (await client.post(f"{BASE}/budget-periods", json={
        "start_date": "2026-12-10", "end_date": "2027-01-09",
        "allocations": [{"category_id": cat_id, "allocated": 100_000}]})).json()
    tx = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 45_000, "occurred_on": "2026-12-12",
        "account_id": liab, "merchant": "식당", "category_id": cat_id})).json()["id"]
    return {"cash": cash, "liab": liab, "card": card, "tx": tx, "cat": cat_id, "period": period["id"]}


async def _recognized_total(client, period_id):
    r = await client.get(f"{BASE}/budget-periods/{period_id}")
    return sum(a["recognized_expense"] for a in r.json()["allocations"])


def _stmt_body(s, **kw):
    body = {"card_id": s["card"], "cycle_start": "2026-11-14", "cycle_end": "2026-12-13",
            "due_date": "2027-01-13", "billed_amount": 45_000, "transaction_ids": [s["tx"]]}
    body.update(kw)
    return body


async def _confirm(client, s):
    r = await client.post(f"{BASE}/card-statements", json=_stmt_body(s))
    assert r.status_code == 201, r.text
    return r.json()


def _new_pay(st, amount, paid_on="2027-01-13", **kw):
    body = {"mode": "create", "amount": amount, "paid_on": paid_on,
            "from_account_id": kw.pop("from_account_id"),
            "expected_remaining": st["remaining_amount"],
            "expected_payment_version": st["payment_link_version"]}
    body.update(kw)
    return body


async def _snapshot(client, ids):
    txs = (await client.get(f"{BASE}/transactions")).json()
    return (len(txs), tuple([await _bal(client, i) for i in ids]))


async def test_M2_1_confirm_with_selected_approvals(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    assert await _recognized_total(client, s["period"]) == 45_000
    assert (await _bal(client, s["cash"]), await _bal(client, s["liab"])) == (500_000, -45_000)
    other_liab = await _card_acc(client, "다른카드 채무")
    other_tx = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 45_000, "occurred_on": "2026-12-12", "account_id": other_liab})).json()["id"]
    before = await _snapshot(client, [s["cash"], s["liab"]])

    cand = (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).json()
    assert cand["unlinked_approval_total"] == 45_000
    assert [a["transaction_id"] for a in cand["approvals"]] == [s["tx"]]

    # 차액 3,000: 확정 보류, 아무것도 저장 안 됨
    r = await client.post(f"{BASE}/card-statements", json=_stmt_body(s, billed_amount=42_000))
    assert r.status_code == 409 and "3,000" in r.json()["detail"]
    assert (await client.get(f"{BASE}/card-statements")).json() == []
    # 기간 밖 / 중복 선택 / 다른 카드 / 결제일 누락 / 0원
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s, cycle_start="2026-12-13", cycle_end="2027-01-12"))).status_code in (409, 422)
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s, transaction_ids=[s["tx"], s["tx"]]))).status_code == 422
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s, due_date=None))).status_code == 422
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s, billed_amount=0, transaction_ids=[]))).status_code == 422
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s, transaction_ids=[other_tx]))).status_code == 409
    assert (await client.get(f"{BASE}/card-statements")).json() == []

    st = await _confirm(client, s)
    assert st["status"] == "billed" and st["billed_amount"] == 45_000 and st["approval_total"] == 45_000
    assert st["reconciled"] is True and st["difference"] == 0

    # 확정 전후 원거래·원장·소비·예산 동일, 후보에서만 빠짐
    assert await _snapshot(client, [s["cash"], s["liab"]]) == before
    assert await _recognized_total(client, s["period"]) == 45_000
    cand2 = (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).json()
    assert cand2["approvals"] == [] and cand2["unlinked_approval_total"] == 0

    # 다른 명세서에 재사용 / 겹치는 확정 기간 거절, /items 로 청구액 덮어쓰기 차단
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s))).status_code == 409
    assert (await client.post(f"{BASE}/card-statements/{st['id']}/items", params={"transaction_id": s["tx"], "amount": 1})).status_code == 409
    assert (await client.get(f"{BASE}/card-statements")).json()[0]["billed_amount"] == 45_000


async def test_M2_1_unclassified_and_ambiguous_card(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    tx2 = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 8_000, "occurred_on": "2027-01-20", "account_id": s["liab"]})).json()
    assert tx2["category_id"] is None
    r = await client.post(f"{BASE}/card-statements", json={
        "card_id": s["card"], "cycle_start": "2027-01-14", "cycle_end": "2027-02-13",
        "due_date": "2027-02-13", "billed_amount": 8_000, "transaction_ids": [tx2["id"]]})
    assert r.status_code == 201, r.text
    tx_after = (await client.get(f"{BASE}/transactions")).json()
    assert next(t for t in tx_after if t["id"] == tx2["id"])["category_id"] is None
    # 같은 채무계좌를 쓰는 카드가 둘이면 임의 선택하지 않는다
    await client.post(f"{BASE}/cards", json={"name": "복제카드", "liability_account_id": s["liab"],
                                             "settlement_account_id": s["cash"], "payment_day": 5})
    assert (await client.post(f"{BASE}/card-statements", json=_stmt_body(s))).status_code == 409


async def test_M2_2_new_payments_partial_then_full(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    st = await _confirm(client, s)
    sid = st["id"]
    ids = [s["cash"], s["liab"]]

    before = await _snapshot(client, ids)
    for bad in (_new_pay(st, 0, from_account_id=s["cash"]), _new_pay(st, -5, from_account_id=s["cash"]),
                _new_pay(st, 45_001, from_account_id=s["cash"]), _new_pay(st, 1_000, from_account_id=s["liab"]),
                _new_pay(st, 1_000, from_account_id=s["cash"], paid_on=None)):
        assert (await client.post(f"{BASE}/card-statements/{sid}/payments", json=bad)).status_code in (409, 422)
    assert await _snapshot(client, ids) == before

    body = _new_pay(st, 15_000, from_account_id=s["cash"])
    r = await client.post(f"{BASE}/card-statements/{sid}/payments", json=body)
    assert r.status_code == 200, r.text
    p1 = r.json()
    assert (p1["paid_amount"], p1["remaining_amount"], p1["status"]) == (15_000, 30_000, "partial")
    assert (await _bal(client, s["cash"]), await _bal(client, s["liab"])) == (485_000, -30_000)
    # 같은 요청 순차 재전송: 화면이 확인한 미납/연결 버전이 달라져 거절, 상태 그대로
    again = await client.post(f"{BASE}/card-statements/{sid}/payments", json=body)
    assert again.status_code == 409
    assert (await _bal(client, s["cash"]), await _bal(client, s["liab"])) == (485_000, -30_000)
    assert (await client.get(f"{BASE}/card-statements")).json()[0]["paid_amount"] == 15_000

    r2 = await client.post(f"{BASE}/card-statements/{sid}/payments", json=_new_pay(p1, 30_000, from_account_id=s["cash"], paid_on="2027-01-14"))
    assert r2.status_code == 200, r2.text
    p2 = r2.json()
    assert (p2["paid_amount"], p2["remaining_amount"], p2["status"]) == (45_000, 0, "paid")
    assert (await _bal(client, s["cash"]), await _bal(client, s["liab"])) == (455_000, 0)
    assert len(p2["payment_items"]) == 2 and len({i["transaction_id"] for i in p2["payment_items"]}) == 2
    txs = {t["id"]: t for t in (await client.get(f"{BASE}/transactions")).json()}
    for item in p2["payment_items"]:
        t = txs[item["transaction_id"]]
        assert t["kind"] == "card_payment" and t["amount"] == item["amount"]
        assert sorted((e["account_id"], e["signed_amount"]) for e in t["ledger_entries"]) == sorted(
            [(s["cash"], -t["amount"]), (s["liab"], t["amount"])])
        assert t["period_amount"] == 0
    # 납부는 소비·예산에 더하지 않는다
    assert await _recognized_total(client, s["period"]) == 45_000


async def test_M2_2_link_existing_payment(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    st = await _confirm(client, s)
    pay = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 30_000, "occurred_on": "2027-01-13",
        "from_account_id": s["cash"], "card_account_id": s["liab"]})).json()["id"]
    cand = (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).json()
    assert [p["transaction_id"] for p in cand["payments"]] == [pay]
    after_manual = await _snapshot(client, [s["cash"], s["liab"]])
    r = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json={"mode": "link", "payment_transaction_id": pay})
    assert r.status_code == 200, r.text
    assert (r.json()["paid_amount"], r.json()["status"], r.json()["remaining_amount"]) == (30_000, "partial", 15_000)
    assert await _snapshot(client, [s["cash"], s["liab"]]) == after_manual
    # 같은 명세서에 재연결: 납부액 불변
    r2 = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json={"mode": "link", "payment_transaction_id": pay})
    assert r2.status_code == 200 and r2.json()["paid_amount"] == 30_000
    assert len(r2.json()["payment_items"]) == 1
    # 연결된 납부는 후보에서 빠지고 단독 삭제 불가 (승인도 마찬가지)
    assert (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).json()["payments"] == []
    assert (await client.delete(f"{BASE}/transactions/{pay}")).status_code == 409
    assert (await client.delete(f"{BASE}/transactions/{s['tx']}")).status_code == 409
    # 다른 명세서에 재사용 거절
    tx2 = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 5_000, "occurred_on": "2027-01-20", "account_id": s["liab"]})).json()["id"]
    st2 = (await client.post(f"{BASE}/card-statements", json={
        "card_id": s["card"], "cycle_start": "2027-01-14", "cycle_end": "2027-02-13",
        "due_date": "2027-02-13", "billed_amount": 5_000, "transaction_ids": [tx2]})).json()
    assert (await client.post(f"{BASE}/card-statements/{st2['id']}/payments", json={"mode": "link", "payment_transaction_id": pay})).status_code == 409
    # 구 요청 형태(금액+거래ID)도 연결로 동작
    pay2 = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 15_000, "occurred_on": "2027-01-14",
        "from_account_id": s["cash"], "card_account_id": s["liab"]})).json()["id"]
    r3 = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json={"amount": 15_000, "payment_transaction_id": pay2})
    assert r3.status_code == 200 and r3.json()["status"] == "paid"


async def test_M2_3_invalid_links_rollback_cancel_legacy(client: AsyncClient, db_session, monkeypatch):
    from datetime import date, datetime, timezone
    from sqlalchemy import update
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.models.transaction import LedgerEntry
    from app.models.card import CardStatement, StatementStatus
    s = await _m2_setup(client, db_session)
    st = await _confirm(client, s)
    sid = st["id"]
    ids = [s["cash"], s["liab"]]
    other_cash = await _acc(client, "다른은행", 100_000)
    other_liab = await _card_acc(client, "타카드 채무")

    async def mk(amount, from_acc, card_acc, on="2027-01-13"):
        return (await client.post(f"{BASE}/transactions", json={
            "kind": "card_payment", "amount": amount, "occurred_on": on,
            "from_account_id": from_acc, "card_account_id": card_acc})).json()["id"]

    def link(t, **kw):
        return client.post(f"{BASE}/card-statements/{sid}/payments", json={"mode": "link", "payment_transaction_id": t, **kw})

    assert (await link(await mk(1_000, s["cash"], other_liab))).status_code == 409      # 다른 카드채무
    assert (await link(await mk(1_000, other_cash, s["liab"]))).status_code == 409      # 다른 출금계좌
    assert (await link(await mk(50_000, s["cash"], s["liab"]))).status_code == 409      # 미납 초과
    good = await mk(10_000, s["cash"], s["liab"])
    assert (await link(good, amount=9_000)).status_code in (409, 422)                    # 금액 불일치
    bad_sign = await mk(10_000, s["cash"], s["liab"])
    await db_session.execute(update(LedgerEntry).where(LedgerEntry.transaction_id == bad_sign, LedgerEntry.account_id == s["liab"]).values(signed_amount=-10_000))
    await db_session.commit()
    assert (await link(bad_sign)).status_code == 409                                     # 잘못된 원장 부호
    exp = (await client.post(f"{BASE}/transactions", json={"kind": "expense", "amount": 3_000, "occurred_on": "2027-01-13", "account_id": s["cash"]})).json()["id"]
    assert (await link(exp)).status_code == 409                                          # 납부가 아닌 거래
    assert (await client.get(f"{BASE}/card-statements")).json()[0]["paid_amount"] == 0

    # 저장 직전 실패: 거래·원장·링크·납부액·상태 전부 그대로
    before = await _snapshot(client, ids)
    real_commit = AsyncSession.commit

    async def boom(self):
        raise RuntimeError("injected failure before save")
    monkeypatch.setattr(AsyncSession, "commit", boom)
    with pytest.raises(RuntimeError):
        await client.post(f"{BASE}/card-statements/{sid}/payments", json=_new_pay(st, 10_000, from_account_id=s["cash"]))
    monkeypatch.setattr(AsyncSession, "commit", real_commit)
    assert await _snapshot(client, ids) == before
    cur = (await client.get(f"{BASE}/card-statements")).json()[0]
    assert (cur["paid_amount"], cur["status"], cur["payment_items"]) == (0, "billed", [])

    # 연결 납부 전액취소: 반대 분개 + 명세서 납부/상태가 같이 돌아오고 링크 이력은 남는다
    assert (await link(good)).json()["paid_amount"] == 10_000
    r = await client.post(f"{BASE}/transactions/{good}/reverse", json={"occurred_on": "2027-01-15"})
    assert r.status_code == 201, r.text
    cur = (await client.get(f"{BASE}/card-statements")).json()[0]
    assert (cur["paid_amount"], cur["status"]) == (0, "billed")
    assert any(i["transaction_id"] == good and i["active"] is False for i in cur["payment_items"])
    assert (await link(good)).status_code == 409                                         # 취소된 납부 재연결 불가

    # 과거 API가 합계만 남긴 명세서: 미확인으로 분리, 추가 연결 거절
    legacy = CardStatement(card_id=s["card"], cycle_start=date(2026, 9, 14), cycle_end=date(2026, 10, 13),
                           due_date=date(2026, 11, 13), billed_amount=30_000, paid_amount=30_000,
                           status=StatementStatus.paid, created_at=datetime.now(timezone.utc))
    db_session.add(legacy)
    await db_session.commit()
    lst = {x["id"]: x for x in (await client.get(f"{BASE}/card-statements")).json()}[legacy.id]
    assert lst["payment_unconfirmed"] is True and lst["reconciled"] is False
    r = await client.post(f"{BASE}/card-statements/{legacy.id}/payments", json={"mode": "link", "payment_transaction_id": await mk(5_000, s["cash"], s["liab"])})
    assert r.status_code == 409


async def test_M2_4_refund_after_confirm_keeps_billed_and_flags_recheck(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    await _confirm(client, s)
    r = await client.post(f"{BASE}/transactions/{s['tx']}/reverse", json={"occurred_on": "2027-01-20", "amount": 5_000})
    assert r.status_code == 201, r.text
    cur = (await client.get(f"{BASE}/card-statements")).json()[0]
    assert cur["billed_amount"] == 45_000 and cur["remaining_amount"] == 45_000
    assert cur["refund_recheck_required"] is True
    assert [(e["occurred_on"], e["amount"]) for e in cur["refund_events"]] == [("2027-01-20", 5_000)]
    assert await _bal(client, s["liab"]) == -40_000
