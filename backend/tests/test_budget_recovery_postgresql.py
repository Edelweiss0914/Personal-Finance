"""소급 연결의 PostgreSQL 경쟁 시험(독립 세션 두 개, 합성 자료, 고유 bkt_* 스키마만 사용).
BACKUP_TEST_DATABASE_URL 이 없으면 건너뛰며 SQLite 성공을 PG 성공으로 대신하지 않는다."""
import asyncio

import pytest
import sqlalchemy as sa

from app.services import budget_recovery_service as rec
from tests.test_backup_postgresql import BASE, H, PG_URL, client, dbs  # noqa: F401

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(not PG_URL, reason="BACKUP_TEST_DATABASE_URL 미설정: 격리 PostgreSQL 시험은 건너뜀"),
]


async def _world(c, e):
    async with e.begin() as conn:
        await conn.execute(sa.text("INSERT INTO categories (name, kind, active, is_essential, sort_order) VALUES ('식비','expense',true,false,0)"))
        cat = (await conn.execute(sa.text("SELECT id FROM categories WHERE name='식비'"))).scalar_one()
    r = await c.post(f"{BASE}/accounts", headers=H("src"), json={
        "name": "급여통장", "kind": "checking", "opening_balance": 1_000_000, "opening_date": "2026-01-01"})
    assert r.status_code == 201, r.text
    return cat, r.json()["id"]


async def _rows(e):
    async with e.connect() as conn:
        usage = (await conn.execute(sa.text("SELECT transaction_id, count(*) FROM budget_movements WHERE kind='usage' GROUP BY 1"))).all()
        tx = (await conn.execute(sa.text("SELECT count(*) FROM transactions"))).scalar_one()
        led = (await conn.execute(sa.text("SELECT count(*), coalesce(sum(signed_amount),0) FROM ledger_entries"))).one()
    return usage, tx, tuple(led)


