"""소급 입력 예산 복구 (모두 가상 합성 자료, SQLite 인메모리).

입력 순서(거래 먼저 / 기간·배정 먼저)가 달라도 같은 예산 사용액이 되어야 하고,
기존에 누락된 연결은 명시적 복구 API로만, 원장 변경 없이 고쳐진다.
"""
from datetime import date

import pytest
from httpx import AsyncClient
from sqlalchemy import select, func

pytestmark = pytest.mark.asyncio
BASE = "/api/v1"


@pytest.fixture
def clock(monkeypatch):
    from app.services import budget_service, dashboard_service
    state = {"today": date(2026, 12, 24)}

    class FakeDate(date):
        @classmethod
        def today(cls):
            return state["today"]

    monkeypatch.setattr(budget_service, "_today", FakeDate.today)
    monkeypatch.setattr(dashboard_service, "korea_today", FakeDate.today)
    return lambda d: state.__setitem__("today", d)


async def _world(client, db_session):
    from app.models.category import Category
    cat = Category(name="식비", kind="expense")
    other = Category(name="교통", kind="expense")
    db_session.add_all([cat, other])
    await db_session.commit()
    ids = (cat.id, other.id)
    acc = (await client.post(f"{BASE}/accounts", json={
        "name": "급여통장", "kind": "checking", "opening_balance": 1_000_000, "opening_date": "2026-01-01"})).json()["id"]
    return ids, acc


async def _spend(client, acc, cat, amount, on):
    r = await client.post(f"{BASE}/transactions", json={
        "kind": "expense", "amount": amount, "occurred_on": on, "account_id": acc, "category_id": cat})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _period(client, cat, start="2026-11-10", end="2026-12-09", allocated=300_000):
    r = await client.post(f"{BASE}/budget-periods", json={
        "start_date": start, "end_date": end,
        "allocations": [{"category_id": cat, "allocated": allocated, "protection_policy": "spendable"}]})
    assert r.status_code == 201, r.text
    return r.json()


def _used(period, cat):
    return next(a for a in period["allocations"] if a["category_id"] == cat)["recognized_expense"]


async def test_past_period_created_after_expense_counts_same_usage_as_other_order(client: AsyncClient, db_session, clock):
    """거래를 먼저 입력하고 나중에 과거 기간을 만든 경우 = 기간 먼저 만든 경우와 같은 사용액."""
    (cat, _), acc = await _world(client, db_session)
    # 순서 A: 거래 → 기간
    await _spend(client, acc, cat, 12_000, "2026-11-15")
    a = await _period(client, cat)
    # 순서 B: 기간 → 거래 (다른 달 주기)
    b = await _period(client, cat, start="2026-10-10", end="2026-11-09")
    await _spend(client, acc, cat, 12_000, "2026-10-15")
    b = (await client.get(f"{BASE}/budget-periods/{b['id']}")).json()
    assert _used(b, cat) == 12_000
    assert _used(a, cat) == _used(b, cat)
    # 마감 원본이 있는 것처럼 꾸미지 않는다
    assert all(al["close_snapshot"] is None for al in a["allocations"])


async def _unlink_legacy(db_session, tx_id):
    """합성 레거시 상태: 예전 버전에서 연결이 빠진 거래(사용 기록만 없음, 원장은 그대로)."""
    from sqlalchemy import delete
    from app.models.budget import BudgetMovement, BudgetMovementKind
    await db_session.execute(delete(BudgetMovement).where(
        BudgetMovement.transaction_id == tx_id, BudgetMovement.kind == BudgetMovementKind.usage))
    await db_session.commit()


async def _db_counts(db_session):
    from app.models.transaction import Transaction, LedgerEntry
    from app.models.budget import BudgetMovement
    out = []
    for m in (Transaction, LedgerEntry, BudgetMovement):
        out.append((await db_session.execute(select(func.count()).select_from(m))).scalar())
    out.append((await db_session.execute(select(func.coalesce(func.sum(LedgerEntry.signed_amount), 0)))).scalar())
    return out


