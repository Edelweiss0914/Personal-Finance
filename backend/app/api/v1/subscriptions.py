from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.subscription import (
    SubscriptionCreate, SubscriptionRead, SubscriptionUpdate,
    PaymentPlanCreate, PaymentPlanUpdate, PaymentPlanLink, PaymentPlanRead, PaymentPlanList,
)
from app.services import subscription_service
from app.services.subscription_service import PlanError

router = APIRouter(prefix="/subscriptions", tags=["subscriptions"])


def _http(e: PlanError) -> HTTPException:
    return HTTPException(status_code=e.status_code, detail=e.detail)


@router.get("", response_model=list[SubscriptionRead])
async def list_subscriptions(db: AsyncSession = Depends(get_db)):
    return await subscription_service.list_subscriptions(db)


@router.post("", response_model=SubscriptionRead, status_code=201)
async def create_subscription(data: SubscriptionCreate, db: AsyncSession = Depends(get_db)):
    return await subscription_service.create_subscription(db, data)


# 납부 예정 경로는 '/{sub_id}' 보다 먼저 선언한다.
@router.get("/payment-plans", response_model=PaymentPlanList)
async def list_payment_plans(db: AsyncSession = Depends(get_db)):
    return await subscription_service.list_plans(db)


@router.post("/payment-plans", response_model=PaymentPlanRead, status_code=201)
async def create_payment_plan(data: PaymentPlanCreate, db: AsyncSession = Depends(get_db)):
    try:
        return await subscription_service.create_plan(db, data)
    except PlanError as e:
        raise _http(e)


@router.patch("/payment-plans/{plan_id}", response_model=PaymentPlanRead)
async def update_payment_plan(plan_id: int, data: PaymentPlanUpdate, db: AsyncSession = Depends(get_db)):
    try:
        return await subscription_service.update_plan(db, plan_id, data)
    except PlanError as e:
        raise _http(e)


@router.delete("/payment-plans/{plan_id}", status_code=204)
async def delete_payment_plan(plan_id: int, db: AsyncSession = Depends(get_db)):
    try:
        await subscription_service.delete_plan(db, plan_id)
    except PlanError as e:
        raise _http(e)


@router.post("/payment-plans/{plan_id}/link", response_model=PaymentPlanRead)
async def link_payment_plan(plan_id: int, data: PaymentPlanLink, db: AsyncSession = Depends(get_db)):
    try:
        return await subscription_service.link_plan(db, plan_id, data)
    except PlanError as e:
        raise _http(e)


@router.delete("/payment-plans/{plan_id}/link", response_model=PaymentPlanRead)
async def unlink_payment_plan(plan_id: int, db: AsyncSession = Depends(get_db)):
    try:
        return await subscription_service.unlink_plan(db, plan_id)
    except PlanError as e:
        raise _http(e)


@router.patch("/{sub_id}", response_model=SubscriptionRead)
async def update_subscription(sub_id: int, data: SubscriptionUpdate, db: AsyncSession = Depends(get_db)):
    sub = await subscription_service.get_subscription(db, sub_id)
    if not sub:
        raise HTTPException(status_code=404, detail="Subscription not found")
    try:
        return await subscription_service.update_subscription(db, sub, data)
    except PlanError as e:
        raise _http(e)


@router.post("/{sub_id}/link", response_model=SubscriptionRead)
async def link_transaction(sub_id: int, transaction_id: int, db: AsyncSession = Depends(get_db)):
    sub = await subscription_service.get_subscription(db, sub_id)
    if not sub:
        raise HTTPException(status_code=404, detail="Subscription not found")
    try:
        return await subscription_service.link_transaction(db, sub_id, transaction_id)
    except PlanError as e:
        raise _http(e)
