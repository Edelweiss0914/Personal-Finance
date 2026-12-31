// API response types — mirrors backend Pydantic schemas

export interface ApiAccount {
  id: number;
  name: string;
  kind: 'checking' | 'savings' | 'card' | 'other';
  opening_balance: number;
  opening_date: string;
  active: boolean;
  note: string | null;
  created_at: string;
  balance: number;
  /** D031: 자유 사용 가능액에 포함할 계좌. 서버 기본 false, 카드 계좌는 true로 저장할 수 없다(422). */
  include_in_spendable?: boolean;
  /** A0016: 대조 조정 누계 (수입·지출이 아니며 구 응답에서는 생략될 수 있음) */
  reconciliation_adjustment_total?: number;
  /** A0016: 이 계좌에 조정 내역이 하나 이상 존재하면 true */
  has_reconciliation_adjustments?: boolean;
}

export interface ApiCategory {
  id: number;
  name: string;
  kind: string;
  active: boolean;
  /** D031: 필수예산(기타 확보 예산에 포함). 서버 기본 false. */
  is_essential?: boolean;
}

export interface ApiLedgerEntry {
  account_id: number;
  signed_amount: number;
}

export interface ApiTransaction {
  id: number;
  kind: 'income' | 'expense' | 'internal_transfer' | 'card_payment';
  amount: number;
  occurred_on: string;
  category_id: number | null;
  merchant: string | null;
  memo: string | null;
  status: string;
  original_id: number | null;
  created_at: string;
  ledger_entries: ApiLedgerEntry[];
  // 환불 요약 (서버가 연결된 전체 환불 행으로 계산). amount는 원금이며 바뀌지 않는다.
  refunded_amount?: number;
  remaining_refundable?: number;
  /** 전체 환불 반영 후 순액. 월·급여기간 집계에는 쓰지 않는다. */
  net_amount?: number;
  /** 월·급여기간 집계에 더하는 부호 있는 금액(이 행의 날짜 기준): 지출 원거래=원금, 지출 환불 행=-환불액. */
  period_amount?: number;
  refund_count?: number;
  unconfirmed_cancel?: boolean;
  /** 환불 저장 응답에서만: true=환불일 기간 예산에 음수 사용으로 반영, false=예산 미반영(사유는 budget_note). */
  budget_applied?: boolean | null;
  budget_note?: string | null;
  /** 저장·수정 응답에서만: 마감된 기간의 사용액이 바뀐 경우의 정정 결과와 요청 키 영수증. 영향이 없고 키도 없으면 null. DELETE는 204(본문 없음). */
  budget_correction?: ApiCorrectionOperation | null;
}

/** 마감 당시 사실(source='close') 또는 옛 자료의 정정 개시 기준(source='baseline': 실제 마감 당시 자료가 아니다). */
export interface ApiCloseSnapshot {
  source: 'close' | 'baseline' | string;
  allocated: number;
  carry_in: number;
  correction_total: number;
  usage: number;
  balance: number;
  protection_policy: string;
  carry_out: number;
  created_at: string;
}

export interface ApiBudgetAllocation {
  id: number;
  category_id: number;
  /** 새 배정(원본) */
  allocated: number;
  /** 받은 확정 이월(원본). 정정 때문에 덮어쓰지 않는다. */
  carry_in: number;
  protection_policy: string;
  /** 유효 예산 = allocated + carry_in + correction_total */
  total_budget: number;
  recognized_expense: number;
  /** max(balance, 0) */
  remaining: number;
  /** max(-balance, 0): 부족액 */
  overrun: number;
  /** 사용·배정 기록. kind='usage'의 transaction_id가 예산 사용에 반영된 거래다. */
  movements?: ApiBudgetMovement[];
  /** 이 배정에 실제 반영된 과거 정정의 부호 있는 합. 받지 못했으면 undefined(0이 아니다). */
  correction_total?: number;
  /** carry_in + correction_total */
  effective_carry_in?: number;
  /** 부호 있는 잔액 = total_budget - recognized_expense */
  balance?: number;
  /** 마감된 기간의 배정에만. */
  close_snapshot?: ApiCloseSnapshot | null;
  /** 이 배정에서 기원한 미해결 보류 수(모든 예산의 보류 총수가 아니다). */
  held_correction_count?: number;
}

export type CorrectionStatus = 'applied' | 'no_carry_effect' | 'held';