async def test_recovery_get_is_read_only_and_post_links_once_without_touching_ledger(client: AsyncClient, db_session, clock):
    (cat, other), acc = await _world(client, db_session)
    p = await _period(client, cat)
    tx = await _spend(client, acc, cat, 12_000, "2026-11-15")
    skip = await _spend(client, acc, other, 5_000, "2026-11-16")      # 배정 없는 분류
    await _unlink_legacy(db_session, tx)
    before = await _db_counts(db_session)

    r = await client.get(f"{BASE}/budget-periods/{p['id']}/usage-recovery")
    assert r.status_code == 200, r.text
    body = r.json()
    assert [(i["transaction_id"], i["state"]) for i in body["items"]] == [(tx, "linkable")]
    assert await _db_counts(db_session) == before            # GET은 읽기 전용

    pick = {"items": [{"transaction_id": tx, "amount": 12_000}], "request_key": "rec-1"}
    r = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", json=pick)
    assert r.status_code == 200, r.text
    assert r.json()["linked"] == [tx]
    got = (await client.get(f"{BASE}/budget-periods/{p['id']}")).json()
    assert _used(got, cat) == 12_000
    after = await _db_counts(db_session)
    assert after[0] == before[0] and after[1] == before[1] and after[3] == before[3]   # 거래·원장 불변
    assert after[2] == before[2] + 1

    r = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", json=pick)   # 재전송
    # 같은 키·같은 입력 = 처음 영수증을 그대로(다시 적용하지 않음)
    assert r.status_code == 200 and r.json()["replayed"] is True and r.json()["linked"] == [tx]
    r = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery",         # 키 없는 재전송은 기존 계약
                          json={"items": pick["items"]})
    assert r.status_code == 200 and r.json()["linked"] == [] and r.json()["already_linked"] == [tx]
    assert _used((await client.get(f"{BASE}/budget-periods/{p['id']}")).json(), cat) == 12_000


async def test_recovery_rejects_changed_amount_and_foreign_transaction(client: AsyncClient, db_session, clock):
    (cat, other), acc = await _world(client, db_session)
    p = await _period(client, cat)
    tx = await _spend(client, acc, cat, 12_000, "2026-11-15")
    skip = await _spend(client, acc, other, 5_000, "2026-11-16")
    await _unlink_legacy(db_session, tx)
    r = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery",
                          json={"items": [{"transaction_id": tx, "amount": 99}]})
    assert r.status_code == 409
    r = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery",
                          json={"items": [{"transaction_id": skip, "amount": 5_000}]})
    assert r.status_code == 409
    assert _used((await client.get(f"{BASE}/budget-periods/{p['id']}")).json(), cat) == 0


# ───────── 2단계: 편집·원자성·재전송·시작한 pending ─────────

async def _usage_rows(db_session, tx_id):
    from app.models.budget import BudgetMovement, BudgetMovementKind
    rows = (await db_session.execute(select(BudgetMovement).where(
        BudgetMovement.transaction_id == tx_id, BudgetMovement.kind == BudgetMovementKind.usage))).scalars().all()
    return [(m.id, m.allocation_id, m.amount) for m in rows]


