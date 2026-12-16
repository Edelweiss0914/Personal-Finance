import { useCallback, useEffect, useRef, useState } from 'react';
import type { FinancialState, Account, PurposeFund, Transaction, Budget, Obligation, CardSummary, PaymentPlanItem } from '../types/finance';
import {
  getAccounts, getCategories, getAllTransactions,
  getCurrentBudgetPeriod, getPurposeFunds, getObligations,
  getCards, getCardStatements, getPaymentPlans,
} from '../api';
import type {
  ApiAccount, ApiCategory, ApiTransaction, ApiBudgetPeriod, ApiPurposeFund, ApiObligation,
  ApiCard, ApiCardStatement, ApiPaymentPlan,
} from '../api/types';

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
    remaining: alloc.remaining,
    // 예산 사용에 반영된 거래 ID. 서버가 기록을 주지 않으면 빈 목록이 아니라 '근거 없음(undefined)'.
    usageTransactionIds: alloc.movements
      ? alloc.movements.filter(mv => mv.kind === 'usage' && mv.transaction_id !== null).map(mv => String(mv.transaction_id))
      : undefined,
  };
}

function mapPaymentPlan(p: ApiPaymentPlan): PaymentPlanItem {
  return {
    id: String(p.id),
    name: p.name,
    expectedAmount: p.expected_amount,
    dueDate: p.due_date,
    state: p.state,
    transactionId: p.transaction_id !== null ? String(p.transaction_id) : null,
    refundCheckNeeded: p.refund_check_needed,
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

/** 카드별 미납·결제일. 대조·납부 연결이 확인되지 않은 명세서는 미납 합계에서 빼고 개수로만 알린다. */
export function buildCardSummaries(cards: ApiCard[], statements: ApiCardStatement[]): CardSummary[] {
  return cards.filter(c => c.active).map(c => {
    const mine = statements.filter(s => s.card_id === c.id);
    const verified = mine.filter(s => s.status !== 'pending' && s.reconciled && !s.payment_unconfirmed);
    const open = verified.filter(s => s.remaining_amount > 0);
    const dues = open.map(s => s.due_date).filter((d): d is string => d !== null).sort();
    return {
      cardId: String(c.id),
      name: c.name,
      settlementAccountId: String(c.settlement_account_id),
      liabilityAccountId: String(c.liability_account_id),
      outstanding: open.reduce((sum, s) => sum + s.remaining_amount, 0),
      nextDueDate: dues[0] ?? null,
      unverifiedCount: mine.filter(s => s.status !== 'pending' && !(s.reconciled && !s.payment_unconfirmed)).length,
      recheckCount: mine.filter(s => s.refund_recheck_required).length,
    };
  });
}

export interface FinancialDataState {
  state: FinancialState;
  setState: (s: FinancialState) => void;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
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
  // 가장 최근에 시작한 요청만 화면에 반영한다 (늦게 끝난 이전 응답이 최신 값을 덮어쓰지 않게).
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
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

      // 카드·납부 예정 자료는 따로 읽는다: 실패해도 다른 화면은 그대로, 0원이 아니라 '읽지 못함'으로 표시한다.
      let cardSummaries: CardSummary[] | null = null;
      try {
        const [cards, statements] = await Promise.all([getCards(), getCardStatements()]);
        cardSummaries = buildCardSummaries(cards, statements);
      } catch {
        cardSummaries = null;
      }
      let paymentPlans: PaymentPlanItem[] | null = null;
      try {
        paymentPlans = (await getPaymentPlans()).items.map(mapPaymentPlan);
      } catch {
        paymentPlans = null;
      }

      if (my !== seq.current) return;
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
        cards: cardSummaries,
        paymentPlans,
        coreLoad: 'ok',
      });
    } catch (e) {
      if (my !== seq.current) return;
      setError(e instanceof Error ? e.message : '데이터 로드 실패');
      // 이전 응답을 그대로 보여주되 최신 확정값으로 쓰지 못하게 표시한다.
      setState(prev => ({ ...prev, coreLoad: 'failed' }));
    } finally {
      if (my === seq.current) {
        initialDone.current = true;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  return { state, setState, loading, error, reload: load, currentPeriod };
}