export interface ApiCorrectionEvent {
  id: number;
  operation_id: number;
  operation: 'create' | 'update' | 'delete' | 'usage' | string;
  request_key: string | null;
  transaction_id: number | null;
  /** 사용액이 바뀐 마감 기간 */
  period_id: number;
  allocation_id: number;
  category_id: number;
  usage_before: number;
  usage_after: number;
  delta_usage: number;
  status: CorrectionStatus | string;
  hold_reason: string | null;
  message: string | null;
  balance_at_close: number | null;
  carry_out_at_close: number | null;
  corrected_balance: number | null;
  corrected_carry_out: number | null;
  target_period_id: number | null;
  target_allocation_id: number | null;
  /** 이 사건이 열린 기간에 더한 부호 있는 금액 */
  applied_amount: number;
  resolved_at: string | null;
  resolved_by_event_id: number | null;
  created_at: string;
}

export interface ApiCorrectionOperation {
  operation_id: number;
  operation: 'create' | 'update' | 'delete' | 'usage' | string;
  request_key: string | null;
  transaction_id: number | null;
  replayed: boolean;
  created_at: string;
  events: ApiCorrectionEvent[];
}

export interface ApiRecheckResult {
  checked: number;
  applied: number;
  still_held: number;
  events: ApiCorrectionEvent[];
}

export interface CorrectionQuery {
  request_key?: string;
  transaction_id?: number;
  period_id?: number;
  status?: 'held' | 'applied' | 'no_carry_effect';
  limit?: number;
}

export interface UsageLinkParams {
  allocation_id: number;
  transaction_id: number;
  amount: number;
  request_key?: string;
}

export interface UsageLinkResult {
  id: number;
  allocation_id: number;
  transaction_id: number | null;
  kind: string;
  amount: number;
  note: string | null;
  budget_correction: ApiCorrectionOperation | null;
}

export interface TransactionUpdateBody {
  merchant?: string;
  memo?: string;
  /** 생략 = 분류 변경 안 함, null = 분류 비우기(미분류), 숫자 = 그 분류로 변경. */
  category_id?: number | null;
  /** 같은 쓰기 재시도에는 같은 키·같은 내용, 다른 수정에는 새 키(1~100자). */
  request_key?: string;
  /** 화면이 마지막으로 본 분류. null = 원래 미분류. 현재 값과 다르면 서버가 409. */
  expected_category_id?: number | null;
}

export interface ApiBudgetMovement {
  id: number;
  kind: string;
  amount: number;
  note: string | null;
  transaction_id: number | null;
}

export interface ApiBudgetPeriod {
  id: number;
  start_date: string;
  end_date: string;
  /** 날짜로 계산한 표시용 상태. 저장된 마감 상태는 stored_status. */
  status: string;
  stored_status?: string | null;
  created_at: string;
  allocations: ApiBudgetAllocation[];
  /** 확정한 이월 연결: 이 기간을 만든 원기간 / 이 기간에서 만들어진 다음 기간. 옛 기간·수동 이월은 둘 다 null. */
  rollover_source_id?: number | null;
  rollover_next_period_id?: number | null;
  /** 지금 마감하고 다음 급여 예산을 만들 수 있는지, 안 되면 사유. */
  rollover_eligible?: boolean;
  rollover_reason?: string | null;
}

export interface RolloverBody {
  start_date: string;
  end_date: string;
  allocations: { category_id: number; allocated: number; protection_policy: string; expected_carry_in?: number }[];
}

export interface RolloverResult {
  source_period: ApiBudgetPeriod;
  next_period: ApiBudgetPeriod;
  replayed: boolean;
}

export interface ApiPurposeFund {
  id: number;
  account_id: number;
  purpose: string;
  is_protected: boolean;
  amount: number;
  active: boolean;
  created_at: string;
}

export interface ApiObligation {
  id: number;
  account_id: number;
  description: string;
  remaining_amount: number;
  due_date: string | null;
  category_id: number | null;
  transaction_id: number | null;
  settled: boolean;
  created_at: string;
}

export interface ApiDashboard {
  reference_date: string;
  total_balance: number;
  accounts: { id: number; name: string; balance: number; kind: string }[];
  current_period: {
    period_id: number;
    start_date: string;
    end_date: string;
    total_income: number;
    total_expense: number;
    allocation_count: number;
    overrun_categories: string[];
    unconfirmed_cancelled_count?: number;
    totals_unconfirmed?: boolean;
  } | null;
  active_subscriptions_count: number;
  active_purchase_goals_count: number;
}