async def test_expense_entered_while_period_is_being_created_is_linked_exactly_once(dbs, client, monkeypatch):
    """기간 생성이 후보를 읽고 아직 커밋하기 전에 다른 세션이 같은 분류 지출을 등록해도 연결이 빠지지 않는다."""
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    reached, release = asyncio.Event(), asyncio.Event()
    orig = rec.link_new_allocations

    async def slow(db, period):
        n = await orig(db, period)
        reached.set()
        await asyncio.wait_for(release.wait(), 20)
        return n
    monkeypatch.setattr(rec, "link_new_allocations", slow)

    period_task = asyncio.create_task(client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": "2026-11-10", "end_date": "2026-12-09",
        "allocations": [{"category_id": cat, "allocated": 300_000, "protection_policy": "spendable"}]}))
    await asyncio.wait_for(reached.wait(), 20)
    tx_task = asyncio.create_task(client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-11-15", "account_id": acc, "category_id": cat}))
    await asyncio.sleep(0.8)          # 등록이 잠금에서 기다리거나(해결 후) 먼저 커밋됐는지는 아래 결과로 판정한다
    release.set()
    pr, tr = await asyncio.gather(period_task, tx_task)
    assert pr.status_code == 201, pr.text
    assert tr.status_code == 201, tr.text
    usage, tx_count, led = await _rows(e)
    assert tx_count == 1 and led == (1, -12_000)                       # 원장 중복·유실 없음
    assert usage == [(tr.json()["id"], 1)]                              # 사용 연결은 정확히 한 번


async def test_two_sessions_recovering_the_same_transaction_link_it_once(dbs, client):
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    p = (await client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": "2026-11-10", "end_date": "2026-12-09",
        "allocations": [{"category_id": cat, "allocated": 300_000, "protection_policy": "spendable"}]})).json()
    tx = (await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-11-15", "account_id": acc, "category_id": cat})).json()["id"]
    async with e.begin() as conn:                                       # 합성 레거시: 연결만 빠진 상태
        await conn.execute(sa.text("DELETE FROM budget_movements WHERE kind='usage'"))
    body = {"items": [{"transaction_id": tx, "amount": 12_000}]}
    a, b = await asyncio.gather(
        client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"), json=body),
        client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"), json=body))
    assert a.status_code == 200 and b.status_code == 200, (a.text, b.text)
    usage, tx_count, led = await _rows(e)
    assert usage == [(tx, 1)] and tx_count == 1 and led == (1, -12_000), (usage, a.text, b.text)
    assert sorted(len(x.json()["linked"]) for x in (a, b)) == [0, 1], (a.text, b.text)


async def _gate(monkeypatch, module, name, once=True):
    """첫 호출을 reached 신호 후 release까지 붙잡는 지연 장치(경쟁 구간을 강제로 겹친다)."""
    reached, release = asyncio.Event(), asyncio.Event()
    orig, state = getattr(module, name), {"held": False}

    async def slow(*a, **k):
        out = await orig(*a, **k)
        if not state["held"]:
            state["held"] = True
            reached.set()
            await asyncio.wait_for(release.wait(), 20)
        return out
    monkeypatch.setattr(module, name, slow)
    return reached, release


async def test_two_sessions_full_refund_same_original_only_one_is_recorded(dbs, client, monkeypatch):
    """같은 원거래 전액 환불을 두 세션이 동시에: 잔여액 초과 환불·원장 중복이 0이어야 한다."""
    from app.services import transaction_service as ts
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    tx = (await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-11-15", "account_id": acc, "category_id": cat})).json()["id"]
    reached, release = await _gate(monkeypatch, ts, "_apply_refund_budget")
    body = {"occurred_on": "2026-11-16"}
    a = asyncio.create_task(client.post(f"{BASE}/transactions/{tx}/reverse", headers=H("src"), json=body))
    await asyncio.wait_for(reached.wait(), 20)
    b = asyncio.create_task(client.post(f"{BASE}/transactions/{tx}/reverse", headers=H("src"), json=body))
    await asyncio.sleep(0.8)
    release.set()
    ra, rb = await asyncio.gather(a, b)
    assert sorted([ra.status_code, rb.status_code]) == [201, 409], (ra.text, rb.text)
    async with e.connect() as conn:
        refunds = (await conn.execute(sa.text("SELECT count(*), coalesce(sum(amount),0) FROM transactions WHERE original_id IS NOT NULL"))).one()
        led = (await conn.execute(sa.text("SELECT coalesce(sum(signed_amount),0) FROM ledger_entries"))).scalar_one()
    assert tuple(refunds) == (1, 12_000) and led == 0          # 환불은 한 번, 원장 합 = 원지출 + 환불 = 0


async def test_recovery_racing_delete_leaves_no_orphan_usage(dbs, client, monkeypatch):
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    p = (await client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": "2026-11-10", "end_date": "2026-12-09",
        "allocations": [{"category_id": cat, "allocated": 300_000, "protection_policy": "spendable"}]})).json()
    tx = (await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 12_000, "occurred_on": "2026-11-15", "account_id": acc, "category_id": cat})).json()["id"]
    async with e.begin() as conn:
        await conn.execute(sa.text("DELETE FROM budget_movements WHERE kind='usage'"))
    reached, release = await _gate(monkeypatch, rec, "has_close_evidence")
    r_task = asyncio.create_task(client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"),
                                             json={"items": [{"transaction_id": tx, "amount": 12_000}]}))
    await asyncio.wait_for(reached.wait(), 20)
    d_task = asyncio.create_task(client.delete(f"{BASE}/transactions/{tx}", headers=H("src")))
    await asyncio.sleep(0.8)
    release.set()
    rr, dr = await asyncio.gather(r_task, d_task)
    assert rr.status_code == 200 and dr.status_code == 204, (rr.text, dr.text)
    async with e.connect() as conn:
        orphan = (await conn.execute(sa.text("SELECT count(*) FROM budget_movements WHERE kind='usage'"))).scalar_one()
        txs = (await conn.execute(sa.text("SELECT count(*) FROM transactions"))).scalar_one()
    assert orphan == 0 and txs == 0



