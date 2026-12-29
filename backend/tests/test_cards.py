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
    dup = await client.post(f"{BASE}/cards", json={"name": "복제카드", "liability_account_id": s["liab"],
                                                   "settlement_account_id": s["cash"], "payment_day": 5})
    assert dup.status_code == 409                    # 생성 단계에서 활성 채무 계좌 충돌을 막는다
    from datetime import datetime, timezone
    from app.models.card import Card                 # 과거에 이미 저장된 중복 설정은 직접 넣어 사용 단계의 방어를 확인한다
    db_session.add(Card(name="복제카드", liability_account_id=s["liab"], settlement_account_id=s["cash"],
                        payment_day=5, active=True, created_at=datetime.now(timezone.utc)))
    await db_session.commit()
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
    # Production closes each request session. Reset this shared SQLite fixture after
    # the failed request so rolled-back row IDs cannot collide with expired ORM objects.
    await db_session.close()
    assert not db_session.identity_map
    assert await _snapshot(client, ids) == before  # persisted rows remain unchanged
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
    legacy = CardStatement(card_id=s["card"], liability_account_id=s["liab"], settlement_account_id=s["cash"], cycle_start=date(2026, 9, 14), cycle_end=date(2026, 10, 13),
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


# ── M2 후속: 청구 구성(일시불·할부 회차 원금·비용·환불 차감) 대조 — 가상 고정 자료 ──────────────

async def _f_setup(client, db_session):
    from app.models.category import Category
    cat = Category(name="쇼핑", kind="expense")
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
        "start_date": "2026-12-01", "end_date": "2027-01-31",
        "allocations": [{"category_id": cat_id, "allocated": 600_000}]})).json()

    async def exp(amount, on, name):
        r = await client.post(f"{BASE}/transactions", json={
            "kind": "expense", "amount": amount, "occurred_on": on,
            "account_id": liab, "merchant": name, "category_id": cat_id})
        assert r.status_code == 201, r.text
        return r.json()["id"]

    return {
        "cash": cash, "liab": liab, "card": card, "period": period["id"], "exp": exp,
        "origin": await exp(300_000, "2026-12-05", "노트북 할부"),
        "lump": await exp(20_000, "2026-12-10", "일시불"),
        "fee": await exp(2_000, "2026-12-20", "할부수수료"),
        "annual": await exp(10_000, "2026-12-20", "연회비"),
    }


def _f_body(f, **kw):
    body = {"card_id": f["card"], "cycle_start": "2026-12-01", "cycle_end": "2026-12-31",
            "due_date": "2027-01-13", "billed_amount": 132_000, "items": [
                {"transaction_id": f["origin"], "charge_kind": "installment_principal", "amount": 100_000},
                {"transaction_id": f["lump"], "charge_kind": "lump_sum"},
                {"transaction_id": f["fee"], "charge_kind": "installment_fee", "installment_origin_id": f["origin"]},
                {"transaction_id": f["annual"], "charge_kind": "annual_fee"},
            ]}
    body.update(kw)
    return body


async def _f_confirm(client, f, **kw):
    r = await client.post(f"{BASE}/card-statements", json=_f_body(f, **kw))
    assert r.status_code == 201, r.text
    return r.json()


