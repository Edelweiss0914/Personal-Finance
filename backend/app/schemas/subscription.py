from datetime import date, datetime
from pydantic import BaseModel


class SubscriptionCreate(BaseModel):
    name: str
    expected_amount: int
    recurrence: str = "monthly"
    next_due: date | None = None
    payment_day: int | None = None
    account_id: int | None = None
    note: str | None = None


class SubscriptionUpdate(BaseModel):
    expected_amount: int | None = None
    next_due: date | None = None
    active: bool | None = None
    note: str | None = None
    linked_transaction_id: int | None = None


class SubscriptionRead(BaseModel):
    id: int
    name: str
    expected_amount: int
    recurrence: str
    next_due: date | None
    payment_day: int | None
    account_id: int | None
    linked_transaction_id: int | None
    active: bool
    note: str | None
    created_at: datetime
    model_config = {"from_attributes": True}