async def test_expense_racing_rollover_after_carry_is_computed_is_a_single_current_correction(dbs, client, monkeypatch):
    """이월 계산 직후(커밋 전)에 다른 세션이 같은 분류의 원 기간 지출을 등록해도 한쪽이 먼저 반영된다.
    이월(계산 시점 잔액)은 바뀌지 않고, 늦게 들어온 지출은 마감 원본을 건드리지 않은 채 현재 기간 정정으로 정확히 한 번 반영된다."""
    from app.services import budget_correction_service as corr
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    src = (await client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": "2026-11-10", "end_date": "2026-12-09",
        "allocations": [{"category_id": cat, "allocated": 200_000, "protection_policy": "carryover"}]})).json()
    async with e.begin() as conn:       # 합성: 사이클 동안 열려 있다가 끝난 기간(실제 마감 기록 없음)
        await conn.execute(sa.text("UPDATE budget_periods SET status='open' WHERE id=:i"), {"i": src["id"]})
    first = await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 100_000, "occurred_on": "2026-11-12", "account_id": acc, "category_id": cat})
    assert first.status_code == 201, first.text
    reached, release = await _gate(monkeypatch, corr, "record_close_snapshots")
    ro = asyncio.create_task(client.post(f"{BASE}/budget-periods/{src['id']}/rollover", headers=H("src"), json={
        "start_date": "2026-12-10", "end_date": "2027-01-09",
        "allocations": [{"category_id": cat, "allocated": 300_000, "protection_policy": "carryover"}]}))
    waiter = asyncio.ensure_future(reached.wait())
    await asyncio.wait({ro, waiter}, return_when=asyncio.FIRST_COMPLETED, timeout=20)
    assert reached.is_set(), ro.result().text if ro.done() else "이월 계산 단계에 도달하지 못했다"
    late = asyncio.create_task(client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 30_000, "occurred_on": "2026-11-20", "account_id": acc, "category_id": cat}))
    await asyncio.sleep(1.0)
    assert not late.done(), "이월 계산이 끝나기 전에 지출 등록이 끼어들었다(공통 잠금 없음)"
    release.set()
    rr, lr = await asyncio.gather(ro, late)
    assert rr.status_code == 201, rr.text
    assert lr.status_code == 201, lr.text
    nxt = rr.json()["next_period"]
    got = (await client.get(f"{BASE}/budget-periods/{nxt['id']}", headers=H("src"))).json()
    a = got["allocations"][0]
    assert a["carry_in"] == 100_000                                   # 이월은 계산 시점의 마감 잔액 그대로
    assert a["correction_total"] == -30_000                           # 늦은 지출은 현재 기간 정정으로 한 번
    async with e.connect() as conn:
        out = (await conn.execute(sa.text("SELECT amount FROM budget_movements WHERE kind='carry_out'"))).scalars().all()
        txs = (await conn.execute(sa.text("SELECT count(*) FROM transactions"))).scalar_one()
        led = (await conn.execute(sa.text("SELECT count(*), coalesce(sum(signed_amount),0) FROM ledger_entries"))).one()
    assert out == [100_000] and txs == 2 and tuple(led) == (2, -130_000)   # 마감 원본 불변·원장 중복 없음


async def test_two_sessions_confirming_both_sides_of_an_alert_pair_create_one_transfer(dbs, client, monkeypatch):
    """출금·입금 알림 짝을 두 세션이 동시에(각각 한쪽 알림으로) 이체 확정해도 이체는 한 번만 저장된다."""
    from app.services import transaction_service as ts
    e = dbs.engines["src"]
    _, a_acc = await _world(client, e)
    b_acc = (await client.post(f"{BASE}/accounts", headers=H("src"), json={
        "name": "저축통장", "kind": "checking", "opening_balance": 0, "opening_date": "2026-01-01"})).json()["id"]
    r1 = await client.post(f"{BASE}/ingestion/notifications", headers=H("src"), json={
        "source": "kb_bank", "external_key": "PAIR-OUT", "merchant": "본인", "amount": 50_000,
        "approved_at": "2026-12-12T09:00:00+09:00", "account_id": a_acc})
    r2 = await client.post(f"{BASE}/ingestion/notifications", headers=H("src"), json={
        "source": "kb_bank", "external_key": "PAIR-IN", "merchant": "본인", "amount": 50_000, "is_income": True,
        "approved_at": "2026-12-12T09:00:30+09:00", "account_id": b_acc})
    assert r1.status_code == r2.status_code == 200, (r1.text, r2.text)
    evs = {x["id"]: x for x in (await client.get(f"{BASE}/ingestion/notifications?status=review", headers=H("src"))).json()}
    assert len(evs) == 2, evs                                   # 짝 감지: 두 알림 모두 이체 후보로 검토 대기
    body = {"from_account_id": a_acc, "to_account_id": b_acc, "amount": 50_000, "occurred_on": "2026-12-12", "mode": "create"}
    reached, release = await _gate(monkeypatch, ts, "create_transfer")
    ids = sorted(evs)
    t1 = asyncio.create_task(client.post(f"{BASE}/ingestion/notifications/{ids[0]}/confirm-transfer", headers=H("src"), json=body))
    await asyncio.wait_for(reached.wait(), 20)
    t2 = asyncio.create_task(client.post(f"{BASE}/ingestion/notifications/{ids[1]}/confirm-transfer", headers=H("src"), json=body))
    await asyncio.sleep(1.0)
    assert not t2.done(), "첫 확정이 끝나기 전에 짝 확정이 끼어들었다(공통 잠금 없음)"
    release.set()
    c1, c2 = await asyncio.gather(t1, t2)
    assert c1.status_code == 200, c1.text
    assert c2.status_code == 409, c2.text                      # 짝은 이미 함께 처리됨
    async with e.connect() as conn:
        n = (await conn.execute(sa.text("SELECT count(*) FROM transactions WHERE kind='internal_transfer'"))).scalar_one()
        led = (await conn.execute(sa.text("SELECT count(*), coalesce(sum(signed_amount),0) FROM ledger_entries"))).one()
        st = (await conn.execute(sa.text("SELECT status, created_transaction_id FROM ingestion_events ORDER BY id"))).all()
    assert n == 1 and tuple(led) == (2, 0)
    assert {s for s, _ in st} == {"processed"} and len({t for _, t in st}) == 1


