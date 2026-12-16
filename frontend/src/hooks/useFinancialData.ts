import { useCallback, useEffect, useRef, useState } from 'react';
import type { FinancialState, Account, PurposeFund, Transaction, Budget, Obligation } from '../types/finance';
import {
  getAccounts, getCategories, getAllTransactions,
  getCurrentBudgetPeriod, getPurposeFunds, getObligations,
} from '../api';
import type { ApiAccount, ApiCategory, ApiTransaction, ApiBudgetPeriod, ApiPurposeFund, ApiObligation } from '../api/types';

function mapAccount(a: ApiAccount): Account {
  return {
    id: String(a.id),
    name: a.name,
    kind: a.kind,
    balance: a.balance,
    balanceAt: new Date(),
    status: 'known',
  };
}

function mapPurposeFund(pf: ApiPurposeFund): PurposeFund {
  return {
    id: String(pf.id),
    accountId: String(pf.account_id),
    purpose: pf.purpose,
    isProtected: pf.is_protected,
    amount: pf.amount,
    status: 'known',
  };
}

function mapTransaction(t: ApiTransaction, categoryMap: Map<number, string>): Transaction {
  // For income: positive ledger entry = receiving account
  // For expense: negative ledger entry = paying account
  // Pick the account with the largest absolute signed_amount as the "primary" account
  const primary = t.ledger_entries.reduce(
    (best, e) => Math.abs(e.signed_amount) > Math.abs(best.signed_amount) ? e : best,
    t.ledger_entries[0] ?? { account_id: 0, signed_amount: 0 }
  );

  const typeMap: Record<string, Transaction['type']> = {
    income: 'income',
    expense: 'expense',
    internal_transfer: 'internal_transfer',
    card_payment: 'card_payment',
  };

  return {
    id: String(t.id),
    date: new Date(t.occurred_on),
    type: typeMap[t.kind] ?? 'expense',
    amount: t.amount,
    // 서버가 연결된 전체 환불 행으로 계산한 순액. 환불 행은 원거래 순액에 이미 반영돼 있다.
    netAmount: t.net_amount,
    // 환불은 받은 날의 기간에만 음수로 반영된다 (원거래 기간은 그대로).
    periodAmount: t.period_amount,
    isRefundRow: t.original_id !== null,
    unconfirmedCancel: t.unconfirmed_cancel === true,
    category: t.category_id !== null ? (categoryMap.get(t.category_id) ?? '미분류') : (t.merchant ?? '미분류'),
    categoryId: t.category_id,
    accountId: String(primary.account_id),
  };
}

function mapBudget(alloc: ApiBudgetPeriod['allocations'][number], period: ApiBudgetPeriod, categoryMap: Map<number, string>): Budget {
  return {
    id: String(alloc.id),
    category: categoryMap.get(alloc.category_id) ?? `카테고리 #${alloc.category_id}`,
    periodStart: new Date(period.start_date),
    periodEnd: new Date(period.end_date),
    targetAmount: alloc.total_budget,
    recognizedExpense: alloc.recognized_expense,
  };
}

function mapObligation(o: ApiObligation, _categoryMap: Map<number, string>): Obligation {
  return {
    id: String(o.id),
    sourceTransactionId: o.transaction_id !== null ? String(o.transaction_id) : undefined,
    description: o.description,
    remainingAmount: o.remaining_amount,
    dueDate: o.due_date ? new Date(o.due_date) : null,
    accountId: String(o.account_id),
    status: 'known',
  };
}

export interface FinancialDataState {
  state: FinancialState;
  setState: (s: FinancialState) => void;
  loading: boolean;
  error: string | null;
  reload: () => void;
  currentPeriod: ApiBudgetPeriod | null;
}

const EMPTY: FinancialState = {
  accounts: [],
  purposeFunds: [],
  transactions: [],
  budgets: [],
  obligations: [],
  referenceDate: new Date(),
};

export function useFinancialData(): FinancialDataState {
  const [state, setState] = useState<FinancialState>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentPeriod, setCurrentPeriod] = useState<ApiBudgetPeriod | null>(null);
  const initialDone = useRef(false);

  const load = useCallback(async () => {
    if (!initialDone.current) setLoading(true);
    setError(null);
    try {
      const [accounts, categories, transactions, period, purposeFunds, obligations] = await Promise.all([
        getAccounts(),
        getCategories(),
        getAllTransactions(200),
        getCurrentBudgetPeriod(),
        getPurposeFunds(),
        getObligations(false),
      ]);

      const categoryMap = new Map<number, string>(
        (categories as ApiCategory[]).map(c => [c.id, c.name])
      );

      setCurrentPeriod(period);

      setState({
        accounts: (accounts as ApiAccount[]).filter(a => a.active).map(mapAccount),
        purposeFunds: (purposeFunds as ApiPurposeFund[]).map(mapPurposeFund),
        transactions: (transactions as ApiTransaction[]).map(t => mapTransaction(t, categoryMap)),
        budgets: period
          ? (period as ApiBudgetPeriod).allocations.map(a => mapBudget(a, period, categoryMap))
          : [],
        obligations: (obligations as ApiObligation[]).map(o => mapObligation(o, categoryMap)),
        referenceDate: new Date(),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '데이터 로드 실패');
    } finally {
      initialDone.current = true;
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  return { state, setState, loading, error, reload: load, currentPeriod };
}
