from datetime import date, datetime
from typing import Literal
from pydantic import BaseModel
from app.models.card import StatementStatus


class CardCreate(BaseModel):
    name: str
    liability_account_id: int
    settlement_account_id: int
    payment_day: int


class CardUpdate(BaseModel):
    name: str | None = None
    liability_account_id: int | None = None
    settlement_account_id: int | None = None
    payment_day: int | None = None
    active: bool | None = None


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
    charge_kind: str | None = None     # 구성 유형 (구형 행은 None)
    installment_origin_id: int | None = None  # 할부수수료가 가리키는 원승인
    model_config = {"from_attributes": True}


ChargeKind = Literal["lump_sum", "installment_principal", "installment_fee", "annual_fee", "refund_deduction"]


class InstallmentOriginRead(BaseModel):
    transaction_id: int
    occurred_on: date | None = None
    merchant: str | None = None
    amount: int                        # 원승인 총액
    statement_principal: int           # 이 명세서에 적힌 회차 원금
    linked_principal: int              # 모든 명세서에 연결한 회차 원금 합계
    unbilled_principal: int | None     # 미청구 원금 (환불이 있어 불명확하면 None)
    unconfirmed: bool = False          # 환불 처리 방식이 불명확해 남은 원금 미확인
    refunded_amount: int = 0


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
    liability_account_id: int | None = None   # 명세서가 저장한 계좌 기준(카드 설정이 바뀌어도 유지)
    settlement_account_id: int | None = None
    account_basis_legacy: bool = False        # 0015 이관 행: 당시 카드가 참조하던 현재 값을 복사한 것(과거 실제 계좌 아님)
    approval_total: int = 0            # 연결된 승인 원금 합계
    payment_link_total: int = 0        # 취소되지 않은 연결 납부 합계
    difference: int = 0                # 청구액 - 승인 합계
    reconciled: bool = False           # 청구액이 연결 승인 합계와 일치
    payment_unconfirmed: bool = False  # 납부액이 연결 납부 거래로 확인되지 않음(과거 합계만 저장)
    payment_link_version: str = ""     # 화면이 확인한 납부 이력 버전
    refund_events: list[RefundEventRead] = []
    refund_recheck_required: bool = False
    charge_totals: dict[str, int] = {}  # 구성 유형별 합계 (환불 차감은 음수, 구형 명세서는 빈 값)
    installment_origins: list[InstallmentOriginRead] = []
    model_config = {"from_attributes": True}


class StatementItemInput(BaseModel):
    transaction_id: int
    charge_kind: ChargeKind
    amount: int | None = None                  # 할부원금은 필수, 나머지는 있으면 거래 금액과 같아야 함
    installment_origin_id: int | None = None   # 할부수수료는 필수(원승인), 그 외에는 금지


class CardStatementCreate(BaseModel):
    card_id: int
    cycle_start: date
    cycle_end: date
    due_date: date | None = None       # 실제 결제일 (필수)
    billed_amount: int = 0             # 실명세서 청구액 (양의 정수)
    transaction_ids: list[int] = []    # 구형: 직접 고른 승인 거래 (items와 함께 쓸 수 없음)
    items: list[StatementItemInput] = []  # 청구 구성 입력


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


class InstallmentCandidate(BaseModel):
    transaction_id: int
    occurred_on: date
    merchant: str | None
    amount: int
    status: str
    linked_principal: int
    unbilled_principal: int | None     # 환불이 있어 불명확하면 None
    unconfirmed: bool = False
    refunded_amount: int = 0


class RefundCandidate(BaseModel):
    transaction_id: int                # 기존 환불 거래
    original_transaction_id: int
    occurred_on: date
    amount: int
    merchant: str | None


class StatementCandidates(BaseModel):
    card_id: int
    liability_account_id: int
    settlement_account_id: int
    mapping_error: str | None = None
    approvals: list[ApprovalCandidate]
    unlinked_approval_total: int       # 청구 전 사용액 (장부상 미연결 승인 원금, 실제 청구 예상액 아님)
    payments: list[PaymentCandidate]
    notes: list[str]
    installments: list[InstallmentCandidate] = []      # 할부 원승인 후보 (이전 기간 포함)
    refund_candidates: list[RefundCandidate] = []      # 환불 차감으로 연결할 수 있는 기존 환불