async def test_memo_edit_keeps_usage_row_but_category_change_and_explicit_null_move_it(client: AsyncClient, db_session, clock):
    (cat, other), acc = await _world(client, db_session)
    p = await _period(client, cat)
    tx = await _spend(client, acc, cat, 12_000, "2026-11-15")
    before = await _usage_rows(db_session, tx)
    assert len(before) == 1
    # 메모·가맹점만: 사용 기록 id·금액 그대로(삭제 후 재생성 없음)
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"memo": "점심", "merchant": "가게"})
    assert r.status_code == 200, r.text
    db_session.expire_all()
    assert await _usage_rows(db_session, tx) == before
    # 분류 필드 생략 + 같은 분류 재전송도 무변경
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"memo": "저녁", "category_id": cat})
    assert r.status_code == 200
    db_session.expire_all()
    assert await _usage_rows(db_session, tx) == before
    # 배정 없는 분류로 이동 → 사용 기록 제거, 원장 불변
    led = (await _db_counts(db_session))
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": other})
    assert r.status_code == 200
    db_session.expire_all()
    assert await _usage_rows(db_session, tx) == []
    # 다시 원래 분류 → 중복 없이 한 줄
    await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": cat})
    db_session.expire_all()
    assert len(await _usage_rows(db_session, tx)) == 1
    # 명시 null = 미분류, 생략과 구별
    r = await client.patch(f"{BASE}/transactions/{tx}", json={"category_id": None})
    assert r.status_code == 200 and r.json()["category_id"] is None
    db_session.expire_all()
    assert await _usage_rows(db_session, tx) == []
    after = await _db_counts(db_session)
    assert after[0] == led[0] and after[1] == led[1] and after[3] == led[3]
    assert _used((await client.get(f"{BASE}/budget-periods/{p['id']}")).json(), cat) == 0


async def test_delete_and_readd_allocation_has_no_duplicate_usage(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")     # 진행 중 기간(마감 정정 이력 없음)
    tx = await _spend(client, acc, cat, 12_000, "2026-12-15")
    alloc = p["allocations"][0]["id"]
    assert (await client.delete(f"{BASE}/budget-periods/allocations/{alloc}")).status_code == 204
    r = await client.post(f"{BASE}/budget-periods/{p['id']}/allocations", json={"category_id": cat, "allocated": 300_000})
    assert r.status_code == 201, r.text
    db_session.expire_all()
    assert len(await _usage_rows(db_session, tx)) == 1
    assert _used((await client.get(f"{BASE}/budget-periods/{p['id']}")).json(), cat) == 12_000


async def _closed_period_with_two_missing(client, db_session):
    (cat, other), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-10-10", end="2026-11-09")
    a = await _spend(client, acc, cat, 12_000, "2026-10-15")
    b = await _spend(client, acc, cat, 8_000, "2026-10-20")
    await _unlink_legacy(db_session, a)
    await _unlink_legacy(db_session, b)          # 합성 레거시 누락 (D026)
    assert (await client.post(f"{BASE}/budget-periods/{p['id']}/close")).status_code == 200
    return cat, p, (a, b)


async def _snap_state(db_session):
    from app.models.budget import BudgetCloseSnapshot, BudgetCorrectionEvent
    snaps = (await db_session.execute(select(BudgetCloseSnapshot))).scalars().all()
    ev = (await db_session.execute(select(func.count()).select_from(BudgetCorrectionEvent))).scalar()
    return sorted((s.allocation_id, s.usage if hasattr(s, "usage") else None) for s in snaps), ev


async def test_closed_period_multi_recovery_is_all_or_nothing_and_resend_gets_same_receipt(client: AsyncClient, db_session, clock, monkeypatch):
    from app.services import budget_correction_service as corr
    cat, p, (a, b) = await _closed_period_with_two_missing(client, db_session)
    db_session.expire_all()
    led = await _db_counts(db_session)
    snap = await _snap_state(db_session)
    body = {"items": [{"transaction_id": a, "amount": 12_000}, {"transaction_id": b, "amount": 8_000}], "request_key": "rk-1"}

    # 두 번째 거래의 정정 기록 중 고장 주입 → 첫 거래까지 전부 이전 상태
    real, calls = corr.finish, {"n": 0}

    async def flaky(*args, **kw):
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("injected")
        return await real(*args, **kw)
    monkeypatch.setattr(corr, "finish", flaky)
    with pytest.raises(RuntimeError):
        await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", json=body)
    monkeypatch.setattr(corr, "finish", real)
    db_session.expire_all()
    assert await _usage_rows(db_session, a) == [] and await _usage_rows(db_session, b) == []
    assert await _db_counts(db_session) == led and await _snap_state(db_session) == snap

    r = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", json=body)
    assert r.status_code == 200, r.text
    first = r.json()
    assert sorted(first["linked"]) == sorted([a, b]) and first["replayed"] is False
    db_session.expire_all()
    after = await _db_counts(db_session)
    assert after[0] == led[0] and after[1] == led[1] and after[3] == led[3]      # 거래·원장 불변
    assert (await _snap_state(db_session))[0] == snap[0]                          # 마감 스냅샷 불변
    # 같은 키·같은 입력 재전송 = 같은 영수증, 다시 적용하지 않음
    n_usage = after[2]
    r2 = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", json=body)
    assert r2.status_code == 200 and r2.json()["replayed"] is True
    assert (await _db_counts(db_session))[2] == n_usage
    # 같은 키·다른 입력 = 충돌
    r3 = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery",
                           json={"items": [{"transaction_id": a, "amount": 12_000}], "request_key": "rk-1"})
    assert r3.status_code == 409


