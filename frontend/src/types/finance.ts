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
  amount: number; // 원금 (환불이 있어도 바뀌지 않음)
  /** 집계용 순액 = 원금 - 연결된 환불 합계 (서버 계산). 없으면 원금을 쓴다. */
  netAmount?: number;
  /** 원거래에 연결된 환불 행. 소비·수입으로 다시 더하지 않는다. */
  isRefundRow?: boolean;
  /** 원거래와 연결되지 않은 옛 취소. 확정 합계에서 분리하고 미확정으로 알린다. */
  unconfirmedCancel?: boolean;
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
