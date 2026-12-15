from datetime import date, datetime
from pydantic import BaseModel
from app.models.card import StatementStatus


class CardCreate(BaseModel):
    name: str
    liability_account_id: int
    settlement_account_id: int
    payment_day: int


class CardRead(BaseModel):
    id: int
    name: str
    liability_account_id: int
    settlement_account_id: int
    payment_day: int
    active: bool
    created_at: datetime
    model_config = {"from_attributes": True}


class CardStatementItemRead(BaseModel):
    id: int
    transaction_id: int
    amount: int
    model_config = {"from_attributes": True}


class CardStatementRead(BaseModel):
    id: int
    card_id: int
    cycle_start: date
    cycle_end: date
    due_date: date | None
    billed_amount: int
    paid_amount: int
    remaining_amount: int
    status: StatementStatus
    created_at: datetime
    items: list[CardStatementItemRead]
    model_config = {"from_attributes": True}


class CardStatementCreate(BaseModel):
    card_id: int
    cycle_start: date
    cycle_end: date
    due_date: date | None = None
    billed_amount: int = 0


class StatementPaymentCreate(BaseModel):
    amount: int  # amount being paid now
    payment_transaction_id: int  # the card_payment transaction already recorded
