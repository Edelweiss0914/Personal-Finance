from datetime import date, datetime
from pydantic import BaseModel, Field, StrictInt, model_validator
from app.models.transaction import TransactionKind, TransactionStatus


class LedgerEntryRead(BaseModel):
    account_id: int
    signed_amount: int

    model_config = {"from_attributes": True}


class TransactionCreate(BaseModel):
    kind: TransactionKind
    amount: int  # positive
    occurred_on: date
    category_id: int | None = None
    merchant: str | None = None
    memo: str | None = None
    # For expense/income: account_id is the affected account
    # For internal_transfer: from_account_id and to_account_id
    # For card_payment: cash_account_id (debit) and card_account_id (debit)
    account_id: int | None = None          # income / expense
    from_account_id: int | None = None     # internal_transfer / card_payment (cash side)
    to_account_id: int | None = None       # internal_transfer
    card_account_id: int | None = None     # card_payment (liability side)

    @model_validator(mode="after")
    def check_accounts(self):
        k = self.kind
        if k in (TransactionKind.income, TransactionKind.expense):
            assert self.account_id is not None, "account_id required for income/expense"
        elif k == TransactionKind.internal_transfer:
            assert self.from_account_id and self.to_account_id, "from/to account_id required for transfer"
        elif k == TransactionKind.card_payment:
            assert self.from_account_id and self.card_account_id, "from_account_id and card_account_id required for card_payment"
        return self


class TransactionUpdate(BaseModel):
    merchant: str | None = None
    memo: str | None = None
    category_id: int | None = None


class TransactionRead(BaseModel):
    id: int
    kind: TransactionKind
    amount: int
    occurred_on: date
    category_id: int | None
    merchant: str | None
    memo: str | None
    status: TransactionStatus
    original_id: int | None
    created_at: datetime
    ledger_entries: list[LedgerEntryRead]
    # 환불 요약 (서버가 연결된 전체 환불 행으로 계산). 원금(amount)은 바뀌지 않는다.
    refunded_amount: int = 0          # 연결된 환불 합계
    remaining_refundable: int = 0     # 앞으로 환불 기록할 수 있는 금액
    net_amount: int = 0               # 집계용 순액 (환불 행·미확정 취소 행은 0)
    refund_count: int = 0
    unconfirmed_cancel: bool = False  # 원거래와 연결되지 않은 옛 취소 — 합계가 미확정

    model_config = {"from_attributes": True}


class TransferCreate(BaseModel):
    amount: int
    occurred_on: date
    from_account_id: int
    to_account_id: int
    memo: str | None = None


class ReverseRequest(BaseModel):
    """취소/환불 요청. amount가 없으면 남은 전액. 금액은 원 단위 양의 정수만 허용한다."""
    occurred_on: date
    memo: str | None = None
    amount: StrictInt | None = Field(default=None, gt=0)
    expected_remaining: StrictInt | None = Field(default=None, ge=0)
