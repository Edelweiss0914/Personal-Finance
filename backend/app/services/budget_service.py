from datetime import date, datetime, timedelta, timezone
from app.core.business_date import korea_today
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from app.models.budget import (
    BudgetPeriod, BudgetAllocation, BudgetMovement,
    BudgetPeriodStatus, BudgetMovementKind, ProtectionPolicy,
)
from app.schemas.budget import BudgetPeriodCreate, AllocationUpdate, RolloverRequest
from app.services import budget_correction_service as corr


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _today() -> date:
    return korea_today()


def _compute_status(start_date: date, end_date: date) -> BudgetPeriodStatus:
    today = _today()
    if start_date <= today <= end_date:
        return BudgetPeriodStatus.open
    if start_date > today:
        return BudgetPeriodStatus.pending
    return BudgetPeriodStatus.closed


class BudgetNotFound(Exception):
    """Referenced budget period or allocation does not exist (HTTP 404)."""


class BudgetConflict(Exception):
    """Request is inconsistent with existing budget data (HTTP 409)."""


async def create_period(db: AsyncSession, data: BudgetPeriodCreate) -> BudgetPeriod:
    category_ids = [a.category_id for a in data.allocations]
    if len(category_ids) != len(set(category_ids)):
        raise BudgetConflict("Duplicate category in allocations for the same period")
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)
    period = BudgetPeriod(
        start_date=data.start_date,
        end_date=data.end_date,
        status=_compute_status(data.start_date, data.end_date),
        created_at=_now(),
    )
    db.add(period)
    await db.flush()

    for a in data.allocations:
        alloc = BudgetAllocation(
            period_id=period.id,
            category_id=a.category_id,
            allocated=a.allocated,
            carry_in=a.carry_in,
            protection_policy=a.protection_policy,
        )
        db.add(alloc)
        await db.flush()
        # Record initial allocation movement
        db.add(BudgetMovement(
            allocation_id=alloc.id,
            kind=BudgetMovementKind.allocation,
            amount=a.allocated,
            note="initial allocation",
        ))
        if a.carry_in > 0:
            db.add(BudgetMovement(
                allocation_id=alloc.id,
                kind=BudgetMovementKind.carry_in,
                amount=a.carry_in,
                note="carried from previous period",
            ))

    # Existing expenses of this period are linked in the same unit (order-independent usage).
    from app.services.budget_recovery_service import link_new_allocations
    await db.flush()
    await link_new_allocations(db, period)
    await db.commit()
    return await _load_period(db, period.id)


async def _load_period(db: AsyncSession, period_id: int, refresh: bool = True) -> BudgetPeriod:
    """Load a period with allocations; raise BudgetNotFound if it does not exist."""
    period = await _load_period_or_none(db, period_id, refresh)
    if period is None:
        raise BudgetNotFound("예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
    return period


async def _load_period_or_none(db: AsyncSession, period_id: int, refresh: bool = True) -> BudgetPeriod | None:
    # expire_all ensures stale identity-map objects are refreshed on next access
    if refresh:
        db.expire_all()
    result = await db.execute(
        select(BudgetPeriod)
        .where(BudgetPeriod.id == period_id)
        .options(
            selectinload(BudgetPeriod.allocations)
            .selectinload(BudgetAllocation.movements)
        )
    )
    period = result.scalar_one_or_none()
    if period is not None:
        await _annotate(db, [period])
    return period


async def list_periods(db: AsyncSession) -> list[BudgetPeriod]:
    result = await db.execute(
        select(BudgetPeriod)
        .options(
            selectinload(BudgetPeriod.allocations)
            .selectinload(BudgetAllocation.movements)
        )
        .order_by(BudgetPeriod.start_date.desc())
    )
    periods = list(result.scalars().all())
    # Link/eligibility info is computed from the stored rows before the display status is set.
    await _annotate(db, periods)
    # Recompute the displayed status from dates. The objects are detached first so the display
    # value can never be written back over the stored row status.
    for p in periods:
        db.expunge(p)
        p.status = _compute_status(p.start_date, p.end_date)
    # Sort: open first, then pending, then closed; within each group start_date desc
    _order = {BudgetPeriodStatus.open: 0, BudgetPeriodStatus.pending: 1, BudgetPeriodStatus.closed: 2}
    periods.sort(key=lambda p: p.start_date, reverse=True)       # secondary: start_date desc (stable)
    periods.sort(key=lambda p: _order[p.status])                  # primary: status group
    return periods


async def get_period(db: AsyncSession, period_id: int) -> BudgetPeriod | None:
    return await _load_period_or_none(db, period_id)


async def close_period(db: AsyncSession, period_id: int) -> BudgetPeriod:
    """
    Close a budget period and record carry_out movements for carryover allocations.
    Idempotent: calling twice does not double the carry_out.
    Returns the closed period (carry_out amounts can be used to seed the next period).
    """
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)          # before the first state read (PostgreSQL)
    period = await _load_period(db, period_id)

    if period.status == BudgetPeriodStatus.closed:
        # Already closed — idempotent, return as-is
        return period

    carried: dict[int, int] = {}
    for alloc in period.allocations:
        if alloc.protection_policy == ProtectionPolicy.carryover:
            remaining = alloc.remaining
            # Remove any existing carry_out for this allocation (shouldn't exist, but guard)
            existing_carry_out = [
                m for m in alloc.movements
                if m.kind == BudgetMovementKind.carry_out
            ]
            for m in existing_carry_out:
                await db.delete(m)

            if remaining > 0:
                carried[alloc.id] = remaining
                db.add(BudgetMovement(
                    allocation_id=alloc.id,
                    kind=BudgetMovementKind.carry_out,
                    amount=remaining,
                    note="carried to next period",
                ))

    # D027: fix A/C/J/U/S/policy/carry-out of every allocation as the close-time snapshot
    await corr.record_close_snapshots(db, list(period.allocations), carried)
    period.status = BudgetPeriodStatus.closed
    await db.commit()
    return await _load_period(db, period_id)