async def test_MF_1_composition_confirm_and_rejections(client: AsyncClient, db_session, monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession
    f = await _f_setup(client, db_session)
    ids = [f["cash"], f["liab"]]
    assert await _recognized_total(client, f["period"]) == 332_000
    assert (await _bal(client, f["cash"]), await _bal(client, f["liab"])) == (500_000, -332_000)
    cand = (await client.get(f"{BASE}/cards/{f['card']}/statement-candidates",
                             params={"cycle_start": "2026-12-01", "cycle_end": "2026-12-31"})).json()
    origin = next(i for i in cand["installments"] if i["transaction_id"] == f["origin"])
    assert (origin["amount"], origin["linked_principal"], origin["unbilled_principal"]) == (300_000, 0, 300_000)

    other_liab = await _card_acc(client, "다른카드 채무")
    other_tx = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 2_000, "occurred_on": "2026-12-20", "account_id": other_liab})).json()["id"]
    before = await _snapshot(client, ids)
    item = lambda k, **kw: {"transaction_id": f[k], **kw}  # noqa: E731
    bad_cases = [
        (_f_body(f, billed_amount=132_001), 409),                                           # 차액 1원
        (_f_body(f, transaction_ids=[f["lump"]]), 422),                                     # 구형+신형 혼용
        (_f_body(f, items=[item("origin", charge_kind="installment_principal", amount=300_001),
                           item("lump", charge_kind="lump_sum")], billed_amount=320_001), 409),  # 원승인 초과
        (_f_body(f, items=[item("origin", charge_kind="lump_sum"),
                           item("origin", charge_kind="installment_principal", amount=1)]), 422),  # 일시불+할부 혼용·중복
        (_f_body(f, items=[{"transaction_id": other_tx, "charge_kind": "annual_fee"}], billed_amount=2_000), 409),  # 다른 카드
        (_f_body(f, items=[item("fee", charge_kind="installment_fee")], billed_amount=2_000), 422),  # 수수료 원승인 누락
        (_f_body(f, items=[item("fee", charge_kind="installment_fee", installment_origin_id=f["origin"])], billed_amount=2_000), 409),  # 원승인 미선택
        (_f_body(f, items=[item("lump", charge_kind="lump_sum", amount=19_999)], billed_amount=19_999), 409),  # 금액 불일치
        (_f_body(f, items=[item("origin", charge_kind="installment_principal")], billed_amount=1), 422),  # 회차 원금 누락
        (_f_body(f, cycle_end="2026-12-15"), 409),                                          # 시점 밖(수수료·연회비)
    ]
    for body, code in bad_cases:
        r = await client.post(f"{BASE}/card-statements", json=body)
        assert r.status_code == code, (code, r.status_code, r.text)
    assert (await client.get(f"{BASE}/card-statements")).json() == []

    # 저장 직전 실패: 명세서·항목 모두 저장되지 않는다
    real_commit = AsyncSession.commit

    async def boom(self):
        raise RuntimeError("injected failure before save")
    monkeypatch.setattr(AsyncSession, "commit", boom)
    with pytest.raises(RuntimeError):
        await client.post(f"{BASE}/card-statements", json=_f_body(f))
    monkeypatch.setattr(AsyncSession, "commit", real_commit)
    assert (await client.get(f"{BASE}/card-statements")).json() == []

    st = await _f_confirm(client, f)
    assert (st["billed_amount"], st["approval_total"], st["difference"], st["reconciled"]) == (132_000, 132_000, 0, True)
    assert st["charge_totals"] == {"installment_principal": 100_000, "lump_sum": 20_000,
                                   "installment_fee": 2_000, "annual_fee": 10_000}
    org = st["installment_origins"][0]
    assert (org["transaction_id"], org["amount"], org["statement_principal"], org["linked_principal"],
            org["unbilled_principal"], org["unconfirmed"]) == (f["origin"], 300_000, 100_000, 100_000, 200_000, False)
    assert next(i for i in st["items"] if i["transaction_id"] == f["fee"])["installment_origin_id"] == f["origin"]
    assert await _snapshot(client, ids) == before
    assert await _recognized_total(client, f["period"]) == 332_000
    assert (await _bal(client, f["cash"]), await _bal(client, f["liab"])) == (500_000, -332_000)

    # 확정 뒤 재사용: 비용·일시불·환불 링크 거절, 할부 원금만 다른 기간 재사용 허용
    jan = dict(cycle_start="2027-01-01", cycle_end="2027-01-31", due_date="2027-02-13")
    for k, kind in (("fee", "annual_fee"), ("lump", "lump_sum"), ("annual", "annual_fee")):
        r = await client.post(f"{BASE}/card-statements", json=_f_body(
            f, items=[item(k, charge_kind=kind)], billed_amount=1, **jan))
        assert r.status_code == 409, (k, r.text)
    r = await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[item("lump", charge_kind="installment_principal", amount=20_000)], billed_amount=20_000, **jan))
    assert r.status_code == 409                                              # 일시불을 할부원금으로 재사용
    r = await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[item("origin", charge_kind="installment_principal", amount=200_001)], billed_amount=200_001, **jan))
    assert r.status_code == 409                                              # 누적 초과(100,000+200,001>300,000)
    # 겹친 기간 거절
    assert (await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[item("origin", charge_kind="installment_principal", amount=100_000)], billed_amount=100_000,
        cycle_start="2026-12-31", cycle_end="2027-01-30", due_date="2027-02-13"))).status_code == 409
    ok = await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[item("origin", charge_kind="installment_principal", amount=100_000)], billed_amount=100_000, **jan))
    assert ok.status_code == 201, ok.text
    assert ok.json()["installment_origins"][0]["unbilled_principal"] == 100_000
    # 별도 /items 우회 거절
    assert (await client.post(f"{BASE}/card-statements/{st['id']}/items",
                              params={"transaction_id": f["lump"], "amount": 1})).status_code == 409