async def test_started_pending_period_links_new_expense_but_not_future_one(client: AsyncClient, db_session, clock):
    from app.models.budget import BudgetPeriod, BudgetPeriodStatus
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    clock(date(2026, 12, 1))                                  # 생성 당시: 시작 전(pending)
    p2 = await _period(client, cat, start="2026-12-10", end="2027-01-09") if False else p
    row = (await db_session.execute(select(BudgetPeriod).where(BudgetPeriod.id == p["id"]))).scalar_one()
    row.status = BudgetPeriodStatus.pending                   # 저장 상태는 예정
    await db_session.commit()
    clock(date(2026, 12, 24))                                 # 이후 날짜로는 이미 시작
    tx = await _spend(client, acc, cat, 5_000, "2026-12-20")
    db_session.expire_all()
    assert len(await _usage_rows(db_session, tx)) == 1
    clock(date(2026, 12, 1))                                  # 날짜상 시작 전이면 연결하지 않음
    tx2 = await _spend(client, acc, cat, 7_000, "2026-12-15")
    db_session.expire_all()
    assert await _usage_rows(db_session, tx2) == []


# ── 2단계: 원지출과 환불 묶음 복구 (가상 합성 자료) ──────────────────────────────────

async def _usage_sum(db_session, period_id):
    from app.models.budget import BudgetMovement, BudgetMovementKind, BudgetAllocation
    return (await db_session.execute(
        select(func.coalesce(func.sum(BudgetMovement.amount), 0))
        .join(BudgetAllocation, BudgetAllocation.id == BudgetMovement.allocation_id)
        .where(BudgetAllocation.period_id == period_id, BudgetMovement.kind == BudgetMovementKind.usage))).scalar()


async def _refund(client, tx_id, **body):
    r = await client.post(f"{BASE}/transactions/{tx_id}/reverse", json=body)
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _items(client, period_id):
    r = await client.get(f"{BASE}/budget-periods/{period_id}/usage-recovery")
    assert r.status_code == 200, r.text
    return {i["transaction_id"]: i for i in r.json()["items"]}


async def _recover(client, period_id, picks, key=None):
    body = {"items": [{"transaction_id": t, "amount": a} for t, a in picks]}
    if key:
        body["request_key"] = key
    return await client.post(f"{BASE}/budget-periods/{period_id}/usage-recovery", json=body)


