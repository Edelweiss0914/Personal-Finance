from datetime import date, datetime
from pydantic import BaseModel, Field, StrictInt, model_validator
from app.models.transaction import TransactionKind, TransactionStatus
from app.schemas.budget import BudgetCorrectionOperationRead


class LedgerEntryRead(BaseModel):
    account_id: int
    signed_amount: int

    model_config = {"from_attributes": True}


class TransactionCreate(BaseModel):
    kind: TransactionKind
    amount: StrictInt = Field(gt=0)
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
    # Optional idempotency key: resend the SAME key and body after a lost response to get the original
    # result (HTTP 200, replayed=true). The same key with a different body is rejected (409). Without
    # a key two identical requests are two separate transactions.
    request_key: str | None = Field(default=None, min_length=1, max_length=100)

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
    request_key: str | None = Field(default=None, min_length=1, max_length=100)
    # The category the screen last showed; when sent and different from the stored one the edit is
    # rejected (409) so an out-of-date screen cannot silently move the transaction again.
    expected_category_id: int | None = None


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
    net_amount: int = 0               # 전체 환불 반영 후 순액 (환불 행·미확정 취소 행은 0). 월·급여기간 집계에는 쓰지 않는다.
    # 월·급여기간 집계에 더하는 부호 있는 금액 (이 행 자신의 날짜 기준).
    # 지출 원거래 = 원금, 연결된 지출 환불 행 = -환불액(환불일), 수입 = 순액, 그 외·미확정 = 0
    period_amount: int = 0
    refund_count: int = 0
    unconfirmed_cancel: bool = False  # 원거래와 연결되지 않은 옛 취소 — 합계가 미확정
    # 환불 저장 응답에서만 채워진다: True = 환불일 기간의 예산에 음수 사용으로 반영, False = 예산에는 미반영(사유는 budget_note)
    budget_applied: bool | None = None
    budget_note: str | None = None
    # POST/PATCH responses only: what a change to a closed budget period did (applied / no carry effect /
    # held) and the request-key receipt. null when nothing closed was affected and no key was sent.
    budget_correction: BudgetCorrectionOperationRead | None = None

    model_config = {"from_attributes": True}


class TransferCreate(BaseModel):
    amount: StrictInt = Field(gt=0)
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