async def test_manual_confirm_twice_concurrently_creates_one_transaction(dbs, client, monkeypatch):
    """검토 알림 수동 등록을 두 세션이 동시에 확정해도 거래는 한 건만 남는다."""
    from app.services import transaction_service as ts
    e = dbs.engines["src"]
    _, acc = await _world(client, e)
    ev = (await client.post(f"{BASE}/ingestion/notifications", headers=H("src"), json={
        "source": "kakao", "external_key": "MAN-RACE", "merchant": "편의점", "amount": 3_200,
        "approved_at": "2026-12-12T09:00:00+09:00"})).json()
    assert ev["status"] == "review"
    body = {"kind": "expense", "amount": 3_200, "occurred_on": "2026-12-12", "account_id": acc}
    reached, release = await _gate(monkeypatch, ts, "create_transaction")
    a = asyncio.create_task(client.post(f"{BASE}/ingestion/notifications/{ev['id']}/confirm-manual", headers=H("src"), json=body))
    await asyncio.wait_for(reached.wait(), 20)
    b = asyncio.create_task(client.post(f"{BASE}/ingestion/notifications/{ev['id']}/confirm-manual", headers=H("src"), json=body))
    await asyncio.sleep(1.0)
    assert not b.done(), "첫 확정이 끝나기 전에 두 번째 확정이 끼어들었다(공통 잠금 없음)"
    release.set()
    ra, rb = await asyncio.gather(a, b)
    assert sorted([ra.status_code, rb.status_code]) == [200, 409], (ra.text, rb.text)
    async with e.connect() as conn:
        n = (await conn.execute(sa.text("SELECT count(*) FROM transactions"))).scalar_one()
        led = (await conn.execute(sa.text("SELECT count(*), coalesce(sum(signed_amount),0) FROM ledger_entries"))).one()
    assert n == 1 and tuple(led) == (1, -3_200)
