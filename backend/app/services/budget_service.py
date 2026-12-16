from datetime import date, datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from app.models.budget import (
    BudgetPeriod, BudgetAllocation, BudgetMovement,
    BudgetPeriodStatus, BudgetMovementKind, ProtectionPolicy,
)
from app.schemas.budget import BudgetPeriodCreate, AllocationUpdate


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _compute_status(start_date: date, end_date: date) -> BudgetPeriodStatus:
    today = date.today()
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

    await db.commit()
    return await _load_period(db, period.id)


async def _load_period(db: AsyncSession, period_id: int) -> BudgetPeriod:
    """Load a period with allocations; raise BudgetNotFound if it does not exist."""
    period = await _load_period_or_none(db, period_id)
    if period is None:
        raise BudgetNotFound("예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
    return period


async def _load_period_or_none(db: AsyncSession, period_id: int) -> BudgetPeriod | None:
    # expire_all ensures stale identity-map objects are refreshed on next access
    db.expire_all()
    result = await db.execute(
        select(BudgetPeriod)
        .where(BudgetPeriod.id == period_id)
        .options(
            selectinload(BudgetPeriod.allocations)
            .selectinload(BudgetAllocation.movements)
        )
    )
    return result.scalar_one_or_none()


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
    # Recompute status from dates
    for p in periods:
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
    period = await _load_period(db, period_id)

    if period.status == BudgetPeriodStatus.closed:
        # Already closed — idempotent, return as-is
        return period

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
                db.add(BudgetMovement(
                    allocation_id=alloc.id,
                    kind=BudgetMovementKind.carry_out,
                    amount=remaining,
                    note="carried to next period",
                ))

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
) -> BudgetMovement:
    """Link a normal expense to a budget allocation as usage.

    Validates period, allocation, category, source transaction and amount.
    Re-sending an identical request returns the existing movement; any other
    existing usage for the same transaction is a conflict.
    """
    from app.models.transaction import Transaction, TransactionKind, TransactionStatus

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
    if tx.kind != TransactionKind.expense or tx.status != TransactionStatus.normal:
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
    if existing:
        if len(existing) == 1 and existing[0].allocation_id == allocation_id and existing[0].amount == amount:
            return existing[0]
        raise UsageConflict("Transaction is already linked to a budget usage")

    movement = BudgetMovement(
        allocation_id=allocation_id,
        transaction_id=transaction_id,
        kind=BudgetMovementKind.usage,
        amount=amount,
    )
    db.add(movement)
    await db.commit()
    await db.refresh(movement)
    return movement


async def add_allocation(
    db: AsyncSession,
    period_id: int,
    category_id: int,
    allocated: int,
    protection_policy: str = "spendable",
) -> BudgetPeriod:
    if await _load_period_or_none(db, period_id) is None:
        raise BudgetNotFound("예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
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
    await db.commit()
    return await _load_period(db, period_id)


async def delete_period(db: AsyncSession, period_id: int) -> None:
    result = await db.execute(
        select(BudgetPeriod)
        .where(BudgetPeriod.id == period_id)
        .options(selectinload(BudgetPeriod.allocations).selectinload(BudgetAllocation.movements))
    )
    period = result.scalar_one_or_none()
    if period:
        for alloc in period.allocations:
            for m in alloc.movements:
                await db.delete(m)
            await db.delete(alloc)
        await db.delete(period)
        await db.commit()


async def delete_allocation(db: AsyncSession, allocation_id: int) -> None:
    result = await db.execute(
        select(BudgetAllocation)
        .where(BudgetAllocation.id == allocation_id)
        .options(selectinload(BudgetAllocation.movements))
    )
    alloc = result.scalar_one_or_none()
    if alloc is None:
        raise BudgetNotFound("예산 배정을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.")
    for m in alloc.movements:
        await db.delete(m)
    await db.delete(alloc)
    await db.commit()


async def update_allocation(
    db: AsyncSession,
    allocation_id: int,
    data: AllocationUpdate,
) -> BudgetAllocation:
    result = await db.execute(
        select(BudgetAllocation)
        .where(BudgetAllocation.id == allocation_id)
        .options(selectinload(BudgetAllocation.movements))
    )
    alloc = result.scalar_one_or_none()
    if alloc is None:
        raise BudgetNotFound("Allocation not found")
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