class UsageNotFound(BudgetNotFound):
    """Referenced allocation or transaction does not exist (HTTP 404)."""


class UsageConflict(BudgetConflict):
    """Usage request is inconsistent with the ledger or an existing link (HTTP 409)."""


async def record_usage(
    db: AsyncSession,
    allocation_id: int,
    transaction_id: int,
    amount: int,
    period_id: int | None = None,
    request_key: str | None = None,
    commit: bool = True,
    allow_partial_refund: bool = False,
) -> BudgetMovement:
    """Link a normal expense to a budget allocation as usage.

    Validates period, allocation, category, source transaction and amount.
    Re-sending an identical request returns the existing movement; any other
    existing usage for the same transaction is a conflict. When the allocation's
    period is already closed the change is handled as a D027 correction (the
    closed original stays untouched; the effect is reflected once or explicitly
    held) in the same commit, and the result is attached as `budget_correction`.
    The ledger is never written. commit=False: flush only (the caller owns the single
    transaction and rolls everything back on any failure).
    """
    from app.models.transaction import Transaction, TransactionKind, TransactionStatus
    from app.services.financial_lock_service import acquire_financial_lock

    await acquire_financial_lock(db)
    fp = corr.fingerprint(op="usage", allocation=allocation_id, tx=transaction_id, amount=amount, period=period_id)
    replay = await corr.find_replay(db, request_key, "usage", fp)
    if replay is not None:
        mv = (await db.execute(
            select(BudgetMovement).where(
                BudgetMovement.transaction_id == transaction_id,
                BudgetMovement.allocation_id == allocation_id,
                BudgetMovement.kind == BudgetMovementKind.usage,
            )
        )).scalars().first()
        if mv is None:
            raise UsageConflict("이 요청 키로 저장한 사용 연결이 이후 바뀌어 같은 결과를 돌려줄 수 없습니다. 목록을 새로 확인하세요.")
        mv.budget_correction = await corr.op_dict(db, replay, replayed=True)
        return mv

    alloc = (await db.execute(
        select(BudgetAllocation).where(BudgetAllocation.id == allocation_id)
    )).scalar_one_or_none()
    if alloc is None:
        raise UsageNotFound("Allocation not found")
    if period_id is not None and alloc.period_id != period_id:
        raise UsageConflict("Allocation does not belong to the given period")
    period = (await db.execute(
        select(BudgetPeriod).where(BudgetPeriod.id == alloc.period_id)
    )).scalar_one()

    tx = (await db.execute(
        select(Transaction).where(Transaction.id == transaction_id)
    )).scalar_one_or_none()
    if tx is None:
        raise UsageNotFound("Transaction not found")
    # allow_partial_refund: only the explicit recovery path (which already verified the refund
    # bundle) may link the GROSS original of a partially refunded expense; the plain API may not.
    # The same internal mode also covers the GROSS original of a FULLY refunded (cancelled) expense whose
    # bundle the scan verified (refund rows sum == amount); an unlinked old cancel is held there, never here.
    allowed = {TransactionStatus.normal} | (
        {TransactionStatus.partial_refund, TransactionStatus.cancelled} if allow_partial_refund else set())
    if tx.kind != TransactionKind.expense or tx.status not in allowed:
        raise UsageConflict("Only a normal expense can be recorded as budget usage")
    if tx.category_id != alloc.category_id:
        raise UsageConflict("Transaction category does not match the allocation")
    if not (period.start_date <= tx.occurred_on <= period.end_date):
        raise UsageConflict("Transaction date is outside the budget period")
    if amount != tx.amount:
        raise UsageConflict("Amount does not match the transaction amount")

    existing = (await db.execute(
        select(BudgetMovement).where(
            BudgetMovement.transaction_id == transaction_id,
            BudgetMovement.kind == BudgetMovementKind.usage,
        )
    )).scalars().all()
    try:
        if existing:
            if len(existing) == 1 and existing[0].allocation_id == allocation_id and existing[0].amount == amount:
                if request_key:       # remember the key so a later resend gets the same answer
                    existing[0].budget_correction = await corr.finish(db, {}, "usage", transaction_id, request_key, fp)
                    await (db.commit() if commit else db.flush())
                return existing[0]
            raise UsageConflict("Transaction is already linked to a budget usage")

        before = await corr.capture(db, transaction_id)
        movement = BudgetMovement(
            allocation_id=allocation_id,
            transaction_id=transaction_id,
            kind=BudgetMovementKind.usage,
            amount=amount,
        )
        db.add(movement)
        await db.flush()
        result = await corr.finish(db, before, "usage", transaction_id, request_key, fp)
        await (db.commit() if commit else db.flush())
    except BaseException:
        if commit:
            await db.rollback()
        raise
    if commit:
        await db.refresh(movement)
    movement.budget_correction = result
    return movement


