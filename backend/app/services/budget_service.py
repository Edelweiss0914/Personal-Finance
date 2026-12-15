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


async def create_period(db: AsyncSession, data: BudgetPeriodCreate) -> BudgetPeriod:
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
    return result.scalar_one()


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
    return await _load_period(db, period_id)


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


async def record_usage(
    db: AsyncSession,
    allocation_id: int,
    transaction_id: int,
    amount: int,
) -> BudgetMovement:
    """Link a transaction to a budget allocation as usage."""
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
    if alloc:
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
    alloc = result.scalar_one()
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