async def test_MF_1_fee_and_annual_only_statement_and_legacy_unchanged(client: AsyncClient, db_session):
    f = await _f_setup(client, db_session)
    st = await _f_confirm(client, f, items=[
        {"transaction_id": f["annual"], "charge_kind": "annual_fee"}], billed_amount=10_000,
        cycle_start="2026-12-15", cycle_end="2026-12-31")
    assert st["reconciled"] is True and st["charge_totals"] == {"annual_fee": 10_000}
    # 구형 요청은 그대로 동작하고 구성 값은 비어 있다
    legacy = await client.post(f"{BASE}/card-statements", json={
        "card_id": f["card"], "cycle_start": "2026-12-01", "cycle_end": "2026-12-14", "due_date": "2027-01-13",
        "billed_amount": 20_000, "transaction_ids": [f["lump"]]})
    assert legacy.status_code == 201, legacy.text
    body = legacy.json()
    assert body["charge_totals"] == {} and all(i["charge_kind"] is None for i in body["approval_items"])
    assert body["approval_total"] == 20_000 and body["reconciled"] is True


async def test_MF_2_payments_on_composition_statement(client: AsyncClient, db_session):
    f = await _f_setup(client, db_session)
    st = await _f_confirm(client, f)
    sid, ids = st["id"], [f["cash"], f["liab"]]
    body = _new_pay(st, 32_000, paid_on="2027-01-13", from_account_id=f["cash"])
    r = await client.post(f"{BASE}/card-statements/{sid}/payments", json=body)
    assert r.status_code == 200, r.text
    p1 = r.json()
    assert (p1["paid_amount"], p1["remaining_amount"], p1["status"]) == (32_000, 100_000, "partial")
    assert p1["billed_amount"] == 132_000 and p1["approval_total"] == 132_000      # 납부는 구성 합계에 넣지 않는다
    assert (await client.post(f"{BASE}/card-statements/{sid}/payments", json=body)).status_code == 409
    assert (await client.get(f"{BASE}/card-statements")).json()[0]["paid_amount"] == 32_000

    pay = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 100_000, "occurred_on": "2027-01-14",
        "from_account_id": f["cash"], "card_account_id": f["liab"]})).json()["id"]
    manual = await _snapshot(client, ids)
    r = await client.post(f"{BASE}/card-statements/{sid}/payments", json={"mode": "link", "payment_transaction_id": pay})
    assert r.status_code == 200 and r.json()["remaining_amount"] == 0 and r.json()["status"] == "paid"
    assert await _snapshot(client, ids) == manual
    assert (await _bal(client, f["cash"]), await _bal(client, f["liab"])) == (368_000, -200_000)

    r = await client.post(f"{BASE}/transactions/{pay}/reverse", json={"occurred_on": "2027-01-15"})
    assert r.status_code == 201, r.text
    cur = (await client.get(f"{BASE}/card-statements")).json()[0]
    assert (cur["remaining_amount"], cur["status"]) == (100_000, "partial")
    assert any(i["transaction_id"] == pay and i["active"] is False for i in cur["payment_items"])
    assert (await _bal(client, f["cash"]), await _bal(client, f["liab"])) == (468_000, -300_000)
    assert await _recognized_total(client, f["period"]) == 332_000                  # 납부는 소비가 아니다