async def add_allocation(
    db: AsyncSession,
    period_id: int,
    category_id: int,
    allocated: int,
    protection_policy: str = "spendable",
) -> BudgetPeriod:
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)
    if await _load_period_or_none(db, period_id) is None:
        raise BudgetNotFound("예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
    if await _is_confirmed_source(db, period_id):
        raise BudgetConflict("이월을 확정한 기간에는 배정을 추가할 수 없습니다.")
    await _forbid_if_close_record(db, period_id, "배정 추가")
    dup = (await db.execute(
        select(BudgetAllocation.id).where(
            BudgetAllocation.period_id == period_id,
            BudgetAllocation.category_id == category_id,
        )
    )).first()
    if dup is not None:
        raise BudgetConflict("이 기간에 같은 분류의 예산 배정이 이미 있습니다. 기존 배정을 수정하세요.")
    alloc = BudgetAllocation(
        period_id=period_id,
        category_id=category_id,
        allocated=allocated,
        carry_in=0,
        protection_policy=protection_policy,
    )
    db.add(alloc)
    await db.flush()
    db.add(BudgetMovement(
        allocation_id=alloc.id,
        kind=BudgetMovementKind.allocation,
        amount=allocated,
        note="allocation added",
    ))
    await db.flush()
    from app.services.budget_recovery_service import link_new_allocations
    await link_new_allocations(db, (await db.execute(select(BudgetPeriod).where(BudgetPeriod.id == period_id))).scalar_one())
    await db.commit()
    return await _load_period(db, period_id)


async def delete_period(db: AsyncSession, period_id: int) -> None:
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)
    await _forbid_if_linked(db, period_id, "삭제")
    await _forbid_if_close_record(db, period_id, "삭제")
    result = await db.execute(
        select(BudgetPeriod)
        .where(BudgetPeriod.id == period_id)
        .options(selectinload(BudgetPeriod.allocations).selectinload(BudgetAllocation.movements))
    )
    period = result.scalar_one_or_none()
    if period:
        alloc_ids = [a.id for a in period.allocations]
        await corr.forbid_if_history(db, alloc_ids, "삭제")
        await corr.delete_snapshots(db, alloc_ids)
        for alloc in period.allocations:
            for m in alloc.movements:
                await db.delete(m)
            await db.delete(alloc)
        await db.delete(period)
        await db.commit()


