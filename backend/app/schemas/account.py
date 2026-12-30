from datetime import date, datetime
from pydantic import BaseModel, model_validator
from app.models.account import AccountKind


class AccountCreate(BaseModel):
    name: str
    kind: AccountKind
    opening_balance: int = 0
    opening_date: date
    note: str | None = None
    include_in_spendable: bool = False

    @model_validator(mode="after")
    def _card_not_spendable(self):
        if self.kind == AccountKind.card and self.include_in_spendable:
            raise ValueError("카드 계좌는 자유 사용 가능액에 포함할 수 없습니다")
        return self


class AccountUpdate(BaseModel):
    name: str | None = None
    active: bool | None = None
    note: str | None = None
    opening_balance: int | None = None
    kind: AccountKind | None = None
    include_in_spendable: bool | None = None


class AccountRead(BaseModel):
    id: int
    name: str
    kind: AccountKind
    opening_balance: int
    opening_date: date
    active: bool
    note: str | None
    include_in_spendable: bool = False
    created_at: datetime
    balance: int
    reconciliation_adjustment_total: int = 0
    has_reconciliation_adjustments: bool = False

    model_config = {"from_attributes": True}
