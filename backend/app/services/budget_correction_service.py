"""D027: corrections of a closed budget period's usage, kept apart from the closed originals.

A closed period's snapshot, carry-out and the next period's carry-in movements are never rewritten.
When usage in a closed period changes (transaction create / edit / delete, or a late usage link),
the effect is computed from live data along the confirmed roll-over chain (same category) and the
net difference is reflected once in the single open period that contains today, as an appended
correction entry (allocation.correction_total). If that cannot be decided without guessing, the
transaction is still saved and the budget effect is recorded as an explicit hold that the user can
re-check later. The ledger, accounts and card debt are never touched here.

Per chain period k:  S'_k = A_k + C'_k - U_k(now);  C'_(k+1) = max(S'_k, 0) for a carry-over policy,
else 0.  For the open target T:  J*_T = C'_T - C_T (original),  net = J*_T - J_T(already reflected).
The sum is state based, so a repeated or reversed correction can never be applied twice.
"""
import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.budget import (
    BudgetAllocation, BudgetCloseSnapshot, BudgetCorrectionEntry, BudgetCorrectionEvent,
    BudgetCorrectionOperation, BudgetMovement, BudgetMovementKind, BudgetPeriod, BudgetPeriodStatus,
    ProtectionPolicy,
)

HOLD_MESSAGES = {
    "no_current_period": "오늘 날짜가 속한 예산 기간이 없어 현재 기간에 반영하지 못했습니다. 거래는 저장되었습니다. 기간을 등록한 뒤 ‘미반영 차액 다시 확인’을 하세요.",
    "overlapping_periods": "오늘 날짜가 여러 예산 기간에 걸쳐 있어 어느 기간에 반영할지 정할 수 없습니다. 거래는 저장되었습니다. 기간을 정리한 뒤 ‘미반영 차액 다시 확인’을 하세요.",
    "current_period_closed": "오늘 날짜가 속한 예산 기간이 이미 마감되어 반영하지 않았습니다. 거래는 저장되었습니다.",
    "chain_end_not_current": "확정 이월이 이어지는 마지막 기간이 오늘의 현재 기간이 아니라서 반영하지 않았습니다. 거래는 저장되었습니다.",
    "no_link": "이 마감 기간에서 이어지는 확정 이월 연결이 없어 차액을 어느 기간에도 반영하지 않았습니다. 거래는 저장되었습니다.",
    "legacy_unverified": "기존 마감 기록이 현재 계산과 맞지 않거나 근거가 없어 과거를 추정하지 않고 반영을 보류했습니다. 거래는 저장되었습니다.",
    "link_mismatch": "보낸 이월과 받은 이월 기록이 서로 맞지 않아 반영을 보류했습니다. 거래는 저장되었습니다.",
    "next_allocation_missing": "이월을 받는 다음 기간에 같은 분류의 예산 배정이 없어 반영을 보류했습니다. 배정을 임의로 만들지 않습니다. 거래는 저장되었습니다.",
    "next_allocation_duplicate": "이월을 받는 다음 기간에 같은 분류의 예산 배정이 중복되어 반영을 보류했습니다. 거래는 저장되었습니다.",
    "target_allocation_missing": "현재 기간에 같은 분류의 예산 배정이 없어 반영을 보류했습니다. 배정을 임의로 만들지 않습니다. 거래는 저장되었습니다.",
    "target_allocation_duplicate": "현재 기간에 같은 분류의 예산 배정이 중복되어 반영을 보류했습니다. 거래는 저장되었습니다.",
    "policy_mismatch": "이월을 받는 배정이 이월 정책이 아니라서 양수 이월을 새로 만들지 않고 반영을 보류했습니다. 거래는 저장되었습니다.",
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _today():
    """The business 'today' used by the budget service (one value per request)."""
    from app.services import budget_service
    return budget_service.date.today()


def _conflict(msg: str):
    from app.services.budget_service import BudgetConflict
    return BudgetConflict(msg)


def fingerprint(**fields) -> str:
    raw = json.dumps(fields, sort_keys=True, default=str, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


# ── small queries ────────────────────────────────────────────────────────────────────────────

async def _usage(db: AsyncSession, alloc_id: int) -> int:
    return int((await db.execute(
        select(func.coalesce(func.sum(BudgetMovement.amount), 0)).where(
            BudgetMovement.allocation_id == alloc_id, BudgetMovement.kind == BudgetMovementKind.usage)
    )).scalar() or 0)


async def _move_sum(db: AsyncSession, alloc_id: int, kind: BudgetMovementKind) -> int:
    return int((await db.execute(
        select(func.coalesce(func.sum(BudgetMovement.amount), 0)).where(
            BudgetMovement.allocation_id == alloc_id, BudgetMovement.kind == kind)
    )).scalar() or 0)


async def _allocs(db: AsyncSession, period_id: int, category_id: int) -> list[BudgetAllocation]:
    return list((await db.execute(
        select(BudgetAllocation).where(
            BudgetAllocation.period_id == period_id, BudgetAllocation.category_id == category_id
        ).order_by(BudgetAllocation.id)
    )).scalars().all())


async def _snapshot(db: AsyncSession, alloc_id: int) -> BudgetCloseSnapshot | None:
    return (await db.execute(
        select(BudgetCloseSnapshot).where(BudgetCloseSnapshot.allocation_id == alloc_id)
    )).scalar_one_or_none()


async def _next_period(db: AsyncSession, period_id: int) -> BudgetPeriod | None:
    return (await db.execute(
        select(BudgetPeriod).where(BudgetPeriod.rollover_source_id == period_id)
    )).scalar_one_or_none()


async def usage_by_tx(db: AsyncSession, tx_id: int | None) -> dict[int, int]:
    """allocation id -> usage amount this transaction currently contributes."""
    if tx_id is None:
        return {}
    rows = (await db.execute(
        select(BudgetMovement.allocation_id, func.coalesce(func.sum(BudgetMovement.amount), 0))
        .where(BudgetMovement.transaction_id == tx_id, BudgetMovement.kind == BudgetMovementKind.usage)
        .group_by(BudgetMovement.allocation_id)
    )).all()
    return {int(a): int(s) for a, s in rows}


async def capture(db: AsyncSession, tx_id: int | None) -> dict[int, int]:
    """Before-state: total usage U of every allocation this transaction is linked to right now."""
    return {a: await _usage(db, a) for a in await usage_by_tx(db, tx_id)}


# ── receipts / replay ────────────────────────────────────────────────────────────────────────

async def find_replay(db: AsyncSession, key: str | None, operation: str, fp: str) -> BudgetCorrectionOperation | None:
    """Same key + same operation/target/input → the original receipt; same key + anything else → 409."""
    if not key:
        return None
    op = (await db.execute(
        select(BudgetCorrectionOperation).where(BudgetCorrectionOperation.request_key == key)
    )).scalar_one_or_none()
    if op is None:
        return None
    if op.operation != operation or op.fingerprint != fp:
        raise _conflict("같은 요청 키로 다른 내용의 요청이 이미 처리되었습니다. 새 요청에는 새 키를 사용하세요. 아무것도 저장하지 않았습니다.")
    return op


def event_dict(e: BudgetCorrectionEvent, op: BudgetCorrectionOperation) -> dict:
    return {
        "id": e.id, "operation_id": e.operation_id, "operation": op.operation, "request_key": op.request_key,
        "transaction_id": e.transaction_id, "period_id": e.period_id, "allocation_id": e.allocation_id,
        "category_id": e.category_id, "usage_before": e.usage_before, "usage_after": e.usage_after,
        "delta_usage": e.usage_after - e.usage_before, "status": e.status, "hold_reason": e.hold_reason,
        "message": e.message, "balance_at_close": e.balance_at_close, "carry_out_at_close": e.carry_out_at_close,
        "corrected_balance": e.corrected_balance, "corrected_carry_out": e.corrected_carry_out,
        "target_period_id": e.target_period_id, "target_allocation_id": e.target_allocation_id,
        "applied_amount": e.applied_amount, "resolved_at": e.resolved_at,
        "resolved_by_event_id": e.resolved_by_event_id, "created_at": e.created_at,
    }


async def op_dict(db: AsyncSession, op: BudgetCorrectionOperation, replayed: bool = False) -> dict:
    events = (await db.execute(
        select(BudgetCorrectionEvent).where(BudgetCorrectionEvent.operation_id == op.id)
        .order_by(BudgetCorrectionEvent.id)
    )).scalars().all()
    return {
        "operation_id": op.id, "operation": op.operation, "request_key": op.request_key,
        "transaction_id": op.transaction_id, "replayed": replayed, "created_at": op.created_at,
        "events": [event_dict(e, op) for e in events],
    }


async def get_operation(db: AsyncSession, request_key: str) -> dict | None:
    op = (await db.execute(
        select(BudgetCorrectionOperation).where(BudgetCorrectionOperation.request_key == request_key)
    )).scalar_one_or_none()
    return None if op is None else await op_dict(db, op, replayed=False)


async def list_events(
    db: AsyncSession, request_key: str | None = None, transaction_id: int | None = None,
    period_id: int | None = None, status: str | None = None, limit: int = 200,
) -> list[dict]:
    q = select(BudgetCorrectionEvent, BudgetCorrectionOperation).join(
        BudgetCorrectionOperation, BudgetCorrectionOperation.id == BudgetCorrectionEvent.operation_id)
    if request_key:
        q = q.where(BudgetCorrectionOperation.request_key == request_key)
    if transaction_id is not None:
        q = q.where(BudgetCorrectionEvent.transaction_id == transaction_id)
    if period_id is not None:
        q = q.where((BudgetCorrectionEvent.period_id == period_id) | (BudgetCorrectionEvent.target_period_id == period_id))
    if status == "held":
        q = q.where(BudgetCorrectionEvent.status == "held", BudgetCorrectionEvent.resolved_at.is_(None))
    elif status:
        q = q.where(BudgetCorrectionEvent.status == status)
    q = q.order_by(BudgetCorrectionEvent.id.desc()).limit(max(1, min(limit, 1000)))
    return [event_dict(e, o) for e, o in (await db.execute(q)).all()]


# ── evaluation along the confirmed roll-over chain ────────────────────────────────────────────

@dataclass
class Outcome:
    ok: bool = False
    reason: str | None = None
    detail: str | None = None
    balance_at_close: int | None = None
    carry_out_at_close: int | None = None
    corrected_balance: int | None = None
    corrected_carry_out: int | None = None
    target_period: BudgetPeriod | None = None
    target_alloc: BudgetAllocation | None = None
    net: int = 0
    chain_alloc_ids: list[int] = field(default_factory=list)


def _hold(out: Outcome, reason: str, detail: str | None = None) -> Outcome:
    out.ok, out.reason, out.detail = False, reason, detail
    return out


async def _earliest_ref(db: AsyncSession, alloc_id: int, fallback: int) -> int:
    """Pre-correction usage of an allocation that has no snapshot: what it was before the first
    recorded correction (later changes all went through events), else the given fallback."""
    row = (await db.execute(
        select(BudgetCorrectionEvent.usage_before).where(BudgetCorrectionEvent.allocation_id == alloc_id)
        .order_by(BudgetCorrectionEvent.id).limit(1)
    )).first()
    return int(row[0]) if row else fallback


async def _find_root(db: AsyncSession, origin: BudgetAllocation) -> tuple[BudgetPeriod, BudgetAllocation]:
    cur_p = await db.get(BudgetPeriod, origin.period_id)
    cur_a, seen = origin, {cur_p.id}
    while cur_p.rollover_source_id is not None:
        prev = await db.get(BudgetPeriod, cur_p.rollover_source_id)
        if prev is None or prev.id in seen or prev.status != BudgetPeriodStatus.closed:
            break
        prev_allocs = await _allocs(db, prev.id, origin.category_id)
        if len(prev_allocs) != 1:
            break
        cur_p, cur_a = prev, prev_allocs[0]
        seen.add(prev.id)
    return cur_p, cur_a


async def _verify_legacy(db: AsyncSession, a: BudgetAllocation, u_ref: int) -> tuple[bool, str, int, int]:
    """A closed allocation with no snapshot is trusted only if its recorded carry-out/carry-in
    movements equal what the formula gives for the pre-correction usage. Nothing is inferred."""
    s = a.allocated + a.carry_in + (a.correction_total or 0) - u_ref
    expected = max(s, 0) if a.protection_policy == ProtectionPolicy.carryover else 0
    actual = await _move_sum(db, a.id, BudgetMovementKind.carry_out)
    if actual != expected:
        return False, f"기록된 보낸 이월 {actual:,}원이 계산값 {expected:,}원과 다릅니다.", s, expected
    ci = await _move_sum(db, a.id, BudgetMovementKind.carry_in)
    if ci != a.carry_in:
        return False, f"받은 이월 기록 {ci:,}원이 배정의 이월 {a.carry_in:,}원과 다릅니다.", s, expected
    return True, "", s, expected


async def evaluate(db: AsyncSession, origin: BudgetAllocation, today, u_before: int) -> Outcome:
    """Walk the chain of the origin's category from its first contiguous period to the open end and
    compute the corrected balance/carry and the net amount to reflect. Never writes except verified
    baseline snapshots of older closed periods."""
    cat = origin.category_id
    out = Outcome()
    p, a = await _find_root(db, origin)
    snap0 = await _snapshot(db, a.id)
    eff = (snap0.carry_in + snap0.correction_total) if snap0 else a.carry_in + (a.correction_total or 0)
    visited: set[int] = set()
    while True:
        if p.id in visited or len(visited) > 240:
            return _hold(out, "link_mismatch", "이월 연결이 순환합니다.")
        visited.add(p.id)
        out.chain_alloc_ids.append(a.id)
        is_origin = a.id == origin.id
        u_now = await _usage(db, a.id)
        snap = await _snapshot(db, a.id)
        if snap is None:
            u_ref = await _earliest_ref(db, a.id, u_before if is_origin else u_now)
            ok, why, s0, carry0 = await _verify_legacy(db, a, u_ref)
            if not ok:
                return _hold(out, "legacy_unverified", why)
            snap = BudgetCloseSnapshot(
                allocation_id=a.id, period_id=p.id, category_id=cat, allocated=a.allocated, carry_in=a.carry_in,
                correction_total=a.correction_total or 0, usage=u_ref, balance=s0,
                protection_policy=a.protection_policy.value, carry_out=carry0, source="baseline", created_at=_now(),
            )
            db.add(snap)                                   # '정정 개시 기준'; never shown as a close snapshot
            await db.flush()
        s0, carry0 = snap.balance, snap.carry_out
        s_new = snap.allocated + eff - u_now
        # 마감 당시 정책(스냅샷)으로 평가한다. 지금 편집 가능한 배정 정책은 과거 계산에 쓰지 않는다.
        policy = ProtectionPolicy(snap.protection_policy)
        carry_new = max(s_new, 0) if policy == ProtectionPolicy.carryover else 0
        if is_origin:
            out.balance_at_close, out.carry_out_at_close = s0, carry0
            out.corrected_balance, out.corrected_carry_out = s_new, carry_new
        nxt = await _next_period(db, p.id)
        if nxt is None:
            if carry_new == carry0:
                out.ok = True
                return out
            return _hold(out, "no_link")
        nallocs = await _allocs(db, nxt.id, cat)
        if len(nallocs) != 1:
            if carry0 == 0 and carry_new == 0:
                out.ok = True
                return out
            return _hold(out, "next_allocation_missing" if not nallocs else "next_allocation_duplicate")
        na = nallocs[0]
        if na.carry_in != carry0 or await _move_sum(db, na.id, BudgetMovementKind.carry_in) != na.carry_in:
            return _hold(out, "link_mismatch", f"보낸 이월 {carry0:,}원과 받은 이월 {na.carry_in:,}원이 맞지 않습니다.")
        if nxt.status == BudgetPeriodStatus.closed:
            na_snap = await _snapshot(db, na.id)
            na_policy = ProtectionPolicy(na_snap.protection_policy) if na_snap is not None else na.protection_policy
            if na_policy != ProtectionPolicy.carryover and carry_new > 0:
                return _hold(out, "policy_mismatch")
            p, a, eff = nxt, na, carry_new
            continue
        # open end of the chain: the target
        out.target_period, out.target_alloc = nxt, na
        j_star = carry_new - na.carry_in
        out.net = j_star - (na.correction_total or 0)
        if out.net == 0:
            out.ok = True
            return out
        current = list((await db.execute(
            select(BudgetPeriod).where(BudgetPeriod.start_date <= today, BudgetPeriod.end_date >= today)
        )).scalars().all())
        if not current:
            return _hold(out, "no_current_period")
        if len(current) > 1:
            return _hold(out, "overlapping_periods")
        if current[0].status == BudgetPeriodStatus.closed:
            return _hold(out, "current_period_closed")
        if current[0].id != nxt.id:
            return _hold(out, "chain_end_not_current")
        if na.protection_policy != ProtectionPolicy.carryover and carry_new > 0:
            return _hold(out, "policy_mismatch")
        out.ok = True
        return out


# ── applying an outcome ───────────────────────────────────────────────────────────────────────

async def _settle(db: AsyncSession, ev: BudgetCorrectionEvent, out: Outcome) -> None:
    ev.balance_at_close, ev.carry_out_at_close = out.balance_at_close, out.carry_out_at_close
    ev.corrected_balance, ev.corrected_carry_out = out.corrected_balance, out.corrected_carry_out
    # target ids name where the amount was reflected; a held event reflects nowhere
    reflected = out.ok and out.net != 0
    ev.target_period_id = out.target_period.id if (reflected and out.target_period) else None
    ev.target_allocation_id = out.target_alloc.id if (reflected and out.target_alloc) else None
    if not out.ok:
        ev.status, ev.hold_reason = "held", out.reason
        ev.message = HOLD_MESSAGES.get(out.reason or "", "반영을 보류했습니다. 거래는 저장되었습니다.")
        if out.detail:
            ev.message = f"{ev.message} ({out.detail})"[:300]
        ev.applied_amount = 0
        return
    ev.hold_reason = None
    ev.message = None
    if out.net != 0 and out.target_alloc is not None:
        db.add(BudgetCorrectionEntry(event_id=ev.id, allocation_id=out.target_alloc.id, amount=out.net, created_at=_now()))
        out.target_alloc.correction_total = (out.target_alloc.correction_total or 0) + out.net
        ev.status, ev.applied_amount = "applied", out.net
    else:
        ev.status, ev.applied_amount = "no_carry_effect", 0
    # Earlier unresolved holds of the same chain are covered by this state-based evaluation.
    if out.chain_alloc_ids:
        earlier = (await db.execute(
            select(BudgetCorrectionEvent).where(
                BudgetCorrectionEvent.status == "held", BudgetCorrectionEvent.resolved_at.is_(None),
                BudgetCorrectionEvent.id != ev.id, BudgetCorrectionEvent.category_id == ev.category_id,
                BudgetCorrectionEvent.allocation_id.in_(out.chain_alloc_ids))
        )).scalars().all()
        for old in earlier:
            old.status = "applied" if out.net != 0 else "no_carry_effect"
            old.applied_amount, old.hold_reason = 0, None
            old.message = "이후 정정과 함께 다시 계산되어 반영 여부가 정리되었습니다."
            old.resolved_at, old.resolved_by_event_id = _now(), ev.id


async def _process_alloc(
    db: AsyncSession, op: BudgetCorrectionOperation, today, tx_id: int | None, alloc_id: int,
    u_before: int, u_after: int,
) -> BudgetCorrectionEvent | None:
    alloc = await db.get(BudgetAllocation, alloc_id)
    period = await db.get(BudgetPeriod, alloc.period_id) if alloc is not None else None
    if alloc is None or period is None or period.status != BudgetPeriodStatus.closed:
        return None                      # an unclosed period just shows the new usage; its close picks it up
    ev = BudgetCorrectionEvent(
        operation_id=op.id, transaction_id=tx_id, period_id=period.id, allocation_id=alloc.id,
        category_id=alloc.category_id, usage_before=u_before, usage_after=u_after, status="held",
        applied_amount=0, created_at=_now(),
    )
    db.add(ev)
    await db.flush()
    out = await evaluate(db, alloc, today, u_before)
    await _settle(db, ev, out)
    await db.flush()
    return ev


async def finish(
    db: AsyncSession, before: dict[int, int], operation: str, tx_id: int | None, key: str | None, fp: str,
) -> dict | None:
    """After the transaction/usage rows are changed: compute each affected allocation's real usage
    change and record corrections. Nothing is committed here; the caller commits once."""
    after_tx = await usage_by_tx(db, tx_id)
    ids = sorted(set(before) | set(after_tx))
    changed: list[tuple[int, int, int]] = []
    for a in ids:
        u_after = await _usage(db, a)
        u_before = before[a] if a in before else u_after - after_tx.get(a, 0)
        if u_after != u_before:
            changed.append((a, u_before, u_after))
    if not changed and not key:
        return None
    op = BudgetCorrectionOperation(
        request_key=key, operation=operation, transaction_id=tx_id, fingerprint=fp, created_at=_now())
    db.add(op)
    await db.flush()
    today = _today()
    for a, ub, ua in changed:
        await _process_alloc(db, op, today, tx_id, a, ub, ua)
    result = await op_dict(db, op, replayed=False)
    return result if (result["events"] or key) else None


async def recheck(db: AsyncSession, event_ids: list[int] | None) -> dict:
    """Re-evaluate unresolved held events against the current data and reflect once in the current
    period when now possible. Safe to repeat: the sum is state based."""
    # Same shared lock as every other financial writer, taken before the first state read, so two
    # concurrent rechecks cannot both settle the same hold (PostgreSQL; no-op on SQLite).
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)
    q = select(BudgetCorrectionEvent).where(
        BudgetCorrectionEvent.status == "held", BudgetCorrectionEvent.resolved_at.is_(None))
    if event_ids is not None:
        q = q.where(BudgetCorrectionEvent.id.in_(event_ids))
    held_ids = [e.id for e in (await db.execute(q.order_by(BudgetCorrectionEvent.id))).scalars().all()]
    today = _today()
    checked = applied = still = 0
    touched: list[int] = []
    for eid in held_ids:
        ev = await db.get(BudgetCorrectionEvent, eid)
        if ev.status != "held" or ev.resolved_at is not None:
            continue                                   # already covered by an earlier event of this chain
        checked += 1
        alloc = await db.get(BudgetAllocation, ev.allocation_id)
        out = await evaluate(db, alloc, today, ev.usage_before)
        await _settle(db, ev, out)
        if out.ok:
            ev.resolved_at = _now()
            applied += 1
        else:
            still += 1
        touched.append(eid)
        await db.flush()
    events = []
    for eid in touched:
        e = await db.get(BudgetCorrectionEvent, eid)
        op = await db.get(BudgetCorrectionOperation, e.operation_id)
        events.append(event_dict(e, op))
    return {"checked": checked, "applied": applied, "still_held": still, "events": events}


# ── close snapshots, display annotation, deletion guard ───────────────────────────────────────

async def record_close_snapshots(db: AsyncSession, allocations: list[BudgetAllocation], carry_out: dict[int, int]) -> None:
    """Fix A/C/J/U/S/policy/carry-out of every allocation of a period being closed (once each)."""
    for a in allocations:
        if await _snapshot(db, a.id) is not None:
            continue
        db.add(BudgetCloseSnapshot(
            allocation_id=a.id, period_id=a.period_id, category_id=a.category_id, allocated=a.allocated,
            carry_in=a.carry_in, correction_total=a.correction_total or 0, usage=a.recognized_expense,
            balance=a.balance, protection_policy=a.protection_policy.value,
            carry_out=carry_out.get(a.id, 0), source="close", created_at=_now(),
        ))


async def annotate_allocations(db: AsyncSession, periods: list[BudgetPeriod]) -> None:
    """Attach read-only display info (transient attributes, never persisted)."""
    ids = [a.id for p in periods for a in p.allocations]
    snaps: dict[int, BudgetCloseSnapshot] = {}
    held: dict[int, int] = {}
    if ids:
        for s in (await db.execute(select(BudgetCloseSnapshot).where(BudgetCloseSnapshot.allocation_id.in_(ids)))).scalars():
            snaps[s.allocation_id] = s
        for aid, n in (await db.execute(
            select(BudgetCorrectionEvent.allocation_id, func.count()).where(
                BudgetCorrectionEvent.allocation_id.in_(ids), BudgetCorrectionEvent.status == "held",
                BudgetCorrectionEvent.resolved_at.is_(None)).group_by(BudgetCorrectionEvent.allocation_id)
        )).all():
            held[aid] = int(n)
    for p in periods:
        for a in p.allocations:
            a.close_snapshot = snaps.get(a.id)
            a.held_correction_count = held.get(a.id, 0)


async def forbid_if_history(db: AsyncSession, allocation_ids: list[int], what: str) -> None:
    """Deleting an allocation that has correction history would lose it; refuse (nothing changes)."""
    if not allocation_ids:
        return
    used = (await db.execute(
        select(BudgetCorrectionEvent.id).where(
            BudgetCorrectionEvent.allocation_id.in_(allocation_ids)
            | BudgetCorrectionEvent.target_allocation_id.in_(allocation_ids)).limit(1)
    )).first() or (await db.execute(
        select(BudgetCorrectionEntry.id).where(BudgetCorrectionEntry.allocation_id.in_(allocation_ids)).limit(1)
    )).first()
    if used is not None:
        raise _conflict(f"마감 후 정정 이력이 있는 예산이라 {what}할 수 없습니다. 정정 근거를 잃지 않도록 보존합니다.")


async def delete_snapshots(db: AsyncSession, allocation_ids: list[int]) -> None:
    if allocation_ids:
        await db.execute(delete(BudgetCloseSnapshot).where(BudgetCloseSnapshot.allocation_id.in_(allocation_ids)))
