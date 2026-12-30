from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.transaction import ReverseRequest, TransactionCreate, TransactionRead, TransactionUpdate, TransferCreate
from app.services import transaction_service
from app.services.budget_service import BudgetConflict

router = APIRouter(tags=["transactions"])


@router.get("/transactions", response_model=list[TransactionRead])
async def list_transactions(limit: int = 100, offset: int = 0, db: AsyncSession = Depends(get_db)):
    return await transaction_service.list_transactions(db, limit, offset)


def _replayed(tx) -> bool:
    return bool((getattr(tx, "budget_correction", None) or {}).get("replayed"))


@router.post("/transactions", response_model=TransactionRead, status_code=201)
async def create_transaction(data: TransactionCreate, response: Response, db: AsyncSession = Depends(get_db)):
    """With request_key: a resend of the same key and body returns the original result with HTTP 200
    (budget_correction.replayed = true); the same key with another body is 409. A closed-period
    effect is in budget_correction.events (applied / no_carry_effect / held)."""
    try:
        tx = await transaction_service.create_transaction(db, data)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    if _replayed(tx):
        response.status_code = 200
    return tx


@router.patch("/transactions/{tx_id}", response_model=TransactionRead)
async def update_transaction(tx_id: int, data: TransactionUpdate, db: AsyncSession = Depends(get_db)):
    await transaction_service.acquire_financial_lock(db)
    tx = await transaction_service.get_transaction(db, tx_id)
    if not tx:
        raise HTTPException(status_code=404, detail="Transaction not found")
    try:
        return await transaction_service.update_transaction(db, tx, data)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    except transaction_service.RefundError as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail)


@router.delete("/transactions/{tx_id}", status_code=204)
async def delete_transaction(tx_id: int, request_key: str | None = None, db: AsyncSession = Depends(get_db)):
    """204 has no body: read the closed-period result from GET /budget-periods/corrections
    (?transaction_id= or ?request_key=) or /budget-periods/corrections/operations/{request_key}."""
    try:
        await transaction_service.delete_transaction(db, tx_id, request_key or None)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))
    except transaction_service.RefundError as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail)


@router.post("/transfers", response_model=TransactionRead, status_code=201)
async def create_transfer(data: TransferCreate, db: AsyncSession = Depends(get_db)):
    try:
        return await transaction_service.create_transfer(db, data)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/transactions/{tx_id}/reverse", response_model=TransactionRead, status_code=201)
async def reverse_transaction(tx_id: int, body: ReverseRequest, db: AsyncSession = Depends(get_db)):
    try:
        return await transaction_service.reverse_transaction(
            db, tx_id, body.occurred_on, body.memo, body.amount, body.expected_remaining
        )
    except transaction_service.RefundError as e:
        raise HTTPException(status_code=e.status_code, detail=e.detail)


@router.get("/transactions/{tx_id}/refunds", response_model=list[TransactionRead])
async def list_refunds(tx_id: int, db: AsyncSession = Depends(get_db)):
    if await transaction_service.get_transaction(db, tx_id) is None:
        raise HTTPException(status_code=404, detail="거래를 찾을 수 없습니다.")
    return await transaction_service.list_refunds(db, tx_id)
