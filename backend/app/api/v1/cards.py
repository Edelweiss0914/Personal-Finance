from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.card import CardCreate, CardRead, CardStatementCreate, CardStatementRead, StatementPaymentCreate
from app.services import card_service

router = APIRouter(tags=["cards"])


@router.get("/cards", response_model=list[CardRead])
async def list_cards(db: AsyncSession = Depends(get_db)):
    return await card_service.list_cards(db)


@router.post("/cards", response_model=CardRead, status_code=201)
async def create_card(data: CardCreate, db: AsyncSession = Depends(get_db)):
    return await card_service.create_card(db, data)


@router.get("/card-statements", response_model=list[CardStatementRead])
async def list_statements(card_id: int | None = None, db: AsyncSession = Depends(get_db)):
    return await card_service.list_statements(db, card_id)


@router.post("/card-statements", response_model=CardStatementRead, status_code=201)
async def create_statement(data: CardStatementCreate, db: AsyncSession = Depends(get_db)):
    return await card_service.create_statement(db, data)


@router.post("/card-statements/{statement_id}/items", response_model=CardStatementRead, status_code=201)
async def add_item(
    statement_id: int,
    transaction_id: int,
    amount: int,
    db: AsyncSession = Depends(get_db),
):
    return await card_service.add_statement_item(db, statement_id, transaction_id, amount)


@router.post("/card-statements/{statement_id}/payments", response_model=CardStatementRead)
async def record_payment(
    statement_id: int,
    data: StatementPaymentCreate,
    db: AsyncSession = Depends(get_db),
):
    stmts = await card_service.list_statements(db)
    if not any(s.id == statement_id for s in stmts):
        raise HTTPException(status_code=404, detail="Statement not found")
    return await card_service.record_payment(db, statement_id, data)