async def test_same_period_partial_refund_with_both_links_missing_is_recovered_as_one_bundle(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    assert await _usage_sum(db_session, p["id"]) == 7_000          # 정상 경로 기준값
    await _unlink_legacy(db_session, o)
    await _unlink_legacy(db_session, rf)
    assert await _usage_sum(db_session, p["id"]) == 0
    before = await _db_counts(db_session)

    items = await _items(client, p["id"])
    assert items[o]["state"] == "linkable" and items[o]["kind"] == "expense"
    assert items[rf]["state"] == "linkable" and items[rf]["kind"] == "refund"
    assert items[rf]["original_id"] == o and items[rf]["amount"] == 5_000
    assert await _db_counts(db_session) == before                 # GET 읽기 전용

    # 환불만 고르면 원지출이 없어 거절 — 아무것도 저장하지 않는다
    r = await _recover(client, p["id"], [(rf, 5_000)])
    assert r.status_code == 409
    assert await _usage_sum(db_session, p["id"]) == 0

    r = await _recover(client, p["id"], [(o, 12_000), (rf, 5_000)], key="bundle-1")
    assert r.status_code == 200, r.text
    assert sorted(r.json()["linked"]) == sorted([o, rf])
    assert await _usage_sum(db_session, p["id"]) == 7_000
    after = await _db_counts(db_session)
    assert (after[0], after[1], after[3]) == (before[0], before[1], before[3])   # 거래·원장·잔액 불변
    assert after[2] == before[2] + 2
    r2 = await _recover(client, p["id"], [(o, 12_000), (rf, 5_000)], key="bundle-1")
    assert r2.status_code == 200 and r2.json()["replayed"] is True
    assert await _usage_sum(db_session, p["id"]) == 7_000


async def test_only_the_missing_side_is_recovered_when_the_other_side_is_linked(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=12_000, occurred_on="2026-12-20")        # 전액 환불
    await _unlink_legacy(db_session, rf)                                           # 환불 쪽만 누락
    items = await _items(client, p["id"])
    assert items[o]["state"] == "linked" and items[rf]["state"] == "linkable"
    assert (await _recover(client, p["id"], [(rf, 12_000)])).status_code == 200
    assert await _usage_sum(db_session, p["id"]) == 0                              # 12,000 − 12,000
    # 원지출만 누락
    await _unlink_legacy(db_session, o)
    items = await _items(client, p["id"])
    assert items[o]["state"] == "linkable" and items[rf]["state"] == "linked"
    assert (await _recover(client, p["id"], [(o, 12_000)])).status_code == 200
    assert await _usage_sum(db_session, p["id"]) == 0


async def test_cross_period_refund_is_negative_in_refund_period_and_never_cuts_original_period(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    a = await _period(client, cat)                                                  # 11/10~12/9
    b = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-11-15")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-12")
    assert (await _usage_sum(db_session, a["id"]), await _usage_sum(db_session, b["id"])) == (12_000, -5_000)
    await _unlink_legacy(db_session, rf)
    ia, ib = await _items(client, a["id"]), await _items(client, b["id"])
    assert ia[o]["state"] == "linked" and rf not in ia                              # 원기간 목록에 환불은 없다
    assert ib[rf]["state"] == "linkable" and ib[rf]["kind"] == "refund"
    assert (await _recover(client, b["id"], [(rf, 5_000)])).status_code == 200
    assert (await _usage_sum(db_session, a["id"]), await _usage_sum(db_session, b["id"])) == (12_000, -5_000)


async def test_old_reduced_usage_and_unlinked_cancel_and_duplicate_usage_are_held_with_reasons(client: AsyncClient, db_session, clock):
    from app.models.budget import BudgetMovement, BudgetMovementKind
    from app.models.transaction import Transaction, TransactionStatus
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    # (1) 옛 방식: 환불이 원지출 사용액을 이미 줄여 놓은 상태(원=7,000, 환불 연결 없음)
    await _unlink_legacy(db_session, rf)
    mv = (await db_session.execute(select(BudgetMovement).where(
        BudgetMovement.transaction_id == o, BudgetMovement.kind == BudgetMovementKind.usage))).scalar_one()
    mv.amount = 7_000
    await db_session.commit()
    items = await _items(client, p["id"])
    assert items[rf]["state"] == "held" and "이미" in items[rf]["reason"]
    assert (await _recover(client, p["id"], [(rf, 5_000)])).status_code == 409
    assert await _usage_sum(db_session, p["id"]) == 7_000
    # (2) 연결 없는 옛 취소
    old = await _spend(client, acc, cat, 3_000, "2026-12-13")
    await _unlink_legacy(db_session, old)
    t = await db_session.get(Transaction, old)
    t.status = TransactionStatus.cancelled
    await db_session.commit()
    items = await _items(client, p["id"])
    assert items[old]["state"] == "held" and "연결" in items[old]["reason"]
    # (3) 환불 사용 기록이 중복
    mv.amount = 12_000
    await db_session.commit()
    for _ in range(2):
        db_session.add(BudgetMovement(allocation_id=mv.allocation_id, transaction_id=rf,
                                      kind=BudgetMovementKind.usage, amount=-5_000))
    await db_session.commit()
    items = await _items(client, p["id"])
    assert items[rf]["state"] == "held" and "중복" in items[rf]["reason"]


async def test_new_period_auto_link_matches_the_explicit_recovery_in_either_creation_order(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    # 순서 A: 거래·환불 먼저 → 기간 나중(자동 연결)
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    a = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    # 순서 B: 기간 먼저 → 거래·환불 (다른 달 주기)
    b = await _period(client, cat, start="2027-01-10", end="2027-02-09")
    clock(date(2027, 1, 24))
    o2 = await _spend(client, acc, cat, 12_000, "2027-01-12")
    await _refund(client, o2, amount=5_000, occurred_on="2027-01-20")
    assert await _usage_sum(db_session, a["id"]) == await _usage_sum(db_session, b["id"]) == 7_000


async def test_refund_bundle_recovery_failure_midway_saves_nothing(client: AsyncClient, db_session, clock, monkeypatch):
    from app.services import budget_recovery_service as svc
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o)
    await _unlink_legacy(db_session, rf)
    before = await _db_counts(db_session)
    from sqlalchemy.ext.asyncio import AsyncSession
    real = AsyncSession.commit

    async def boom(self):
        raise RuntimeError("synthetic failure")

    monkeypatch.setattr(AsyncSession, "commit", boom)
    with pytest.raises(RuntimeError):
        await _recover(client, p["id"], [(o, 12_000), (rf, 5_000)])
    monkeypatch.setattr(AsyncSession, "commit", real)
    assert await _db_counts(db_session) == before
    assert svc is not None


# ───────── 검수 수정: 환불 묶음 불완전 선택·마감 기간 원지출·재전송 영수증 ─────────

async def test_same_period_refund_bundle_rejects_original_only_and_accepts_whole_bundle(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o)
    await _unlink_legacy(db_session, rf)
    items = await _items(client, p["id"])
    assert {x["transaction_id"] for x in items[o]["requires_items"]} == {rf}
    assert {x["transaction_id"] for x in items[rf]["requires_items"]} == {o}
    before = await _db_counts(db_session)
    r = await _recover(client, p["id"], [(o, 12_000)], key="only-original")
    assert r.status_code == 409, r.text
    assert _used((await client.get(f"{BASE}/budget-periods/{p['id']}")).json(), cat) == 0
    assert await _db_counts(db_session) == before
    r = await _recover(client, p["id"], [(o, 12_000), (rf, 5_000)], key="whole-bundle")
    assert r.status_code == 200, r.text
    assert _used((await client.get(f"{BASE}/budget-periods/{p['id']}")).json(), cat) == 7_000
    after = await _db_counts(db_session)
    assert after[0] == before[0] and after[1] == before[1] and after[3] == before[3]


async def test_closed_origin_period_with_cross_period_partial_refund_is_recoverable_as_listed(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p1 = await _period(client, cat, start="2026-11-10", end="2026-12-09")
    p2 = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-11-15")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")    # 환불일 기간(p2)에 음수 사용
    await _unlink_legacy(db_session, o)
    assert (await client.post(f"{BASE}/budget-periods/{p1['id']}/close")).status_code == 200
    items = await _items(client, p1["id"])
    assert items[o]["state"] == "linkable"                  # GET이 연결 가능이라 한 이상 POST도 같은 자격
    r = await _recover(client, p1["id"], [(o, 12_000)], key="closed-origin")
    assert r.status_code == 200, r.text
    assert r.json()["linked"] == [o]
    p2_now = (await client.get(f"{BASE}/budget-periods/{p2['id']}")).json()
    assert _used(p2_now, cat) == -5_000                     # 환불일 귀속은 그대로


async def test_closed_period_with_refund_already_linked_and_only_original_missing_is_linkable(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o)                      # 환불 연결(-5,000)은 정확히 남아 있다
    assert (await client.post(f"{BASE}/budget-periods/{p['id']}/close")).status_code == 200
    items = await _items(client, p["id"])
    assert items[o]["state"] == "linkable" and items[o]["requires_items"] == []
    r = await _recover(client, p["id"], [(o, 12_000)], key="closed-only-orig")
    assert r.status_code == 200, r.text


async def test_closed_period_missing_refund_stays_held(client: AsyncClient, db_session, clock):
    """실제 마감 기간의 누락 환불(연결 없음)은 기존 정책대로 계속 보류한다."""
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=5_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o)
    await _unlink_legacy(db_session, rf)
    assert (await client.post(f"{BASE}/budget-periods/{p['id']}/close")).status_code == 200
    held = await _items(client, p["id"])
    assert held[o]["state"] == "held" and held[rf]["state"] == "held"
    assert (await _recover(client, p["id"], [(o, 12_000), (rf, 5_000)])).status_code == 409