async def test_two_sessions_recheck_a_real_hold_settle_once(dbs, client):
    """실제 보류(held)를 먼저 만든 뒤, 해결 가능해진 같은 보류를 두 세션이 동시에 재확인해도 정확히 한 번만 정산된다."""
    import datetime as _dt
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    src = (await client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": "2026-11-10", "end_date": "2026-12-09",
        "allocations": [{"category_id": cat, "allocated": 200_000, "protection_policy": "carryover"}]})).json()
    async with e.begin() as conn:       # 합성: 사이클 동안 열려 있다가 끝난 기간(실제 마감 기록 없음)
        await conn.execute(sa.text("UPDATE budget_periods SET status='open' WHERE id=:i"), {"i": src["id"]})
    first = await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 100_000, "occurred_on": "2026-11-12", "account_id": acc, "category_id": cat})
    assert first.status_code == 201, first.text
    assert (await client.post(f"{BASE}/budget-periods/{src['id']}/close", headers=H("src"))).status_code == 200
    late = await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 30_000, "occurred_on": "2026-11-20", "account_id": acc, "category_id": cat})
    assert late.status_code == 201, late.text
    events = late.json()["budget_correction"]["events"]
    assert [x["status"] for x in events] == ["held"] and events[0]["hold_reason"] == "no_link"   # 실제 보류가 있다
    today = _dt.date.today()
    async with e.begin() as conn:     # 합성: 보낸 이월 100,000을 받은 현재 기간을 연결(보류 해소 조건)
        nid = (await conn.execute(sa.text(
            "INSERT INTO budget_periods (start_date, end_date, status, created_at, rollover_source_id) "
            "VALUES (:s, :e, 'open', now(), :src) RETURNING id"),
            {"s": today - _dt.timedelta(days=1), "e": today + _dt.timedelta(days=30), "src": src["id"]})).scalar_one()
        aid = (await conn.execute(sa.text(
            "INSERT INTO budget_allocations (period_id, category_id, allocated, carry_in, protection_policy, correction_total) "
            "VALUES (:p, :c, 300000, 100000, 'carryover', 0) RETURNING id"), {"p": nid, "c": cat})).scalar_one()
        await conn.execute(sa.text(
            "INSERT INTO budget_movements (allocation_id, kind, amount) VALUES (:a, 'allocation', 300000), (:a, 'carry_in', 100000)"),
            {"a": aid})
    r1, r2 = await asyncio.gather(
        client.post(f"{BASE}/budget-periods/corrections/recheck", headers=H("src"), json={}),
        client.post(f"{BASE}/budget-periods/corrections/recheck", headers=H("src"), json={}))
    assert r1.status_code == 200 and r2.status_code == 200, (r1.text, r2.text)
    assert r1.json()["applied"] + r2.json()["applied"] == 1, (r1.text, r2.text)
    async with e.connect() as conn:
        total = (await conn.execute(sa.text("SELECT correction_total FROM budget_allocations WHERE id=:a"), {"a": aid})).scalar_one()
        entries = (await conn.execute(sa.text("SELECT count(*), coalesce(sum(amount),0) FROM budget_correction_entries"))).one()
        open_holds = (await conn.execute(sa.text(
            "SELECT count(*) FROM budget_correction_events WHERE status='held' AND resolved_at IS NULL"))).scalar_one()
    assert total == -30_000 and tuple(entries) == (1, -30_000) and open_holds == 0