async def test_MF_3_refund_deduction(client: AsyncClient, db_session):
    f = await _f_setup(client, db_session)
    st = await _f_confirm(client, f)
    r = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json=_new_pay(
        st, 132_000, paid_on="2027-01-13", from_account_id=f["cash"]))
    assert r.status_code == 200 and r.json()["status"] == "paid"
    rf = await client.post(f"{BASE}/transactions/{f['origin']}/reverse", json={"occurred_on": "2027-01-20", "amount": 30_000})
    assert rf.status_code == 201, rf.text
    refund_id = rf.json()["id"]
    dec = (await client.get(f"{BASE}/card-statements")).json()[0]
    assert dec["billed_amount"] == 132_000 and dec["refund_recheck_required"] is True

    jan = dict(cycle_start="2027-01-01", cycle_end="2027-01-31", due_date="2027-02-13")
    cand = (await client.get(f"{BASE}/cards/{f['card']}/statement-candidates", params={
        "cycle_start": "2027-01-01", "cycle_end": "2027-01-31"})).json()
    assert [c["transaction_id"] for c in cand["refund_candidates"]] == [refund_id]
    items = [{"transaction_id": f["origin"], "charge_kind": "installment_principal", "amount": 100_000},
             {"transaction_id": refund_id, "charge_kind": "refund_deduction"}]
    ids = [f["cash"], f["liab"]]
    before = await _snapshot(client, ids)
    # 환불 차감을 적지 않으면 70,000 청구는 대조되지 않는다(자동 차감 없음)
    assert (await client.post(f"{BASE}/card-statements", json=_f_body(f, items=items[:1], billed_amount=70_000, **jan))).status_code == 409
    # 일반 지출을 환불 차감으로 쓰거나 원승인 없이 쓰는 경우 거절
    assert (await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[items[0], {"transaction_id": f["lump"], "charge_kind": "refund_deduction"}], billed_amount=80_000, **jan))).status_code == 409
    assert (await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[items[1]], billed_amount=1, **jan))).status_code == 409
    ok = await client.post(f"{BASE}/card-statements", json=_f_body(f, items=items, billed_amount=70_000, **jan))
    assert ok.status_code == 201, ok.text
    j = ok.json()
    assert (j["approval_total"], j["difference"], j["reconciled"]) == (70_000, 0, True)
    assert j["charge_totals"] == {"installment_principal": 100_000, "refund_deduction": -30_000}
    assert j["refund_recheck_required"] is False
    org = j["installment_origins"][0]
    assert org["unbilled_principal"] is None and org["unconfirmed"] is True        # 환불 처리 방식 불명확
    assert await _snapshot(client, ids) == before                                   # 새 소비·채무·환불 없음
    # 같은 환불 링크 재사용 거절
    assert (await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[items[1], {"transaction_id": f["origin"], "charge_kind": "installment_principal", "amount": 100_000}],
        billed_amount=70_000, cycle_start="2027-02-01", cycle_end="2027-02-28", due_date="2027-03-13"))).status_code == 409
    # 환불 연결된 원승인/환불 행은 단독 삭제 불가
    assert (await client.delete(f"{BASE}/transactions/{refund_id}")).status_code == 409
    # 전액 취소된 원승인에는 새 양의 할부원금을 넣을 수 없다
    full = await f["exp"](50_000, "2026-12-11", "전액취소")
    assert (await client.post(f"{BASE}/transactions/{full}/reverse", json={"occurred_on": "2026-12-12"})).status_code == 201
    assert (await client.post(f"{BASE}/card-statements", json=_f_body(
        f, items=[{"transaction_id": full, "charge_kind": "installment_principal", "amount": 10_000}], billed_amount=10_000,
        cycle_start="2027-03-01", cycle_end="2027-03-31", due_date="2027-04-13"))).status_code == 409


