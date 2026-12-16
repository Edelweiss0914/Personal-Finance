from datetime import date
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.schemas.card import (
    CardCreate, CardRead, CardStatementCreate, CardStatementRead, StatementCandidates, StatementPaymentCreate,
)
from app.services import card_service
from app.services.card_service import CardError

router = APIRouter(tags=["cards"])


def _http(e: CardError) -> HTTPException:
    return HTTPException(status_code=e.status_code, detail=e.detail)


@router.get("/cards", response_model=list[CardRead])
async def list_cards(db: AsyncSession = Depends(get_db)):
    return await card_service.list_cards(db)


@router.post("/cards", response_model=CardRead, status_code=201)
async def create_card(data: CardCreate, db: AsyncSession = Depends(get_db)):
    return await card_service.create_card(db, data)


@router.get("/cards/{card_id}/statement-candidates", response_model=StatementCandidates)
async def statement_candidates(
    card_id: int,
    cycle_start: date | None = None,
    cycle_end: date | None = None,
    db: AsyncSession = Depends(get_db),
):
    try:
        return await card_service.statement_candidates(db, card_id, cycle_start, cycle_end)
    except CardError as e:
        raise _http(e)


@router.get("/card-statements", response_model=list[CardStatementRead])
async def list_statements(card_id: int | None = None, db: AsyncSession = Depends(get_db)):
    return await card_service.list_statements(db, card_id)


@router.post("/card-statements", response_model=CardStatementRead, status_code=201)
async def create_statement(data: CardStatementCreate, db: AsyncSession = Depends(get_db)):
    try:
        return await card_service.create_statement(db, data)
    except CardError as e:
        raise _http(e)


@router.post("/card-statements/{statement_id}/items", response_model=CardStatementRead, status_code=201)
async def add_item(
    statement_id: int,
    transaction_id: int,
    amount: int,
    db: AsyncSession = Depends(get_db),
):
    try:
        return await card_service.add_statement_item(db, statement_id, transaction_id, amount)
    except CardError as e:
        raise _http(e)


@router.post("/card-statements/{statement_id}/payments", response_model=CardStatementRead)
async def record_payment(
    statement_id: int,
    data: StatementPaymentCreate,
    db: AsyncSession = Depends(get_db),
):
    try:
        return await card_service.record_payment(db, statement_id, data)
    except CardError as e:
        raise _http(e)