async def test_replay_returns_first_receipt_exactly_and_does_not_mix_other_keys(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat)
    t1 = await _spend(client, acc, cat, 11_000, "2026-11-12")      # 이미 연결됨
    t2 = await _spend(client, acc, cat, 12_000, "2026-11-13")
    t3 = await _spend(client, acc, cat, 13_000, "2026-11-14")
    await _unlink_legacy(db_session, t2)
    await _unlink_legacy(db_session, t3)
    first = await _recover(client, p["id"], [(t1, 11_000), (t2, 12_000)], key="recx1")
    assert first.status_code == 200 and first.json()["linked"] == [t2] and first.json()["already_linked"] == [t1]
    other = await _recover(client, p["id"], [(t3, 13_000)], key="rec_1")      # '_'는 LIKE 와일드카드였다
    assert other.status_code == 200 and other.json()["linked"] == [t3]
    again = await _recover(client, p["id"], [(t1, 11_000), (t2, 12_000)], key="recx1")
    body = again.json()
    assert again.status_code == 200 and body["replayed"] is True
    assert body["linked"] == [t2] and body["already_linked"] == [t1]
    again2 = await _recover(client, p["id"], [(t3, 13_000)], key="rec_1")
    assert again2.json()["linked"] == [t3] and again2.json()["already_linked"] == []