async def test_MF_4_fee_origin_delete_protection_and_downgrade_guard(client: AsyncClient, db_session):
    import importlib.util, pathlib
    from sqlalchemy import create_engine, text
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    f = await _f_setup(client, db_session)
    await _f_confirm(client, f)
    for k in ("fee", "origin", "lump", "annual"):
        assert (await client.delete(f"{BASE}/transactions/{f[k]}")).status_code == 409

    path = pathlib.Path(__file__).resolve().parents[1] / "migrations/versions/0009_card_statement_charge_details.py"
    spec = importlib.util.spec_from_file_location("m0009", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert (mod.revision, mod.down_revision) == ("0009", "0008")

    eng = create_engine("sqlite://")
    with eng.begin() as c:
        c.execute(text("CREATE TABLE transactions (id INTEGER PRIMARY KEY)"))
        c.execute(text("CREATE TABLE card_statements (id INTEGER PRIMARY KEY)"))
        c.execute(text("CREATE TABLE card_statement_items (id INTEGER PRIMARY KEY, statement_id INTEGER, "
                       "transaction_id INTEGER, amount BIGINT, CONSTRAINT uq_stmt_item UNIQUE (statement_id, transaction_id))"))
        c.execute(text("INSERT INTO transactions VALUES (1)"))
        c.execute(text("INSERT INTO card_statement_items (statement_id, transaction_id, amount) VALUES (1, 1, 500)"))
        with Operations.context(MigrationContext.configure(c)):
            mod.upgrade()
        cols = {r[1] for r in c.execute(text("PRAGMA table_info(card_statement_items)"))}
        assert {"charge_kind", "installment_origin_id"} <= cols
        assert c.execute(text("SELECT charge_kind, installment_origin_id, amount FROM card_statement_items")).one() == (None, None, 500)
        c.execute(text("UPDATE card_statement_items SET charge_kind='annual_fee'"))
    with pytest.raises(Exception, match="새 형식"):
        with eng.begin() as c, Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
    with eng.begin() as c:
        c.execute(text("UPDATE card_statement_items SET charge_kind=NULL"))
        with Operations.context(MigrationContext.configure(c)):
            mod.downgrade()
        assert {r[1] for r in c.execute(text("PRAGMA table_info(card_statement_items)"))} == {"id", "statement_id", "transaction_id", "amount"}
        assert c.execute(text("SELECT amount FROM card_statement_items")).scalar() == 500


# ── 카드 관리: 편집·삭제·비활성·명세서 계좌 기준 ──────────────────────────────

async def _card_state(client):
    return {c["id"]: c for c in (await client.get(f"{BASE}/cards", params={"include_inactive": "true"})).json()}


async def test_card_patch_name_and_day_only(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    r = await client.patch(f"{BASE}/cards/{s['card']}", json={"name": "삼성 iD", "payment_day": 25})
    assert r.status_code == 200, r.text
    assert (r.json()["name"], r.json()["payment_day"]) == ("삼성 iD", 25)
    assert (r.json()["liability_account_id"], r.json()["settlement_account_id"]) == (s["liab"], s["cash"])
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={})).status_code == 422
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"name": "  "})).status_code == 422
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"payment_day": 0})).status_code == 422
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"payment_day": 32})).status_code == 422
    assert (await client.patch(f"{BASE}/cards/9999", json={"name": "x"})).status_code == 404


async def test_card_account_change_keeps_statement_basis(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    st = await _confirm(client, s)
    assert (st["liability_account_id"], st["settlement_account_id"]) == (s["liab"], s["cash"])
    assert st["account_basis_legacy"] is False
    before = {k: st[k] for k in ("due_date", "billed_amount", "paid_amount", "status", "cycle_start", "cycle_end")}
    liab2 = await _card_acc(client, "새 카드 채무")
    cash2 = await _acc(client, "신한", 300_000)
    # 잘못된 계좌 변경은 저장하지 않는다
    for bad in ({"settlement_account_id": s["liab"]}, {"liability_account_id": s["cash"]},
                {"liability_account_id": liab2, "settlement_account_id": liab2}, {"liability_account_id": 9999}):
        assert (await client.patch(f"{BASE}/cards/{s['card']}", json=bad)).status_code in (404, 409, 422), bad
    assert (await _card_state(client))[s["card"]]["liability_account_id"] == s["liab"]
    r = await client.patch(f"{BASE}/cards/{s['card']}", json={"liability_account_id": liab2, "settlement_account_id": cash2})
    assert r.status_code == 200, r.text
    old = (await client.get(f"{BASE}/card-statements")).json()[0]
    assert (old["liability_account_id"], old["settlement_account_id"]) == (s["liab"], s["cash"])
    assert {k: old[k] for k in before} == before
    # 이전 계좌의 미연결 거래는 새 계좌 후보로 넘어오지 않는다
    leftover = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 7_000, "occurred_on": "2026-12-20", "account_id": s["liab"]})).json()["id"]
    cand = (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).json()
    assert cand["liability_account_id"] == liab2 and leftover not in [a["transaction_id"] for a in cand["approvals"]]
    # 기존 명세서 납부 후보·납부는 저장된 기준 계좌를 쓴다
    old_pay = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 10_000, "occurred_on": "2027-01-13",
        "from_account_id": s["cash"], "card_account_id": s["liab"]})).json()["id"]
    new_pay = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 3_000, "occurred_on": "2027-01-13",
        "from_account_id": cash2, "card_account_id": liab2})).json()["id"]
    pc = (await client.get(f"{BASE}/card-statements/{old['id']}/payment-candidates")).json()
    assert [p["transaction_id"] for p in pc] == [old_pay] and pc[0]["from_account_id"] == s["cash"]
    assert (await client.post(f"{BASE}/card-statements/{old['id']}/payments",
                              json={"mode": "link", "payment_transaction_id": new_pay})).status_code == 409
    assert (await client.post(f"{BASE}/card-statements/{old['id']}/payments",
                              json=_new_pay(old, 5_000, from_account_id=cash2))).status_code == 422
    r = await client.post(f"{BASE}/card-statements/{old['id']}/payments", json=_new_pay(old, 5_000, from_account_id=s["cash"]))
    assert r.status_code == 200, r.text
    assert (r.json()["paid_amount"], r.json()["liability_account_id"]) == (5_000, s["liab"])
    # 새 명세서는 새 계좌 기준
    tx2 = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 9_000, "occurred_on": "2027-01-20", "account_id": liab2})).json()["id"]
    r = await client.post(f"{BASE}/card-statements", json={
        "card_id": s["card"], "cycle_start": "2027-01-14", "cycle_end": "2027-02-13",
        "due_date": "2027-02-13", "billed_amount": 9_000, "transaction_ids": [tx2]})
    assert r.status_code == 201, r.text
    assert (r.json()["liability_account_id"], r.json()["settlement_account_id"]) == (liab2, cash2)


