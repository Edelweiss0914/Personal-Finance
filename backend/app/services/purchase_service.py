from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from app.models.purchase import PurchaseGoal, PurchaseGoalStatus
from app.schemas.purchase import PurchaseGoalCreate, PurchaseGoalUpdate, PurchaseSimulateRequest, PurchaseSimulateResult


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_goal(db: AsyncSession, data: PurchaseGoalCreate) -> PurchaseGoal:
    goal = PurchaseGoal(
        name=data.name,
        price=data.price,
        priority=data.priority,
        target_date=data.target_date,
        note=data.note,
        status=PurchaseGoalStatus.wishlist,
        created_at=_now(),
    )
    db.add(goal)
    await db.commit()
    await db.refresh(goal)
    return goal


async def list_goals(db: AsyncSession) -> list[PurchaseGoal]:
    result = await db.execute(
        select(PurchaseGoal)
        .where(PurchaseGoal.status.notin_([PurchaseGoalStatus.cancelled]))
        .order_by(PurchaseGoal.priority.asc(), PurchaseGoal.created_at.asc())
    )
    return list(result.scalars().all())


async def get_goal(db: AsyncSession, goal_id: int) -> PurchaseGoal | None:
    return await db.get(PurchaseGoal, goal_id)


async def update_goal(db: AsyncSession, goal: PurchaseGoal, data: PurchaseGoalUpdate) -> PurchaseGoal:
    update = data.model_dump(exclude_none=True)
    if 'target_date' in data.model_fields_set:
        update['target_date'] = data.target_date
    for field, value in update.items():
        setattr(goal, field, value)
    await db.commit()
    await db.refresh(goal)
    return goal


def simulate(req: PurchaseSimulateRequest) -> PurchaseSimulateResult:
    """Pure calculation — no DB needed."""
    after_purchase = req.available_allowance - req.purchase_price
    after_reserve = after_purchase - req.reserve_daily
    deficit = max(0, req.purchase_price - req.available_allowance)
    return PurchaseSimulateResult(
        purchase_price=req.purchase_price,
        available_allowance=req.available_allowance,
        reserve_daily=req.reserve_daily,
        after_purchase=after_purchase,
        余_after_reserve=after_reserve,
        can_purchase=after_purchase >= 0,
        deficit=deficit,
        savings_touched=False,
    )
