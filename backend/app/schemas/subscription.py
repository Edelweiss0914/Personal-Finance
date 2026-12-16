from datetime import date, datetime
from pydantic import BaseModel, Field, field_validator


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


class PaymentPlanCreate(BaseModel):
    name: str
    expected_amount: int = Field(gt=0)
    due_date: date | None = None
    subscription_id: int | None = None

    @field_validator("name")
    @classmethod
    def _name(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("이름을 입력하세요.")
        return v


class PaymentPlanUpdate(BaseModel):
    """보낸 필드만 바꾼다. due_date=null은 '날짜 미정'으로 되돌린다."""
    name: str | None = None
    expected_amount: int | None = Field(default=None, gt=0)
    due_date: date | None = None

    @field_validator("name")
    @classmethod
    def _name(cls, v: str | None) -> str | None:
        if v is None:
            return v
        v = v.strip()
        if not v:
            raise ValueError("이름을 입력하세요.")
        return v


class PaymentPlanLink(BaseModel):
    transaction_id: int
    confirm_mismatch: bool = False


class PaymentPlanRead(BaseModel):
    id: int
    name: str
    expected_amount: int
    due_date: date | None
    subscription_id: int | None
    transaction_id: int | None
    # undated / upcoming / today / overdue / linked / refund_check  (overdue = 기한 지난 미연결 표시일 뿐)
    state: str
    refund_check_needed: bool
    transaction_date: date | None = None
    transaction_amount: int | None = None
    transaction_merchant: str | None = None
    transaction_refunded_amount: int | None = None
    created_at: datetime


class PaymentPlanList(BaseModel):
    as_of: date
    items: list[PaymentPlanRead]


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