// Create/Update types
export interface AccountCreate {
  name: string;
  kind: 'checking' | 'savings' | 'card' | 'other';
  opening_balance?: number;
  opening_date: string;
  note?: string;
  include_in_spendable?: boolean;
}

/** 계좌 수정 본문. 보내지 않은 필드는 서버가 유지한다. */
export interface AccountUpdate {
  name?: string;
  active?: boolean;
  note?: string;
  opening_balance?: number;
  include_in_spendable?: boolean;
}

export interface TransactionCreate {
  kind: 'income' | 'expense' | 'internal_transfer' | 'card_payment';
  amount: number;
  occurred_on: string;
  account_id?: number;
  from_account_id?: number;
  to_account_id?: number;
  card_account_id?: number;
  category_id?: number;
  merchant?: string;
  memo?: string;
  /** 응답 유실 뒤 같은 내용을 다시 보낼 때 같은 키(1~100자). 키 없는 같은 내용 두 건은 별개의 거래다. */
  request_key?: string;
}

export interface PurposeFundCreate {
  account_id: number;
  purpose: string;
  is_protected?: boolean;
  amount?: number;
}

export interface ObligationCreate {
  account_id: number;
  description: string;
  remaining_amount: number;
  due_date?: string;
  category_id?: number;
  transaction_id?: number;
}

export interface CategoryCreate {
  name: string;
  kind: string;
  is_essential?: boolean;
}

/** 카테고리 수정 본문. 보내지 않은 필드는 서버가 유지한다. */
export interface CategoryUpdate {
  name?: string;
  kind?: string;
  active?: boolean;
  is_essential?: boolean;
}

export interface ApiCard {
  id: number;
  name: string;
  liability_account_id: number;
  settlement_account_id: number;
  payment_day: number;
  active: boolean;
  created_at: string;
}

export interface ApiStatementItem {
  id: number;
  transaction_id: number;
  amount: number;
  kind: 'expense' | 'card_payment' | null;
  occurred_on: string | null;
  merchant: string | null;
  /** 납부 링크: false = 취소된 납부(이력으로만 남음) */
  active: boolean;
  /** 청구 구성 유형 (구형 행은 null) */
  charge_kind: ChargeKind | null;
  installment_origin_id: number | null;
}

export type ChargeKind = 'lump_sum' | 'installment_principal' | 'installment_fee' | 'annual_fee' | 'refund_deduction';

export interface ApiInstallmentOrigin {
  transaction_id: number;
  occurred_on: string | null;
  merchant: string | null;
  amount: number;
  statement_principal: number;
  linked_principal: number;
  /** 환불이 있어 남은 원금이 불명확하면 null */
  unbilled_principal: number | null;
  unconfirmed: boolean;
  refunded_amount: number;
}

export interface ApiRefundEvent {
  original_transaction_id: number;
  refund_transaction_id: number;
  occurred_on: string;
  amount: number;
  after_confirmation: boolean;
}

export interface ApiCardStatement {
  id: number;
  card_id: number;
  cycle_start: string;
  cycle_end: string;
  due_date: string | null;
  billed_amount: number;
  paid_amount: number;
  remaining_amount: number;
  status: 'pending' | 'billed' | 'partial' | 'paid';
  created_at: string;
  items: ApiStatementItem[];
  approval_items: ApiStatementItem[];
  payment_items: ApiStatementItem[];
  liability_account_id: number | null;
  settlement_account_id: number | null;
  /** true = 0015 이관 행: 당시 카드가 참조하던 현재 값을 복사한 기준(과거 실제 계좌 복원이 아님) */
  account_basis_legacy?: boolean;
  approval_total: number;
  payment_link_total: number;
  difference: number;
  reconciled: boolean;
  payment_unconfirmed: boolean;
  payment_link_version: string;
  refund_events: ApiRefundEvent[];
  refund_recheck_required: boolean;
  /** 유형별 합계 (환불 차감은 음수, 구형 명세서는 빈 객체) */
  charge_totals: Partial<Record<ChargeKind, number>>;
  installment_origins: ApiInstallmentOrigin[];
}

export interface ApiInstallmentCandidate {
  transaction_id: number;
  occurred_on: string;
  merchant: string | null;
  amount: number;
  status: string;
  linked_principal: number;
  unbilled_principal: number | null;
  unconfirmed: boolean;
  refunded_amount: number;
}

export interface ApiRefundCandidate {
  transaction_id: number;
  original_transaction_id: number;
  occurred_on: string;
  amount: number;
  merchant: string | null;
}

