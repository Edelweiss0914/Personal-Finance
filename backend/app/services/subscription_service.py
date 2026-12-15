from datetime import datetime, timezone
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select
from app.models.subscription import Subscription
from app.schemas.subscription import SubscriptionCreate, SubscriptionUpdate


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_subscription(db: AsyncSession, data: SubscriptionCreate) -> Subscription:
    sub = Subscription(
        name=data.name,
        expected_amount=data.expected_amount,
        recurrence=data.recurrence,
        next_due=data.next_due,
        payment_day=data.payment_day,
        account_id=data.account_id,
        note=data.note,
        active=True,
        created_at=_now(),
    )
    db.add(sub)
    await db.commit()
    await db.refresh(sub)
    return sub


async def list_subscriptions(db: AsyncSession) -> list[Subscription]:
    result = await db.execute(select(Subscription).where(Subscription.active == True))
    return list(result.scalars().all())


async def get_subscription(db: AsyncSession, sub_id: int) -> Subscription | None:
    return await db.get(Subscription, sub_id)


async def update_subscription(db: AsyncSession, sub: Subscription, data: SubscriptionUpdate) -> Subscription:
    for field, value in data.model_dump(exclude_none=True).items():
        setattr(sub, field, value)
    await db.commit()
    await db.refresh(sub)
    return sub


async def link_transaction(db: AsyncSession, sub_id: int, transaction_id: int) -> Subscription:
    """Link an actual transaction to a subscription (clears the pending reservation)."""
    sub = await db.get(Subscription, sub_id)
    sub.linked_transaction_id = transaction_id
    await db.commit()
    await db.refresh(sub)
    return sub
