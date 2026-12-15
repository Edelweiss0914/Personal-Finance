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
