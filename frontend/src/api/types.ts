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
}

export interface ApiCategory {
  id: number;
  name: string;
  kind: string;
  active: boolean;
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
}

export interface ApiBudgetAllocation {
  id: number;
  category_id: number;
  allocated: number;
  carry_in: number;
  protection_policy: string;
  total_budget: number;
  recognized_expense: number;
  remaining: number;
  overrun: number;
}

export interface ApiBudgetPeriod {
  id: number;
  start_date: string;
  end_date: string;
  status: string;
  created_at: string;
  allocations: ApiBudgetAllocation[];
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
  approval_total: number;
  payment_link_total: number;
  difference: number;
  reconciled: boolean;
  payment_unconfirmed: boolean;
  payment_link_version: string;
  refund_events: ApiRefundEvent[];
  refund_recheck_required: boolean;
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
}

export interface StatementCreate {
  card_id: number;
  cycle_start: string;
  cycle_end: string;
  due_date: string;
  billed_amount: number;
  transaction_ids: number[];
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
