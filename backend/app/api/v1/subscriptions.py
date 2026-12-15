from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.subscription import SubscriptionCreate, SubscriptionRead, SubscriptionUpdate
from app.services import subscription_service

router = APIRouter(prefix="/subscriptions", tags=["subscriptions"])


@router.get("", response_model=list[SubscriptionRead])
async def list_subscriptions(db: AsyncSession = Depends(get_db)):
    return await subscription_service.list_subscriptions(db)


@router.post("", response_model=SubscriptionRead, status_code=201)
async def create_subscription(data: SubscriptionCreate, db: AsyncSession = Depends(get_db)):
    return await subscription_service.create_subscription(db, data)


@router.patch("/{sub_id}", response_model=SubscriptionRead)
async def update_subscription(sub_id: int, data: SubscriptionUpdate, db: AsyncSession = Depends(get_db)):
    sub = await subscription_service.get_subscription(db, sub_id)
    if not sub:
        raise HTTPException(status_code=404, detail="Subscription not found")
    return await subscription_service.update_subscription(db, sub, data)


@router.post("/{sub_id}/link", response_model=SubscriptionRead)
async def link_transaction(sub_id: int, transaction_id: int, db: AsyncSession = Depends(get_db)):
    sub = await subscription_service.get_subscription(db, sub_id)
    if not sub:
        raise HTTPException(status_code=404, detail="Subscription not found")
    return await subscription_service.link_transaction(db, sub_id, transaction_id)
