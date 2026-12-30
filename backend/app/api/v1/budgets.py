from app.services.financial_lock_service import acquire_financial_lock
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.encoders import jsonable_encoder
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from pydantic import BaseModel
from app.schemas.budget import (
    BudgetPeriodCreate, BudgetPeriodRead, AllocationUpdate, BudgetAllocationRead,
    RolloverRequest, RolloverResult, BudgetCorrectionEventRead, BudgetCorrectionOperationRead,
    RecheckRequest, RecheckResult, UsageRecoveryList, UsageRecoveryRequest, UsageRecoveryResult,
)
from app.services import budget_service, budget_recovery_service
from app.services import budget_correction_service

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


# D027 correction history. Declared before "/{period_id}" so the fixed path wins.

@router.get("/corrections", response_model=list[BudgetCorrectionEventRead])
async def list_corrections(
    request_key: str | None = None, transaction_id: int | None = None, period_id: int | None = None,
    status: str | None = None, limit: int = 200, db: AsyncSession = Depends(get_db),
):
    """Newest first. status=held lists the unresolved '미반영 차액' (transaction saved, budget effect held)."""
    if status not in (None, "held", "applied", "no_carry_effect"):
        raise HTTPException(status_code=422, detail="status는 held, applied, no_carry_effect 중 하나여야 합니다.")
    return await budget_correction_service.list_events(db, request_key, transaction_id, period_id, status, limit)


@router.get("/corrections/operations/{request_key}", response_model=BudgetCorrectionOperationRead)
async def get_correction_operation(request_key: str, db: AsyncSession = Depends(get_db)):
    """The saved receipt for a request key (also for a delete, whose HTTP response has no body)."""
    op = await budget_correction_service.get_operation(db, request_key)
    if op is None:
        raise HTTPException(status_code=404, detail="이 요청 키로 저장된 작업이 없습니다.")
    return op


@router.post("/corrections/recheck", response_model=RecheckResult)
async def recheck_corrections(data: RecheckRequest, db: AsyncSession = Depends(get_db)):
    """'미반영 차액 다시 확인': re-evaluate held corrections now and reflect once in the current period
    when possible. Never creates periods/allocations, never reaches into past periods. Repeating is safe."""
    try:
        result = await budget_correction_service.recheck(db, data.event_ids)
        await db.commit()
    except BaseException:
        await db.rollback()
        raise
    return result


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
    await acquire_financial_lock(db)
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
    await acquire_financial_lock(db)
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


@router.get("/{period_id}/usage-recovery", response_model=UsageRecoveryList)
async def usage_recovery_candidates(
    period_id: int, limit: int = Query(100, ge=1, le=200), offset: int = Query(0, ge=0),
    db: AsyncSession = Depends(get_db),
):
    """미연결 거래 확인(읽기 전용): 이 기간 안의 지출 중 예산에 연결 가능/이미 연결/보류와 사유."""
    return await _guard(budget_recovery_service.list_recovery(db, period_id, limit, offset))


@router.post("/{period_id}/usage-recovery", response_model=UsageRecoveryResult)
async def usage_recovery_apply(period_id: int, data: UsageRecoveryRequest, db: AsyncSession = Depends(get_db)):
    """사용자가 확인한 거래만 서버가 다시 검증해 예산에 연결. 원장·계좌는 쓰지 않는다."""
    picks = [(i.transaction_id, i.amount) for i in data.items]
    try:
        return await budget_recovery_service.recover(db, period_id, picks, data.request_key)
    except budget_service.BudgetNotFound as e:
        raise HTTPException(status_code=404, detail=str(e))
    except budget_service.BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/{period_id}/usage", status_code=201)
async def record_usage(
    period_id: int,
    allocation_id: int,
    transaction_id: int,
    amount: int,
    request_key: str | None = None,
    db: AsyncSession = Depends(get_db),
):
    try:
        mv = await budget_service.record_usage(
            db, allocation_id, transaction_id, amount, period_id=period_id, request_key=request_key or None)
    except budget_service.UsageNotFound as e:
        raise HTTPException(status_code=404, detail=str(e))
    except budget_service.UsageConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    except budget_service.BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {
        "id": mv.id, "allocation_id": mv.allocation_id, "transaction_id": mv.transaction_id,
        "kind": mv.kind.value, "amount": mv.amount, "note": mv.note,
        "budget_correction": jsonable_encoder(getattr(mv, "budget_correction", None)),
    }
