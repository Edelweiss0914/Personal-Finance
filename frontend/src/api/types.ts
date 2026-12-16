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
  net_amount?: number;
  refund_count?: number;
  unconfirmed_cancel?: boolean;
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
