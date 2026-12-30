import { useCallback, useEffect, useRef, useState } from 'react';
import type { FinancialState, Account, PurposeFund, Transaction, Budget, Obligation, CardSummary, PaymentPlanItem } from '../types/finance';
import {
  getAccounts, getCategories, getAllTransactions,
  getBudgetPeriodContext, getPurposeFunds, getObligations,
  getCards, getCardStatements, getPaymentPlans, getBudgetCorrections,
} from '../api';
import type {
  ApiAccount, ApiCategory, ApiTransaction, ApiBudgetPeriod, ApiPurposeFund, ApiObligation,
  ApiCard, ApiCardStatement, ApiPaymentPlan, ApiCorrectionEvent,
} from '../api/types';

function mapAccount(a: ApiAccount): Account {
  return {
    id: String(a.id),
    name: a.name,
    kind: a.kind,
    balance: a.balance,
    balanceAt: new Date(),
    status: 'known',
    // D031: 서버에 저장된 설정. 값이 true일 때만 포함한다(없거나 false면 포함 아님).
    includeInSpendable: a.include_in_spendable === true,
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

/** 미해결 보류 목록 조회 한도. 이 한도만큼 받으면 전체인지 알 수 없으므로 0건으로 보지 않는다. */
export const HELD_CORRECTION_LIMIT = 1000;

/** 미해결 보류 이력. unreadable이면 읽지 못했거나(read_failed) 일부만 받아(incomplete) 전체를 모른다. */
export type HeldEvidence = { events: ApiCorrectionEvent[] } | { unreadable: 'read_failed' | 'incomplete' };

/**
 * 이 예산(현재 기간·분류)에 영향을 주는 미해결 보류 건수. 이 예산으로 이어지는 확정 이월 경로
 * (rollover_source_id를 따라 올라간 조상 기간)에서 생긴 같은 분류의 보류만 센다.
 * 다른 분류의 보류, 경로와 무관한 옛 기간의 보류는 막지 않는다.
 * 같은 분류 보류가 있는데 경로가 끊김·순환·연결 정보 없음이면 0으로 추정하지 않고 null(path_unknown)로 둔다.
 */
export function countRelevantHeld(
  categoryId: number, period: ApiBudgetPeriod, periods: ApiBudgetPeriod[], evidence: HeldEvidence,
): { count: number | null; reason?: NonNullable<Budget['heldCorrectionsReason']> } {
  if ('unreadable' in evidence) return { count: null, reason: evidence.unreadable };
  const same = evidence.events.filter(e => e.category_id === categoryId);
  if (same.length === 0) return { count: 0 };
  const ancestors = new Set<number>();
  const seen = new Set<number>([period.id]);
  let cur: ApiBudgetPeriod = period;
  let complete = false;
  for (;;) {
    const src = cur.rollover_source_id;
    if (src === null) { complete = true; break; }          // 이월로 만들어지지 않은 기간: 조상 없음(확인된 끝)
    if (src === undefined) break;                           // 연결 정보를 받지 못함
    const next = periods.find(p => p.id === src);
    if (!next || seen.has(src)) break;                      // 끊김 또는 순환
    seen.add(src); ancestors.add(src); cur = next;
  }
  const relevant = same.filter(e => ancestors.has(e.period_id)).length;
  if (complete || relevant > 0) return { count: relevant };
  return { count: null, reason: 'path_unknown' };
}

function mapBudget(
  alloc: ApiBudgetPeriod['allocations'][number], period: ApiBudgetPeriod, periods: ApiBudgetPeriod[],
  categoryMap: Map<number, string>, held: HeldEvidence, essentialIds: Set<number>,
): Budget {
  const h = countRelevantHeld(alloc.category_id, period, periods, held);
  return {
    id: String(alloc.id),
    category: categoryMap.get(alloc.category_id) ?? `카테고리 #${alloc.category_id}`,
    categoryId: alloc.category_id,
    // D031: 예산 배정의 필수 여부는 그 카테고리에 저장된 '필수예산' 설정으로 판단한다.
    isEssential: essentialIds.has(alloc.category_id),
    periodStart: new Date(period.start_date),
    periodEnd: new Date(period.end_date),
    // total_budget은 서버가 계산한 유효 예산(새 배정 + 원본 이월 + 반영된 정정). 여기서 정정을 다시 더하지 않는다.
    targetAmount: alloc.total_budget,
    recognizedExpense: alloc.recognized_expense,
    remaining: alloc.remaining,
    allocated: alloc.allocated,
    carryIn: alloc.carry_in,
    correctionTotal: alloc.correction_total,
    balance: alloc.balance,
    overrun: alloc.overrun,
    heldCorrections: h.count,
    ...(h.reason ? { heldCorrectionsReason: h.reason } : {}),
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
    // 출금 계좌는 미납이 남은 명세서가 저장한 기준으로만 보인다(카드 설정을 나중에 바꿔도 과거 미납을 새 계좌로 오표시하지 않는다)
    const unpaid = mine.filter(s => s.status !== 'pending' && s.remaining_amount > 0 && s.settlement_account_id !== null);
    const basis = Array.from(new Set(unpaid.map(s => String(s.settlement_account_id)))).sort();
    const settlementAccountIds = basis.length > 0 ? basis : [String(c.settlement_account_id)];
    return {
      cardId: String(c.id),
      name: c.name,
      settlementAccountId: settlementAccountIds.length === 1 ? settlementAccountIds[0] : '',
      settlementAccountIds,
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
  lastUpdated: Date | null;
}

const EMPTY: FinancialState = {
  accounts: [],
  purposeFunds: [],
  transactions: [],
  budgets: [],
  obligations: [],
  referenceDate: new Date(),
};

function msUntilNextKoreaMidnight(): number {
  const now = Date.now();
  const koreaNow = now + 9 * 60 * 60 * 1000;
  const d = new Date(koreaNow);
  const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - 9 * 60 * 60 * 1000;
  return nextMidnight - now;
}

export function useFinancialData(): FinancialDataState {
  const [state, setState] = useState<FinancialState>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [currentPeriod, setCurrentPeriod] = useState<ApiBudgetPeriod | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const initialDone = useRef(false);
  // 가장 최근에 시작한 요청만 화면에 반영한다 (늦게 끝난 이전 응답이 최신 값을 덮어쓰지 않게).
  const seq = useRef(0);
  const loadingRef = useRef(false);
  const pendingRef = useRef(false);
  const unmountedRef = useRef(false);
  const loadFnRef = useRef<(() => void) | null>(null);

  const load = useCallback(async () => {
    const my = ++seq.current;
    pendingRef.current = false;
    loadingRef.current = true;
    if (!initialDone.current) setLoading(true);
    setError(null);
    try {
      const [accounts, categories, transactions, periodContext, purposeFunds, obligations] = await Promise.all([
        getAccounts(),
        getCategories(undefined, { includeInactive: true }),
        getAllTransactions(200),
        getBudgetPeriodContext(),
        getPurposeFunds(),
        getObligations(false),
      ]);
      const { period, periods } = periodContext;

      const categoryMap = new Map<number, string>(
        (categories as ApiCategory[]).map(c => [c.id, c.name])
      );
      const essentialIds = new Set<number>(
        (categories as ApiCategory[]).filter(c => c.is_essential === true).map(c => c.id)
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

      // 마감 뒤 정정 중 아직 반영되지 않은(보류) 건: 실패하거나 한도만큼 받아 전체를 알 수 없으면 null(미확인).
      let held: HeldEvidence = { unreadable: 'read_failed' };
      if (period) {
        try {
          const rows = await getBudgetCorrections({ status: 'held', limit: HELD_CORRECTION_LIMIT });
          held = Array.isArray(rows)
            ? (rows.length < HELD_CORRECTION_LIMIT ? { events: rows } : { unreadable: 'incomplete' })
            : { unreadable: 'read_failed' };
        } catch {
          held = { unreadable: 'read_failed' };
        }
      }

      if (my !== seq.current) return;
      const now = new Date();
      setCurrentPeriod(period);
      setState({
        accounts: (accounts as ApiAccount[]).filter(a => a.active).map(mapAccount),
        purposeFunds: (purposeFunds as ApiPurposeFund[]).map(mapPurposeFund),
        transactions: (transactions as ApiTransaction[]).map(t => mapTransaction(t, categoryMap)),
        budgets: period
          ? (period as ApiBudgetPeriod).allocations.map(a => mapBudget(a, period, periods, categoryMap, held, essentialIds))
          : [],
        obligations: (obligations as ApiObligation[]).map(o => mapObligation(o, categoryMap)),
        referenceDate: now,
        cards: cardSummaries,
        paymentPlans,
        coreLoad: 'ok',
      });
      setLastUpdated(now);
    } catch (e) {
      if (my !== seq.current) return;
      setError(e instanceof Error ? e.message : '데이터 로드 실패');
      // 이전 응답을 그대로 보여주되 최신 확정값으로 쓰지 못하게 표시한다.
      setState(prev => ({ ...prev, coreLoad: 'failed' }));
    } finally {
      if (my === seq.current) {
        initialDone.current = true;
        setLoading(false);
        loadingRef.current = false;
        if (pendingRef.current && !unmountedRef.current && navigator.onLine && document.visibilityState === 'visible') {
          pendingRef.current = false;
          loadFnRef.current?.();
        }
      }
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    loadFnRef.current = load;
    void load();
    return () => {
      unmountedRef.current = true;
      ++seq.current;
      loadingRef.current = false;
      pendingRef.current = false;
      loadFnRef.current = null;
    };
  }, [load]);

  useEffect(() => {
    const handleAutoTrigger = () => {
      if (unmountedRef.current) return;
      if (!navigator.onLine || document.visibilityState !== 'visible') return;
      if (loadingRef.current) return;
      loadFnRef.current?.();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') handleAutoTrigger();
    };
    window.addEventListener('focus', handleAutoTrigger);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleAutoTrigger);
    return () => {
      window.removeEventListener('focus', handleAutoTrigger);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleAutoTrigger);
    };
  }, []);

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const ms = msUntilNextKoreaMidnight();
      timerId = setTimeout(() => {
        if (unmountedRef.current) return;
        if (!loadingRef.current && navigator.onLine && document.visibilityState === 'visible') {
          loadFnRef.current?.();
        } else if (loadingRef.current && navigator.onLine && document.visibilityState === 'visible') {
          pendingRef.current = true;
        }
        schedule();
      }, ms);
    };
    schedule();
    return () => { if (timerId !== null) clearTimeout(timerId); };
  }, []);


  return { state, setState, loading, error, reload: load, currentPeriod, lastUpdated };
}
