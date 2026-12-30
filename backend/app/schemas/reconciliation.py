from datetime import datetime
from typing import Literal
from pydantic import BaseModel


class ReconciliationRead(BaseModel):
    id: int
    account_id: int
    kind: Literal["check", "adjust", "reverse"]
    observed_balance: int | None
    book_balance_before: int
    delta: int
    reason: str
    request_key: str
    reverses_id: int | None
    created_at: datetime

    model_config = {"from_attributes": True}
