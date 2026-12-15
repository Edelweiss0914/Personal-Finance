from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.budget import BudgetPeriodCreate, BudgetPeriodRead, AllocationUpdate, BudgetAllocationRead
from app.services import budget_service

router = APIRouter(prefix="/budget-periods", tags=["budgets"])


@router.get("", response_model=list[BudgetPeriodRead])
async def list_periods(db: AsyncSession = Depends(get_db)):
    return await budget_service.list_periods(db)


@router.post("", response_model=BudgetPeriodRead, status_code=201)
async def create_period(data: BudgetPeriodCreate, db: AsyncSession = Depends(get_db)):
    return await budget_service.create_period(db, data)


@router.get("/{period_id}", response_model=BudgetPeriodRead)
async def get_period(period_id: int, db: AsyncSession = Depends(get_db)):
    period = await budget_service.get_period(db, period_id)
    if not period:
        raise HTTPException(status_code=404, detail="Period not found")
    return period


@router.post("/{period_id}/close", response_model=BudgetPeriodRead)
async def close_period(period_id: int, db: AsyncSession = Depends(get_db)):
    period = await budget_service.get_period(db, period_id)
    if not period:
        raise HTTPException(status_code=404, detail="Period not found")
    return await budget_service.close_period(db, period_id)


@router.patch("/allocations/{allocation_id}", response_model=BudgetAllocationRead)
async def update_allocation(
    allocation_id: int,
    data: AllocationUpdate,
    db: AsyncSession = Depends(get_db),
):
    return await budget_service.update_allocation(db, allocation_id, data)


@router.post("/{period_id}/usage", status_code=201)
async def record_usage(
    period_id: int,
    allocation_id: int,
    transaction_id: int,
    amount: int,
    db: AsyncSession = Depends(get_db),
):
    return await budget_service.record_usage(db, allocation_id, transaction_id, amount)