export interface ApiApprovalCandidate {
  transaction_id: number;
  occurred_on: string;
  merchant: string | null;
  category_id: number | null;
  amount: number;
  status: string;
  refunded_amount: number;
  refunds: { transaction_id: number; occurred_on: string; amount: number }[];
}

export interface ApiPaymentCandidate {
  transaction_id: number;
  occurred_on: string;
  amount: number;
  from_account_id: number;
  memo: string | null;
}

export interface ApiStatementCandidates {
  card_id: number;
  liability_account_id: number;
  settlement_account_id: number;
  mapping_error: string | null;
  approvals: ApiApprovalCandidate[];
  /** 청구 전 사용액: 장부상 미연결 승인 원금. 실제 다음 청구 예상액이 아니다. */
  unlinked_approval_total: number;
  payments: ApiPaymentCandidate[];
  notes: string[];
  /** 할부 원승인 후보 (이전 기간 포함) */
  installments: ApiInstallmentCandidate[];
  /** 환불 차감으로 연결할 수 있는 기존 환불 */
  refund_candidates: ApiRefundCandidate[];
}

export interface StatementItemInput {
  transaction_id: number;
  charge_kind: ChargeKind;
  /** 할부원금은 필수(명세서에 적힌 이번 회차 원금), 나머지는 생략 */
  amount?: number;
  /** 할부수수료는 필수(원승인) */
  installment_origin_id?: number;
}

export interface StatementCreate {
  card_id: number;
  cycle_start: string;
  cycle_end: string;
  due_date: string;
  billed_amount: number;
  items: StatementItemInput[];
}

export type StatementPaymentBody =
  | {
      mode: 'create'; amount: number; paid_on: string; from_account_id: number;
      expected_remaining: number; expected_payment_version: string;
    }
  | { mode: 'link'; payment_transaction_id: number; amount?: number };

export interface ApiSubscription {
  id: number;
  name: string;
  expected_amount: number;
  recurrence: string;
  next_due: string | null;
  payment_day: number | null;
  account_id: number | null;
  linked_transaction_id: number | null;
  active: boolean;
  note: string | null;
  created_at: string;
}

export interface ApiPurchaseGoal {
  id: number;
  name: string;
  price: number;
  priority: number;
  target_date: string | null;
  note: string | null;
  status: 'wishlist' | 'planned' | 'purchased' | 'cancelled';
  purchased_transaction_id: number | null;
  created_at: string;
}

export interface CardCreate {
  name: string;
  liability_account_id: number;
  settlement_account_id: number;
  payment_day: number;
}

export interface CardUpdate {
  name?: string;
  liability_account_id?: number;
  settlement_account_id?: number;
  payment_day?: number;
  active?: boolean;
}

/** 서버가 정한 납부 예정 상태. overdue는 실제 은행 미납이 아니라 '기한이 지난 미연결' 표시다. */
export type PaymentPlanState = 'undated' | 'upcoming' | 'today' | 'overdue' | 'linked' | 'refund_check';

export interface ApiPaymentPlan {
  id: number;
  name: string;
  expected_amount: number;
  due_date: string | null;
  subscription_id: number | null;
  transaction_id: number | null;
  state: PaymentPlanState;
  refund_check_needed: boolean;
  transaction_date: string | null;
  transaction_amount: number | null;
  transaction_merchant: string | null;
  transaction_refunded_amount: number | null;
  created_at: string;
}

export interface ApiPaymentPlanList {
  /** 서버 공통 기준일. 화면은 브라우저 날짜 대신 이 값을 쓴다. */
  as_of: string;
  items: ApiPaymentPlan[];
}

export interface PaymentPlanCreate {
  name: string;
  expected_amount: number;
  due_date?: string | null;
  subscription_id?: number | null;
}

export interface PaymentPlanUpdate {
  name?: string;
  expected_amount?: number;
  /** null = 날짜 미정으로 되돌림 */
  due_date?: string | null;
}

export interface PaymentPlanLinkBody {
  transaction_id: number;
  confirm_mismatch?: boolean;
}

export interface SubscriptionCreate {
  name: string;
  expected_amount: number;
  recurrence?: string;
  next_due?: string;
  payment_day?: number;
  account_id?: number;
  note?: string;
}

export interface PurchaseGoalCreate {
  name: string;
  price: number;
  priority?: number;
  target_date?: string;
  note?: string;
}