# ── 마감 기간의 전액환불 원지출 복구 (가상 합성 자료) ───────────────────────────────

async def _snap_ids(db_session):
    from app.models.budget import BudgetCloseSnapshot, BudgetAllocation
    snaps = (await db_session.execute(select(BudgetCloseSnapshot))).scalars().all()
    allocs = (await db_session.execute(select(BudgetAllocation))).scalars().all()
    return (sorted((s.allocation_id, getattr(s, "usage", None)) for s in snaps),
            sorted((a.id, a.carry_in, getattr(a, "carry_out", None)) for a in allocs))


async def test_closed_period_fully_refunded_original_is_recovered_with_state_preserved_and_replay_safe(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    rf = await _refund(client, o, amount=12_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o)                      # 환불 -12,000 연결만 정확히 남음
    assert (await client.post(f"{BASE}/budget-periods/{p['id']}/close")).status_code == 200
    db_session.expire_all()
    before_counts, before_snap = await _db_counts(db_session), await _snap_ids(db_session)
    items = await _items(client, p["id"])
    assert items[o]["state"] == "linkable" and items[rf]["state"] == "linked"
    r = await _recover(client, p["id"], [(o, 12_000)], key="full-refund-closed")
    assert r.status_code == 200, r.text
    assert r.json()["linked"] == [o]
    db_session.expire_all()
    after = await _db_counts(db_session)
    assert after[0] == before_counts[0] and after[1] == before_counts[1] and after[3] == before_counts[3]
    assert after[2] == before_counts[2] + 1                  # 사용 연결 정확히 1건 추가
    assert await _snap_ids(db_session) == before_snap       # 마감 원본·이월 불변
    assert len(await _usage_rows(db_session, o)) == 1 and len(await _usage_rows(db_session, rf)) == 1
    again = await _recover(client, p["id"], [(o, 12_000)], key="full-refund-closed")
    assert again.status_code == 200 and again.json()["replayed"] is True
    db_session.expire_all()
    assert await _db_counts(db_session) == after            # 재전송은 중복 사용·정정 없음


async def test_full_refund_internal_mode_does_not_open_plain_usage_api_or_stale_cancel(client: AsyncClient, db_session, clock):
    from app.models.budget import BudgetAllocation
    (cat, _), acc = await _world(client, db_session)
    p = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-12-12")
    await _refund(client, o, amount=12_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o)
    alloc = (await db_session.execute(select(BudgetAllocation).where(BudgetAllocation.period_id == p["id"]))).scalars().first()
    from app.services import budget_service as bs
    with pytest.raises(bs.UsageConflict):                     # 일반 경로(기본값)는 취소 상태 지출을 계속 거절
        await bs.record_usage(db_session, alloc.id, o, 12_000, period_id=p["id"])
    await db_session.rollback()
    # 연결 없는 옛 취소는 내부 복구에서도 held
    old = await _spend(client, acc, cat, 9_000, "2026-12-13")
    from app.models.transaction import Transaction, TransactionStatus
    row = (await db_session.execute(select(Transaction).where(Transaction.id == old))).scalar_one()
    row.status = TransactionStatus.cancelled
    await _unlink_legacy(db_session, old)
    await db_session.commit()
    assert (await _items(client, p["id"]))[old]["state"] == "held"
    assert (await _recover(client, p["id"], [(old, 9_000)])).status_code == 409


async def test_closed_period_full_refund_adjacent_same_period_and_cross_period(client: AsyncClient, db_session, clock):
    (cat, _), acc = await _world(client, db_session)
    p1 = await _period(client, cat, start="2026-11-10", end="2026-12-09")
    p2 = await _period(client, cat, start="2026-12-10", end="2027-01-09")
    o = await _spend(client, acc, cat, 12_000, "2026-11-15")
    await _refund(client, o, amount=12_000, occurred_on="2026-12-20")   # 교차 기간 전액환불
    await _unlink_legacy(db_session, o)
    assert (await client.post(f"{BASE}/budget-periods/{p1['id']}/close")).status_code == 200
    assert (await _items(client, p1["id"]))[o]["state"] == "linkable"
    r = await _recover(client, p1["id"], [(o, 12_000)], key="full-cross")
    assert r.status_code == 200, r.text
    assert _used((await client.get(f"{BASE}/budget-periods/{p2['id']}")).json(), cat) == -12_000   # 환불일 귀속 유지
    # 동일기간 전액환불 + 마감: 환불 연결 누락은 계속 held
    o2 = await _spend(client, acc, cat, 8_000, "2026-12-12")
    rf2 = await _refund(client, o2, amount=8_000, occurred_on="2026-12-20")
    await _unlink_legacy(db_session, o2)
    await _unlink_legacy(db_session, rf2)
    assert (await client.post(f"{BASE}/budget-periods/{p2['id']}/close")).status_code == 200
    held = await _items(client, p2["id"])
    assert held[rf2]["state"] == "held"
    assert (await _recover(client, p2["id"], [(rf2, 8_000)])).status_code == 409