async def delete_allocation(db: AsyncSession, allocation_id: int) -> None:
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)
    result = await db.execute(
        select(BudgetAllocation)
        .where(BudgetAllocation.id == allocation_id)
        .options(selectinload(BudgetAllocation.movements))
    )
    alloc = result.scalar_one_or_none()
    if alloc is None:
        raise BudgetNotFound("예산 배정을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.")
    await _forbid_if_linked(db, alloc.period_id, "배정 삭제")
    await _forbid_if_close_record(db, alloc.period_id, "배정 삭제")
    await corr.forbid_if_history(db, [alloc.id], "배정 삭제")
    await corr.delete_snapshots(db, [alloc.id])
    for m in alloc.movements:
        await db.delete(m)
    await db.delete(alloc)
    await db.commit()


async def update_allocation(
    db: AsyncSession,
    allocation_id: int,
    data: AllocationUpdate,
) -> BudgetAllocation:
    from app.services.financial_lock_service import acquire_financial_lock
    await acquire_financial_lock(db)
    result = await db.execute(
        select(BudgetAllocation)
        .where(BudgetAllocation.id == allocation_id)
        .options(selectinload(BudgetAllocation.movements))
    )
    alloc = result.scalar_one_or_none()
    if alloc is None:
        raise BudgetNotFound("Allocation not found")
    if await _is_confirmed_source(db, alloc.period_id):
        raise BudgetConflict("이월을 확정한 기간의 배정은 수정할 수 없습니다. 보낸 이월 기록과 어긋나지 않도록 잠겨 있습니다.")
    await _forbid_if_close_record(db, alloc.period_id, "배정 수정")
    if data.allocated is not None:
        alloc.allocated = data.allocated
    if data.protection_policy is not None:
        alloc.protection_policy = data.protection_policy
    await db.commit()
    result2 = await db.execute(
        select(BudgetAllocation)
        .where(BudgetAllocation.id == allocation_id)
        .options(selectinload(BudgetAllocation.movements))
    )
    return result2.scalar_one()


# ── M3: close a finished salary period and create the next one in a single save ──────────

async def _is_confirmed_source(db: AsyncSession, period_id: int) -> bool:
    return (await db.execute(
        select(BudgetPeriod.id).where(BudgetPeriod.rollover_source_id == period_id)
    )).first() is not None


async def _forbid_if_linked(db: AsyncSession, period_id: int, what: str) -> None:
    """A confirmed roll-over link (either side) cannot be cut by the plain budget API."""
    row = (await db.execute(
        select(BudgetPeriod.rollover_source_id).where(BudgetPeriod.id == period_id)
    )).first()
    if row is None:
        return
    if row[0] is not None or await _is_confirmed_source(db, period_id):
        raise BudgetConflict(
            f"확정된 이월 연결이 있는 기간이라 {what}할 수 없습니다. 연결을 끊거나 이월액을 다시 쓰지 않습니다."
        )


async def _forbid_if_close_record(db: AsyncSession, period_id: int, what: str) -> None:
    """A really closed period (close snapshot or sent carry-out) keeps its original: no allocation
    add/edit/delete and no period delete. Display status alone (a past date) is not close evidence."""
    from app.models.budget import BudgetCloseSnapshot
    from app.services.budget_recovery_service import has_close_evidence
    period = (await db.execute(select(BudgetPeriod).where(BudgetPeriod.id == period_id))).scalar_one_or_none()
    if period is None:
        return
    snap = (await db.execute(
        select(BudgetCloseSnapshot.id).where(
            BudgetCloseSnapshot.period_id == period_id, BudgetCloseSnapshot.source == "close").limit(1)
    )).first()
    if snap is not None or await has_close_evidence(db, period):
        raise BudgetConflict(
            f"마감 기록(마감 당시 스냅샷·보낸 이월)이 있는 기간이라 {what}할 수 없습니다. 마감 원본을 보존합니다."
        )


async def _find_linked_next(db: AsyncSession, source_id: int) -> int | None:
    return (await db.execute(
        select(BudgetPeriod.id).where(BudgetPeriod.rollover_source_id == source_id)
    )).scalar_one_or_none()


