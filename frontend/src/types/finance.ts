export type DataStatus = 'known' | 'unknown' | 'demo';

export interface Account {
  id: string;
  name: string;
  kind: 'checking' | 'savings' | 'card' | 'other';
  balance: number | null; // null = unknown
  balanceAt: Date;
  status: DataStatus;
}

export interface PurposeFund {
  id: string;
  accountId: string;
  purpose: string;
  isProtected: boolean;
  amount: number | null;
  status: DataStatus;
}

export interface Transaction {
  id: string;
  date: Date;
  type: 'income' | 'expense' | 'internal_transfer' | 'card_payment';
  amount: number;
  category: string;
  categoryId?: number | null;
  accountId: string;
  cardId?: string;
  budgetId?: string;
  relatedTransactionId?: string;
}

export interface Obligation {
  id: string;
  sourceTransactionId?: string;
  description: string;
  remainingAmount: number;
  dueDate: Date | null;
  accountId: string;
  budgetId?: string;
  status: DataStatus;
}

export interface Budget {
  id: string;
  category: string;
  periodStart: Date;
  periodEnd: Date;
  targetAmount: number;
  recognizedExpense: number;
}

export interface FinancialState {
  accounts: Account[];
  purposeFunds: PurposeFund[];
  transactions: Transaction[];
  budgets: Budget[];
  obligations: Obligation[];
  referenceDate: Date;
}