async def test_card_delete_blocked_by_statement_and_keeps_ledger(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    await _confirm(client, s)
    r = await client.delete(f"{BASE}/cards/{s['card']}")
    assert r.status_code == 409 and "비활성" in r.json()["detail"]
    assert s["card"] in await _card_state(client)
    # 명세서 이력이 없는 카드 설정은 삭제되고 계좌·원장은 남는다
    liab2 = await _card_acc(client, "임시 채무")
    cash2 = await _acc(client, "임시 출금", 1_000)
    tmp = (await client.post(f"{BASE}/cards", json={"name": "임시", "liability_account_id": liab2,
                                                    "settlement_account_id": cash2, "payment_day": 5})).json()["id"]
    await client.post(f"{BASE}/transactions", json={"kind": "expense", "amount": 1_000, "occurred_on": "2026-12-20", "account_id": liab2})
    txs_before = len((await client.get(f"{BASE}/transactions")).json())
    assert (await client.delete(f"{BASE}/cards/{tmp}")).status_code == 204
    assert tmp not in await _card_state(client)
    assert (await client.delete(f"{BASE}/cards/{tmp}")).status_code == 404
    ids = {a["id"] for a in (await client.get(f"{BASE}/accounts")).json()}
    assert {liab2, cash2} <= ids and len((await client.get(f"{BASE}/transactions")).json()) == txs_before
    assert await _bal(client, liab2) == -1_000


async def test_card_deactivate_keeps_history_and_existing_payment(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    st = await _confirm(client, s)
    r = await client.patch(f"{BASE}/cards/{s['card']}", json={"active": False})
    assert r.status_code == 200 and r.json()["active"] is False
    assert s["card"] not in [c["id"] for c in (await client.get(f"{BASE}/cards")).json()]
    assert (await _card_state(client))[s["card"]]["active"] is False
    assert [x["id"] for x in (await client.get(f"{BASE}/card-statements", params={"card_id": s["card"]})).json()] == [st["id"]]
    # 신규 명세서·후보는 막고, 기존 명세서 납부는 허용
    assert (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).status_code == 409
    tx2 = (await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": 1_000, "occurred_on": "2027-01-20", "account_id": s["liab"]})).json()["id"]
    assert (await client.post(f"{BASE}/card-statements", json={
        "card_id": s["card"], "cycle_start": "2027-01-14", "cycle_end": "2027-02-13",
        "due_date": "2027-02-13", "billed_amount": 1_000, "transaction_ids": [tx2]})).status_code == 409
    r = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json=_new_pay(st, 45_000, from_account_id=s["cash"]))
    assert r.status_code == 200, r.text
    assert (r.json()["status"], r.json()["remaining_amount"]) == ("paid", 0)
    # 재활성화
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"active": True})).json()["active"] is True
    assert (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).status_code == 200