def _cycle_end(start: date) -> date:
    """The 9th of the month after `start` (salary cycle: 10th ~ next month's 9th)."""
    year, month = (start.year + 1, 1) if start.month == 12 else (start.year, start.month + 1)
    return date(year, month, 9)


def _overlaps(a_start: date, a_end: date, b: BudgetPeriod) -> bool:
    return a_start <= b.end_date and b.start_date <= a_end


def _rollover_reason(
    source: BudgetPeriod, stored_status: BudgetPeriodStatus, others: list[BudgetPeriod], today: date,
) -> str | None:
    """Why `source` cannot be closed-and-rolled-over now; None when it can."""
    if source.start_date.day != 10 or source.end_date != _cycle_end(source.start_date):
        return "정상 10일~다음 달 9일 급여 주기가 아니라 자동으로 다음 기간을 만들 수 없습니다."
    has_carry_out = any(
        m.kind == BudgetMovementKind.carry_out for a in source.allocations for m in a.movements
    )
    if stored_status == BudgetPeriodStatus.closed or has_carry_out:
        return "이미 마감 기록이 있어 새 이월 연결을 만들 수 없습니다. 기존 마감과 구분할 수 없어 자동으로 바꾸지 않습니다."
    if today <= source.end_date:
        return "아직 급여기간이 끝나지 않았습니다. 종료일 다음 날부터 확정할 수 있습니다."
    if any(o.id != source.id and _overlaps(source.start_date, source.end_date, o) for o in others):
        return "다른 예산 기간과 겹쳐 있어 어느 기간인지 정할 수 없습니다. 기간을 먼저 정리하세요."
    next_start = source.end_date + timedelta(days=1)
    next_end = _cycle_end(next_start)
    if today > next_end:
        return "바로 다음 주기도 이미 지나 건너뛴 주기가 있습니다. 이 기능은 바로 다음 주기만 만듭니다."
    if any(_overlaps(next_start, next_end, o) for o in others if o.id != source.id):
        return "바로 다음 기간이 이미 등록되었거나 겹쳐 있어 새로 연결하지 않습니다."
    return None


async def _annotate(db: AsyncSession, periods: list[BudgetPeriod]) -> None:
    """Attach read-only link/eligibility info (transient attributes, never persisted)."""
    if not periods:
        return
    await corr.annotate_allocations(db, periods)
    others = list((await db.execute(select(BudgetPeriod))).scalars().all())
    next_by_source = {o.rollover_source_id: o.id for o in others if o.rollover_source_id is not None}
    today = _today()
    for p in periods:
        stored = p.status
        p.stored_status = stored
        p.rollover_next_period_id = next_by_source.get(p.id)
        # 이미 다음 기간으로 이월을 확정한 기간만 숨긴다. 이월을 *받은* 기간도 자신이 끝나면 다음
        # 이월을 만들 수 있다(서버 _rollover_reason / rollover_period 와 같은 자격).
        if p.rollover_next_period_id is not None:
            p.rollover_eligible, p.rollover_reason = False, None
            continue
        reason = _rollover_reason(p, stored, others, today)
        p.rollover_eligible, p.rollover_reason = reason is None, reason


