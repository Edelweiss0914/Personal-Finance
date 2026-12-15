from datetime import datetime
from pydantic import BaseModel


class PurposeFundCreate(BaseModel):
    account_id: int
    purpose: str
    is_protected: bool = False
    amount: int = 0


class PurposeFundUpdate(BaseModel):
    purpose: str | None = None
    is_protected: bool | None = None
    amount: int | None = None
    active: bool | None = None


class PurposeFundRead(BaseModel):
    id: int
    account_id: int
    purpose: str
    is_protected: bool
    amount: int
    active: bool
    created_at: datetime

    model_config = {"from_attributes": True}