export interface ApiIngestionEvent {
  id: number;
  source: string;
  external_key: string;
  merchant: string | null;
  amount: number | null;
  approved_at: string | null;
  is_cancel: boolean;
  status: 'pending' | 'processed' | 'review' | 'failed' | 'duplicate';
  created_transaction_id: number | null;
  review_note: string | null;
  received_at: string;
}

// ── CSV 백업·복원 (서버 계약: backend/app/api/v1/backups.py) ─────────────────────────────
export interface BackupDownload {
  blob: Blob;
  filename: string;
}

export interface BackupPreview {
  status: 'ok';
  format_version: number;
  schema_revision: string;
  /** 백업 파일이 만들어진 UTC 시각(ISO 8601). */
  created_at: string;
  /** 20종 테이블별 데이터 행 수. */
  tables: Record<string, number>;
  total_rows: number;
  /** 모든 테이블이 0건이라 복원해도 바뀌는 내용이 없음. */
  no_change: boolean;
  confirm_token: string;
  expires_in_seconds: number;
  message: string;
}

export interface BackupRestoreResult {
  status: 'restored' | 'no_change';
  tables: Record<string, number>;
  total_rows: number;
  message: string;
}

// ── 전체 장부 삭제 (서버 계약: backend/app/api/v1/backups.py /reset-preview, /reset) ─────────
export interface LedgerResetPreview {
  status: 'ok';
  /** 20종 테이블별 삭제 대상 행 수. */
  tables: Record<string, number>;
  total_rows: number;
  /** 삭제할 데이터가 없음(20종 모두 0건). */
  no_change: boolean;
  /** 삭제 전용 확인 토큰(복원 토큰과 서로 쓸 수 없다). */
  confirm_token: string;
  expires_in_seconds: number;
  message: string;
}

export interface LedgerResetResult {
  status: 'cleared';
  /** 삭제된(삭제 직전) 테이블별 행 수. */
  tables: Record<string, number>;
  total_rows: number;
  message: string;
  /** 커밋 뒤 별도 연결로 20종이 비었음을 확인했는지. false 여도 삭제는 확정이다. */
  post_commit_verified: boolean;
  /** 커밋 뒤 정리·확인 단계에서 오류가 있었는지(삭제 결과와 무관). */
  cleanup_error: boolean;
}

// 미연결 거래 확인 → 예산에 연결 (GET/POST /budget-periods/{id}/usage-recovery)
export interface ApiUsageRecoveryItem {
  transaction_id: number;
  occurred_on: string;
  amount: number;
  category_id: number;
  merchant: string | null;
  allocation_id: number | null;
  state: 'linkable' | 'linked' | 'held';
  reason: string | null;
  /** expense = 원지출(+), refund = 연결된 환불 행(환불일 쪽 음수 사용). 구버전 응답에는 없을 수 있다. */
  kind?: 'expense' | 'refund';
  original_id?: number | null;
  /** 환불 행: 같은 요청에서 함께 연결해야 하는 원지출 ID. */
  requires_transaction_id?: number | null;
  /** 이 행과 반드시 한 요청에 보내야 하는 묶음(다른 페이지에 있어도). 비어 있으면 단독 연결. */
  requires_items?: { transaction_id: number; amount: number }[];
}
export interface ApiUsageRecoveryList {
  period_id: number;
  period_note: string | null;
  has_close_evidence: boolean;
  limit: number;
  offset: number;
  next_offset: number | null;
  items: ApiUsageRecoveryItem[];
}
export interface ApiUsageRecoveryResult {
  period_id: number;
  linked: number[];
  already_linked: number[];
  corrections: unknown[];
  /** 같은 요청 키·같은 입력의 재전송이면 처음 영수증이다(다시 적용하지 않음). */
  replayed?: boolean;
}



// A0016 — Reconciliation types

export interface ApiReconciliation {
  id: number;
  account_id: number;
  kind: 'check' | 'adjust' | 'reverse';
  observed_balance: number | null;
  book_balance_before: number;
  delta: number;
  reason: string;
  request_key: string;
  reverses_id: number | null;
  created_at: string;
}

export interface ReconciliationPreviewRequest {
  kind: 'check' | 'adjust' | 'reverse';
  observed_balance: number | null;
  reverses_id: number | null;
}

export interface ReconciliationCreate extends ReconciliationPreviewRequest {
  expected_balance: number;
  reason: string;
  request_key: string;
}

export interface ApiReconciliationPreview {
  kind: 'check' | 'adjust' | 'reverse';
  current_balance: number;
  observed_balance: number | null;
  difference: number | null;
  delta: number;
  balance_after: number;
  reverses_id: number | null;
}
