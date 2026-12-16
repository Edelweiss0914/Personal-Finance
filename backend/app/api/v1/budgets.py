from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from pydantic import BaseModel
from app.schemas.budget import (
    BudgetPeriodCreate, BudgetPeriodRead, AllocationUpdate, BudgetAllocationRead,
    RolloverRequest, RolloverResult,
)
from app.services import budget_service

router = APIRouter(prefix="/budget-periods", tags=["budgets"])


async def _guard(coro):
    """Translate budget_service not-found/conflict errors to 404/409."""
    try:
        return await coro
    except budget_service.BudgetNotFound as e:
        raise HTTPException(status_code=404, detail=str(e))
    except budget_service.BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("", response_model=list[BudgetPeriodRead])
async def list_periods(db: AsyncSession = Depends(get_db)):
    return await budget_service.list_periods(db)


@router.post("", response_model=BudgetPeriodRead, status_code=201)
async def create_period(data: BudgetPeriodCreate, db: AsyncSession = Depends(get_db)):
    return await _guard(budget_service.create_period(db, data))


@router.get("/{period_id}", response_model=BudgetPeriodRead)
async def get_period(period_id: int, db: AsyncSession = Depends(get_db)):
    period = await budget_service.get_period(db, period_id)
    if not period:
        raise HTTPException(status_code=404, detail="예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
    return period


@router.post("/{period_id}/close", response_model=BudgetPeriodRead)
async def close_period(period_id: int, db: AsyncSession = Depends(get_db)):
    period = await budget_service.get_period(db, period_id)
    if not period:
        raise HTTPException(status_code=404, detail="예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
    return await _guard(budget_service.close_period(db, period_id))


@router.post("/{period_id}/rollover", response_model=RolloverResult, status_code=201)
async def rollover_period(
    period_id: int, data: RolloverRequest, response: Response, db: AsyncSession = Depends(get_db),
):
    """Close a finished salary period and create the next one with its carry-over in one save."""
    source, nxt, replayed = await _guard(budget_service.rollover_period(db, period_id, data))
    if replayed:
        response.status_code = 200
    return RolloverResult(
        source_period=BudgetPeriodRead.model_validate(source),
        next_period=BudgetPeriodRead.model_validate(nxt),
        replayed=replayed,
    )


@router.delete("/{period_id}", status_code=204)
async def delete_period(period_id: int, db: AsyncSession = Depends(get_db)):
    await _guard(budget_service.delete_period(db, period_id))


class AllocationCreate(BaseModel):
    category_id: int
    allocated: int
    protection_policy: str = "spendable"


@router.post("/{period_id}/allocations", response_model=BudgetPeriodRead, status_code=201)
async def add_allocation(period_id: int, data: AllocationCreate, db: AsyncSession = Depends(get_db)):
    period = await budget_service.get_period(db, period_id)
    if not period:
        raise HTTPException(status_code=404, detail="예산 기간을 찾을 수 없습니다. 삭제되었거나 잘못된 기간입니다.")
    return await _guard(budget_service.add_allocation(db, period_id, data.category_id, data.allocated, data.protection_policy))


@router.delete("/allocations/{allocation_id}", status_code=204)
async def delete_allocation(allocation_id: int, db: AsyncSession = Depends(get_db)):
    await _guard(budget_service.delete_allocation(db, allocation_id))


@router.patch("/allocations/{allocation_id}", response_model=BudgetAllocationRead)
async def update_allocation(
    allocation_id: int,
    data: AllocationUpdate,
    db: AsyncSession = Depends(get_db),
):
    return await _guard(budget_service.update_allocation(db, allocation_id, data))


@router.post("/{period_id}/usage", status_code=201)
async def record_usage(
    period_id: int,
    allocation_id: int,
    transaction_id: int,
    amount: int,
    db: AsyncSession = Depends(get_db),
):
    try:
        return await budget_service.record_usage(db, allocation_id, transaction_id, amount, period_id=period_id)
    except budget_service.UsageNotFound as e:
        raise HTTPException(status_code=404, detail=str(e))
    except budget_service.UsageConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
