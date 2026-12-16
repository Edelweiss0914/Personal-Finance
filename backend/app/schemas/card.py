from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel
from app.models.card import StatementStatus


class CardCreate(BaseModel):
    name: str
    liability_account_id: int
    settlement_account_id: int
    payment_day: int


class CardRead(BaseModel):
    id: int
    name: str
    liability_account_id: int
    settlement_account_id: int
    payment_day: int
    active: bool
    created_at: datetime
    model_config = {"from_attributes": True}


class CardStatementItemRead(BaseModel):
    id: int
    transaction_id: int
    amount: int
    kind: str | None = None            # expense (승인) | card_payment (납부)
    occurred_on: date | None = None
    merchant: str | None = None
    active: bool = True                # 납부 링크: 취소된 납부는 이력으로만 남고 false
    model_config = {"from_attributes": True}


class RefundEventRead(BaseModel):
    original_transaction_id: int
    refund_transaction_id: int
    occurred_on: date
    amount: int
    after_confirmation: bool


class CardStatementRead(BaseModel):
    id: int
    card_id: int
    cycle_start: date
    cycle_end: date
    due_date: date | None
    billed_amount: int
    paid_amount: int
    remaining_amount: int
    status: StatementStatus
    created_at: datetime
    items: list[CardStatementItemRead]
    # 승인/납부 연결을 구분한 읽기 응답
    approval_items: list[CardStatementItemRead] = []
    payment_items: list[CardStatementItemRead] = []
    liability_account_id: int | None = None
    settlement_account_id: int | None = None
    approval_total: int = 0            # 연결된 승인 원금 합계
    payment_link_total: int = 0        # 취소되지 않은 연결 납부 합계
    difference: int = 0                # 청구액 - 승인 합계
    reconciled: bool = False           # 청구액이 연결 승인 합계와 일치
    payment_unconfirmed: bool = False  # 납부액이 연결 납부 거래로 확인되지 않음(과거 합계만 저장)
    payment_link_version: str = ""     # 화면이 확인한 납부 이력 버전
    refund_events: list[RefundEventRead] = []
    refund_recheck_required: bool = False
    model_config = {"from_attributes": True}


class CardStatementCreate(BaseModel):
    card_id: int
    cycle_start: date
    cycle_end: date
    due_date: date | None = None       # 실제 결제일 (필수)
    billed_amount: int = 0             # 실명세서 청구액 (양의 정수)
    transaction_ids: list[int] = []    # 직접 고른 승인 거래


class StatementPaymentCreate(BaseModel):
    mode: Literal["create", "link"] | None = None  # 생략 시: payment_transaction_id가 있으면 link
    # link: 이미 기록된 card_payment 거래를 연결 (amount는 있으면 거래 금액과 같아야 함)
    payment_transaction_id: int | None = None
    amount: int | None = None
    # create: 새 납부 (출금계좌 -금액, 카드채무 +금액을 한 번에 저장)
    paid_on: date | None = None
    from_account_id: int | None = None
    expected_remaining: int | None = None        # 화면이 확인한 미납
    expected_payment_version: str | None = None  # 화면이 확인한 납부 이력 버전


class ApprovalCandidate(BaseModel):
    transaction_id: int
    occurred_on: date
    merchant: str | None
    category_id: int | None
    amount: int
    status: str
    refunded_amount: int
    refunds: list[dict]


class PaymentCandidate(BaseModel):
    transaction_id: int
    occurred_on: date
    amount: int
    from_account_id: int
    memo: str | None


class StatementCandidates(BaseModel):
    card_id: int
    liability_account_id: int
    settlement_account_id: int
    mapping_error: str | None = None
    approvals: list[ApprovalCandidate]
    unlinked_approval_total: int       # 청구 전 사용액 (장부상 미연결 승인 원금, 실제 청구 예상액 아님)
    payments: list[PaymentCandidate]
    notes: list[str]