async def test_two_sessions_recovering_the_same_refund_bundle_apply_it_once(dbs, client):
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    import datetime as _dt
    today = _dt.date.today()          # 지금 진행 중인 기간(환불 API가 열린 기간만 받는다)
    p = (await client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": (today - _dt.timedelta(days=5)).isoformat(), "end_date": (today + _dt.timedelta(days=20)).isoformat(),
        "allocations": [{"category_id": cat, "allocated": 300_000, "protection_policy": "spendable"}]})).json()
    o = (await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 12_000, "occurred_on": (today - _dt.timedelta(days=2)).isoformat(),
        "account_id": acc, "category_id": cat})).json()["id"]
    rf = await client.post(f"{BASE}/transactions/{o}/reverse", headers=H("src"),
                           json={"amount": 5_000, "occurred_on": today.isoformat()})
    assert rf.status_code == 201, rf.text
    rf = rf.json()["id"]
    async with e.begin() as conn:
        await conn.execute(sa.text("DELETE FROM budget_movements WHERE kind='usage'"))
    body = {"items": [{"transaction_id": o, "amount": 12_000}, {"transaction_id": rf, "amount": 5_000}]}
    only = await client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"),
                             json={"items": [body["items"][0]]})
    assert only.status_code == 409, only.text                    # 불완전 묶음은 저장하지 않는다
    a, b = await asyncio.gather(
        client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"), json=body),
        client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"), json=body))
    assert a.status_code == 200 and b.status_code == 200, (a.text, b.text)
    assert sorted(len(x.json()["linked"]) for x in (a, b)) == [0, 2], (a.text, b.text)
    async with e.connect() as conn:
        rows = (await conn.execute(sa.text("SELECT transaction_id, amount FROM budget_movements WHERE kind='usage' ORDER BY transaction_id"))).all()
    assert [tuple(r) for r in rows] == [(o, 12_000), (rf, -5_000)]


async def test_ignore_racing_manual_confirm_never_leaves_a_transaction_with_a_failed_event(dbs, client, monkeypatch):
    from app.services import transaction_service as ts
    e = dbs.engines["src"]
    _, acc = await _world(client, e)
    ev = (await client.post(f"{BASE}/ingestion/notifications", headers=H("src"), json={
        "source": "kakao", "external_key": "IGN-RACE", "merchant": "편의점", "amount": 3_200,
        "approved_at": "2026-12-12T09:00:00+09:00"})).json()
    assert ev["status"] == "review"
    body = {"kind": "expense", "amount": 3_200, "occurred_on": "2026-12-12", "account_id": acc}
    reached, release = await _gate(monkeypatch, ts, "create_transaction")
    a = asyncio.create_task(client.post(f"{BASE}/ingestion/notifications/{ev['id']}/confirm-manual", headers=H("src"), json=body))
    await asyncio.wait_for(reached.wait(), 20)
    b = asyncio.create_task(client.patch(f"{BASE}/ingestion/notifications/{ev['id']}/ignore", headers=H("src")))
    await asyncio.sleep(1.0)
    assert not b.done(), "확정이 끝나기 전에 무시가 끼어들었다(공통 잠금 없음)"
    release.set()
    ra, rb = await asyncio.gather(a, b)
    assert ra.status_code == 200 and rb.status_code == 409, (ra.text, rb.text)
    async with e.connect() as conn:
        n = (await conn.execute(sa.text("SELECT count(*) FROM transactions"))).scalar_one()
        st = (await conn.execute(sa.text("SELECT status, created_transaction_id FROM ingestion_events"))).one()
    assert n == 1 and st[0] == "processed" and st[1] is not None


async def test_two_sessions_recovering_a_closed_fully_refunded_original_apply_it_once(dbs, client):
    e = dbs.engines["src"]
    cat, acc = await _world(client, e)
    import datetime as _dt
    today = _dt.date.today()
    p = (await client.post(f"{BASE}/budget-periods", headers=H("src"), json={
        "start_date": (today - _dt.timedelta(days=5)).isoformat(), "end_date": (today + _dt.timedelta(days=20)).isoformat(),
        "allocations": [{"category_id": cat, "allocated": 300_000, "protection_policy": "spendable"}]})).json()
    o = (await client.post(f"{BASE}/transactions", headers=H("src"), json={
        "kind": "expense", "amount": 12_000, "occurred_on": (today - _dt.timedelta(days=2)).isoformat(),
        "account_id": acc, "category_id": cat})).json()["id"]
    rf = await client.post(f"{BASE}/transactions/{o}/reverse", headers=H("src"),
                           json={"amount": 12_000, "occurred_on": today.isoformat()})
    assert rf.status_code == 201, rf.text
    rf = rf.json()["id"]
    async with e.begin() as conn:                                  # 원지출 연결만 누락(환불 -12,000은 남음)
        await conn.execute(sa.text("DELETE FROM budget_movements WHERE kind='usage' AND transaction_id=:t"), {"t": o})
    closed = await client.post(f"{BASE}/budget-periods/{p['id']}/close", headers=H("src"))
    assert closed.status_code == 200, closed.text
    before = await _rows(e)
    async with e.connect() as conn:
        snap = (await conn.execute(sa.text("SELECT count(*) FROM budget_close_snapshots"))).scalar_one()
    body = {"items": [{"transaction_id": o, "amount": 12_000}], "request_key": "pg-full-refund-closed"}
    a, b = await asyncio.gather(
        client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"), json=body),
        client.post(f"{BASE}/budget-periods/{p['id']}/usage-recovery", headers=H("src"), json=body))
    assert a.status_code == 200 and b.status_code == 200, (a.text, b.text)
    async with e.connect() as conn:
        rows = (await conn.execute(sa.text("SELECT transaction_id, amount FROM budget_movements WHERE kind='usage' ORDER BY transaction_id"))).all()
        snap_after = (await conn.execute(sa.text("SELECT count(*) FROM budget_close_snapshots"))).scalar_one()
    assert [tuple(r) for r in rows] == [(o, 12_000), (rf, -12_000)]
    assert snap_after == snap
    after = await _rows(e)
    assert after[1] == before[1] and after[2] == before[2]           # 거래·원장 불변
