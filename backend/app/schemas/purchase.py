from datetime import date, datetime
from pydantic import BaseModel
from app.models.purchase import PurchaseGoalStatus


class PurchaseGoalCreate(BaseModel):
    name: str
    price: int
    priority: int = 0
    target_date: date | None = None
    note: str | None = None


class PurchaseGoalUpdate(BaseModel):
    name: str | None = None
    price: int | None = None
    priority: int | None = None
    target_date: date | None = None
    note: str | None = None
    status: PurchaseGoalStatus | None = None
    purchased_transaction_id: int | None = None


class PurchaseGoalRead(BaseModel):
    id: int
    name: str
    price: int
    priority: int
    target_date: date | None
    note: str | None
    status: PurchaseGoalStatus
    purchased_transaction_id: int | None
    created_at: datetime
    model_config = {"from_attributes": True}


class PurchaseSimulateRequest(BaseModel):
    purchase_price: int
    available_allowance: int   # 용돈 잔여 (caller provides this)
    reserve_daily: int = 0     # 일상 용돈 확보액 (optional)


class PurchaseSimulateResult(BaseModel):
    purchase_price: int
    available_allowance: int
    reserve_daily: int
    after_purchase: int         # available_allowance - purchase_price (can be negative)
    余_after_reserve: int       # after_purchase - reserve_daily (can be negative)
    can_purchase: bool          # after_purchase >= 0
    deficit: int                # max(0, purchase_price - available_allowance)
    savings_touched: bool = False  # always False — savings never used
