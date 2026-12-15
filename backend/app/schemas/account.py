from datetime import date, datetime
from pydantic import BaseModel
from app.models.account import AccountKind


class AccountCreate(BaseModel):
    name: str
    kind: AccountKind
    opening_balance: int = 0
    opening_date: date
    note: str | None = None


class AccountUpdate(BaseModel):
    name: str | None = None
    active: bool | None = None
    note: str | None = None
    opening_balance: int | None = None


class AccountRead(BaseModel):
    id: int
    name: str
    kind: AccountKind
    opening_balance: int
    opening_date: date
    active: bool
    note: str | None
    created_at: datetime
    balance: int  # computed from ledger

    model_config = {"from_attributes": True}
