from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.transaction import TransactionCreate, TransactionRead, TransactionUpdate, TransferCreate
from app.services import transaction_service
from app.services.budget_service import BudgetConflict

router = APIRouter(tags=["transactions"])


@router.get("/transactions", response_model=list[TransactionRead])
async def list_transactions(limit: int = 100, offset: int = 0, db: AsyncSession = Depends(get_db)):
    return await transaction_service.list_transactions(db, limit, offset)


@router.post("/transactions", response_model=TransactionRead, status_code=201)
async def create_transaction(data: TransactionCreate, db: AsyncSession = Depends(get_db)):
    try:
        return await transaction_service.create_transaction(db, data)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.patch("/transactions/{tx_id}", response_model=TransactionRead)
async def update_transaction(tx_id: int, data: TransactionUpdate, db: AsyncSession = Depends(get_db)):
    tx = await transaction_service.get_transaction(db, tx_id)
    if not tx:
        raise HTTPException(status_code=404, detail="Transaction not found")
    try:
        return await transaction_service.update_transaction(db, tx, data)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.delete("/transactions/{tx_id}", status_code=204)
async def delete_transaction(tx_id: int, db: AsyncSession = Depends(get_db)):
    await transaction_service.delete_transaction(db, tx_id)


@router.post("/transfers", response_model=TransactionRead, status_code=201)
async def create_transfer(data: TransferCreate, db: AsyncSession = Depends(get_db)):
    try:
        return await transaction_service.create_transfer(db, data)
    except BudgetConflict as e:
        raise HTTPException(status_code=409, detail=str(e))


class ReverseRequest(BaseModel):
    occurred_on: str
    memo: str | None = None


@router.post("/transactions/{tx_id}/reverse", response_model=TransactionRead, status_code=201)
async def reverse_transaction(tx_id: int, body: ReverseRequest, db: AsyncSession = Depends(get_db)):
    try:
        return await transaction_service.reverse_transaction(db, tx_id, body.occurred_on, body.memo)
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