async def test_card_reactivate_conflict_and_edit_ignores_unrelated_bad_account(client: AsyncClient, db_session):
    s = await _m2_setup(client, db_session)
    cash2 = await _acc(client, "다른 출금", 1_000)
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"active": False})).status_code == 200
    other = (await client.post(f"{BASE}/cards", json={"name": "다른 카드", "liability_account_id": s["liab"],
                                                      "settlement_account_id": cash2, "payment_day": 1}))
    assert other.status_code == 201                       # 비활성 카드와는 채무 계좌를 나눠 써도 충돌이 아니다
    r = await client.patch(f"{BASE}/cards/{s['card']}", json={"active": True})
    assert r.status_code == 409 and "채무" in r.json()["detail"]
    assert (await _card_state(client))[s["card"]]["active"] is False
    # 계좌가 이상한 임시 카드라도 이름·일자만 바꾸는 요청은 거부하지 않는다
    from app.models.card import Card
    c = await db_session.get(Card, other.json()["id"])
    c.settlement_account_id = c.liability_account_id
    await db_session.commit()
    r = await client.patch(f"{BASE}/cards/{c.id}", json={"name": "이름만", "payment_day": 9})
    assert r.status_code == 200 and r.json()["name"] == "이름만"
    assert (await client.patch(f"{BASE}/cards/{c.id}", json={"settlement_account_id": cash2, "liability_account_id": cash2})).status_code == 422


async def test_past_statement_payment_not_blocked_by_other_active_card_using_its_stored_accounts(client: AsyncClient, db_session):
    """과거 명세서가 저장한 채무 계좌를 지금은 다른 활성 카드가 쓰더라도, 명세서 기준으로 납부 후보·새 납부·기존 납부 연결이 된다.
    (현재 Card 의 중복 매핑 검사는 신규 후보/새 명세서에만 적용된다.)"""
    s = await _m2_setup(client, db_session)
    st = await _confirm(client, s)
    liab2 = await _card_acc(client, "옮긴 채무")
    cash2 = await _acc(client, "옮긴 출금", 100_000)
    assert (await client.patch(f"{BASE}/cards/{s['card']}", json={"liability_account_id": liab2, "settlement_account_id": cash2})).status_code == 200
    other = await client.post(f"{BASE}/cards", json={"name": "새 카드", "liability_account_id": s["liab"],
                                                     "settlement_account_id": s["cash"], "payment_day": 3})
    assert other.status_code == 201, other.text                      # 옛 채무 계좌를 이제 다른 활성 카드가 쓴다
    pre = (await client.post(f"{BASE}/transactions", json={
        "kind": "card_payment", "amount": 10_000, "occurred_on": "2027-01-13",
        "from_account_id": s["cash"], "card_account_id": s["liab"]})).json()["id"]
    pc = (await client.get(f"{BASE}/card-statements/{st['id']}/payment-candidates")).json()
    assert [p["transaction_id"] for p in pc] == [pre]
    r = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json=_new_pay(st, 5_000, from_account_id=s["cash"]))
    assert r.status_code == 200, r.text                              # 새 납부 기록
    assert (r.json()["paid_amount"], r.json()["status"]) == (5_000, "partial")
    r = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json={"mode": "link", "payment_transaction_id": pre})
    assert r.status_code == 200, r.text                              # 기존 납부 연결
    assert (r.json()["paid_amount"], r.json()["remaining_amount"]) == (15_000, 30_000)
    # 금융 검증은 그대로: 저장 기준과 다른 계좌, 미납 초과, 오래된 확인값은 계속 거절
    bad_acc = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json=_new_pay(r.json(), 1_000, from_account_id=cash2))
    assert bad_acc.status_code == 422
    over = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json=_new_pay(r.json(), 30_001, from_account_id=s["cash"]))
    assert over.status_code == 409
    stale = await client.post(f"{BASE}/card-statements/{st['id']}/payments", json=_new_pay(st, 1_000, from_account_id=s["cash"]))
    assert stale.status_code == 409
    # 새 명세서·후보에는 현재 Card 의 중복 매핑 검사가 유지된다
    from datetime import datetime, timezone
    from app.models.card import Card
    db_session.add(Card(name="중복", liability_account_id=liab2, settlement_account_id=cash2, payment_day=5, active=True, created_at=datetime.now(timezone.utc)))
    await db_session.commit()
    assert (await client.get(f"{BASE}/cards/{s['card']}/statement-candidates")).json()["mapping_error"]