async def rollover_period(
    db: AsyncSession, source_id: int, data: RolloverRequest,
) -> tuple[BudgetPeriod, BudgetPeriod, bool]:
    """Close a finished salary period and create the next one with its carry-over, atomically.

    Returns (source, next, replayed). Only positive remaining balances of allocations whose
    policy is carryover move on; general/protected balances and overruns carry 0. Ledger,
    accounts and card debt are not touched. A repeated or concurrent request returns the
    already linked result (unique rollover_source_id); any rejection changes nothing.
    """
    from app.models.category import Category
    from app.services.financial_lock_service import acquire_financial_lock as _lock

    # Lock BEFORE the first state read so the carry-over computed below cannot go stale
    # against a concurrent usage/refund/correction write (PostgreSQL; no-op elsewhere).
    try:
        await _lock(db)
    except BaseException:
        await db.rollback()
        raise
    source = await _load_period(db, source_id)
    linked_id = await _find_linked_next(db, source_id)
    if linked_id is not None:
        return await _load_pair(db, source_id, linked_id, True)

    others = list((await db.execute(select(BudgetPeriod))).scalars().all())
    reason = _rollover_reason(source, source.stored_status, others, _today())
    if reason:
        raise BudgetConflict(reason)
    next_start = source.end_date + timedelta(days=1)
    next_end = _cycle_end(next_start)
    if data.start_date != next_start or data.end_date != next_end:
        raise BudgetConflict(
            f"다음 급여 기간은 {next_start.isoformat()} ~ {next_end.isoformat()} 이어야 합니다."
        )

    cats = [a.category_id for a in data.allocations]
    if len(cats) != len(set(cats)):
        raise BudgetConflict("같은 분류의 배정이 두 번 들어 있습니다.")
    if cats:
        known = set((await db.execute(select(Category.id).where(Category.id.in_(cats)))).scalars().all())
        if known != set(cats):
            raise BudgetNotFound("존재하지 않는 분류가 포함되어 있습니다.")

    carry: dict[int, int] = {
        a.category_id: a.remaining for a in source.allocations
        if a.protection_policy == ProtectionPolicy.carryover and a.remaining > 0
    }
    requested = {a.category_id: a for a in data.allocations}
    for cat_id, amount in carry.items():
        a = requested.get(cat_id)
        if a is None:
            raise BudgetConflict(f"이월할 잔액 {amount:,}원이 있는 분류(#{cat_id})를 다음 배정에서 뺄 수 없습니다.")
        if a.protection_policy != ProtectionPolicy.carryover:
            raise BudgetConflict(f"이월할 잔액 {amount:,}원이 있는 분류(#{cat_id})의 이월 정책을 바꿀 수 없습니다.")
    for a in data.allocations:
        now_carry = carry.get(a.category_id, 0)
        if a.expected_carry_in is not None and a.expected_carry_in != now_carry:
            raise BudgetConflict(
                f"확인한 이월액({a.expected_carry_in:,}원)과 현재 계산({now_carry:,}원)이 달라졌습니다. 다시 확인하세요."
            )

    from app.services.financial_lock_service import acquire_financial_lock
    from app.services.budget_recovery_service import link_new_allocations
    try:
        await acquire_financial_lock(db)
        nxt = BudgetPeriod(
            start_date=next_start, end_date=next_end,
            status=_compute_status(next_start, next_end), created_at=_now(),
            rollover_source_id=source.id,
        )
        db.add(nxt)
        await db.flush()   # the unique link rejects a concurrent second set here
        for a in data.allocations:
            carry_in = carry.get(a.category_id, 0)
            alloc = BudgetAllocation(
                period_id=nxt.id, category_id=a.category_id, allocated=a.allocated,
                carry_in=carry_in, protection_policy=a.protection_policy,
            )
            db.add(alloc)
            await db.flush()
            db.add(BudgetMovement(
                allocation_id=alloc.id, kind=BudgetMovementKind.allocation,
                amount=a.allocated, note="initial allocation",
            ))
            if carry_in > 0:
                db.add(BudgetMovement(
                    allocation_id=alloc.id, kind=BudgetMovementKind.carry_in,
                    amount=carry_in, note="carried from previous period",
                ))
        for alloc in source.allocations:
            if alloc.category_id in carry:
                db.add(BudgetMovement(
                    allocation_id=alloc.id, kind=BudgetMovementKind.carry_out,
                    amount=carry[alloc.category_id], note="carried to next period",
                ))
        await corr.record_close_snapshots(
            db, list(source.allocations), {a.id: carry.get(a.category_id, 0) for a in source.allocations})
        source.status = BudgetPeriodStatus.closed
        await db.flush()
        await link_new_allocations(db, nxt)
        await db.commit()
        next_id = nxt.id
    except IntegrityError:
        await db.rollback()
        linked_id = await _find_linked_next(db, source_id)
        if linked_id is None:
            raise BudgetConflict("동시에 다른 요청이 같은 기간을 등록해 저장하지 못했습니다. 목록을 새로 확인하세요.")
        return await _load_pair(db, source_id, linked_id, True)
    except Exception:
        await db.rollback()
        raise
    return await _load_pair(db, source_id, next_id, False)


async def _load_pair(
    db: AsyncSession, source_id: int, next_id: int, replayed: bool,
) -> tuple[BudgetPeriod, BudgetPeriod, bool]:
    """Load both periods fresh without one load expiring the other."""
    source = await _load_period(db, source_id)
    return source, await _load_period(db, next_id, refresh=False), replayed
