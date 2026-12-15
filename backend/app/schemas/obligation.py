from datetime import date, datetime
from pydantic import BaseModel


class ObligationCreate(BaseModel):
    account_id: int
    description: str
    remaining_amount: int
    due_date: date | None = None
    category_id: int | None = None
    transaction_id: int | None = None


class ObligationUpdate(BaseModel):
    description: str | None = None
    remaining_amount: int | None = None
    due_date: date | None = None
    category_id: int | None = None
    settled: bool | None = None


class ObligationRead(BaseModel):
    id: int
    account_id: int
    description: str
    remaining_amount: int
    due_date: date | None
    category_id: int | None
    transaction_id: int | None
    settled: bool
    created_at: datetime

    model_config = {"from_attributes": True}
