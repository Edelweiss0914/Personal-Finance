import type { Account, PurposeFund, Obligation, Budget, FinancialState, Transaction } from '../types/finance';

/**
 * Sum of all account balances.
 * Returns null if any account has unknown balance (null !== 0).
 */
export function totalBalance(accounts: Account[]): number | null {
  for (const a of accounts) {
    if (a.balance === null) return null;
  }
  return accounts.reduce((sum, a) => sum + (a.balance as number), 0);
}

/**
 * Sum of all protected purpose fund amounts.
 * Returns null if any protected fund has unknown amount.
 */
export function protectedAmount(purposeFunds: PurposeFund[]): number | null {
  const protected_ = purposeFunds.filter(f => f.isProtected);
  for (const f of protected_) {
    if (f.amount === null) return null;
  }
  return protected_.reduce((sum, f) => sum + (f.amount as number), 0);
}

/**
 * Sum of all outstanding obligations.
 * Returns null if calculation cannot proceed (empty is 0).
 */
export function totalObligations(obligations: Obligation[]): number | null {
  return obligations.reduce((sum, o) => sum + o.remainingAmount, 0);
}

/**
 * Remaining budget coverage needed: E
 *
 * For each budget:
 *   remaining = max(targetAmount - recognizedExpense, 0)
 *   subtract any obligation linked to this budget (not yet recognized as expense)
 *   to avoid double-deducting obligations already in U
 *
 * Rule: if an obligation has a budgetId, it represents future spending not yet
 * recognized in recognizedExpense. We subtract it from remaining to avoid
 * counting both E and U for the same future spending.
 *
 * If an obligation is already reflected in recognizedExpense (card expense recognized),
 * do NOT subtract it again here — the recognizedExpense already reduced E.
 *
 * Returns null if any linked obligation creates unresolvable ambiguity.
 */
export function remainingBudgetCoverage(
  budgets: Budget[],
  obligations: Obligation[]
): number | null {
  let total = 0;

  for (const budget of budgets) {
    const remaining = Math.max(budget.targetAmount - budget.recognizedExpense, 0);

    // Obligations linked to this budget that are NOT yet recognized as expense
    // (i.e., they are in U and represent future/pending spending for this budget)
    const linkedObligations = obligations.filter(o => o.budgetId === budget.id);

    // Subtract linked obligations from remaining budget coverage needed
    // These are already counted in U, so we don't want to double-count in E
    const linkedSum = linkedObligations.reduce((sum, o) => sum + o.remainingAmount, 0);

    const budgetContribution = Math.max(remaining - linkedSum, 0);
    total += budgetContribution;
  }

  return total;
}

export interface FreeAmountResult {
  amount: number | null;
  isPending: boolean;
  reasons: string[];
}

/**
 * Free unallocated amount: B - P - U - E
 *
 * isPending = true if any input is null/unknown.
 */
export function freeAmount(state: FinancialState): FreeAmountResult {
  const reasons: string[] = [];

  const B = totalBalance(state.accounts);
  const P = protectedAmount(state.purposeFunds);
  const U = totalObligations(state.obligations);
  const E = remainingBudgetCoverage(state.budgets, state.obligations);

  if (B === null) reasons.push('계좌 잔액 미확인');
  if (P === null) reasons.push('보호 자금 미확인');
  if (U === null) reasons.push('미결제 의무 미확인');
  if (E === null) reasons.push('남은 예산 미확인');

  const isPending = reasons.length > 0;

  if (isPending) {
    return { amount: null, isPending, reasons };
  }

  const amount = (B as number) - (P as number) - (U as number) - (E as number);
  return { amount, isPending: false, reasons: [] };
}

/**
 * Budget overrun amount for a given budget (0 if not overrun).
 */
export function budgetOverrun(budget: Budget): number {
  return Math.max(budget.recognizedExpense - budget.targetAmount, 0);
}

/**
 * Total income from transactions in a date range.
 */
export function totalIncome(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): number {
  return transactions
    .filter(t => t.type === 'income' && t.date >= from && t.date <= to)
    .reduce((sum, t) => sum + periodAmount(t), 0);
}

/**
 * Amount a row contributes to confirmed totals of ITS OWN date: the original's overall net
 * (principal minus ALL linked refunds). Used only where the net-on-original-date rule applies
 * ("오늘 소비"). Refund rows and unlinked old cancellations contribute 0.
 * Month / pay-period totals use periodAmount() instead.
 */
export function countedAmount(t: Transaction): number {
  if (t.isRefundRow || t.unconfirmedCancel) return 0;
  return t.netAmount ?? t.amount;
}

/**
 * Signed amount a row adds to a calendar-month / pay-period total on its own date.
 * The server's period_amount wins (expense original = principal, linked expense refund = negative
 * refund on the refund date). Rows without it (older data) fall back to the overall net on the
 * original date, with refund rows at 0. Unlinked old cancellations are always 0 (reported separately).
 */
export function periodAmount(t: Transaction): number {
  if (t.unconfirmedCancel) return 0;
  if (t.periodAmount !== undefined) return t.periodAmount;
  if (t.isRefundRow) return 0;
  return t.netAmount ?? t.amount;
}

/** Expense rows that take part in month / pay-period totals: originals AND linked refund rows. */
function isPeriodSpending(t: Transaction): boolean {
  return t.type === 'expense' && !t.unconfirmedCancel;
}

export interface SpendingBreakdown {
  /** 실제 지출 (양수 기여 합계) */
  spent: number;
  /** 받은 환불 (음수 기여의 절댓값 합계) */
  refunded: number;
  /** 순소비 = spent - refunded. 마이너스를 0으로 자르지 않는다. */
  net: number;
  /** 0이 아닌 기여가 있는 지출 행 수 (0이면 "지출 내역 없음") */
  rows: number;
}

/** Actual spending, received refunds and net inside a date range, kept separate. */
export function spendingBreakdown(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): SpendingBreakdown {
  const out: SpendingBreakdown = { spent: 0, refunded: 0, net: 0, rows: 0 };
  if (!isValidRange(from, to)) return out;
  for (const t of transactions) {
    if (!isValidDate(t.date) || !isPeriodSpending(t) || t.date < from || t.date > to) continue;
    const v = periodAmount(t);
    if (v === 0) continue;
    out.rows += 1;
    if (v > 0) out.spent += v; else out.refunded += -v;
    out.net += v;
  }
  return out;
}

/** Same breakdown per calendar month (key 'YYYY-MM', ascending), UTC month like monthlyTotals. */
export function monthlySpendingBreakdown(
  transactions: FinancialState['transactions']
): { month: string; spent: number; refunded: number; net: number }[] {
  const map = new Map<string, { spent: number; refunded: number; net: number }>();
  for (const t of transactions) {
    if (!isValidDate(t.date) || !isPeriodSpending(t)) continue;
    const v = periodAmount(t);
    if (v === 0) continue;
    const month = t.date.toISOString().slice(0, 7);
    const e = map.get(month) ?? { spent: 0, refunded: 0, net: 0 };
    if (v > 0) e.spent += v; else e.refunded += -v;
    e.net += v;
    map.set(month, e);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, v]) => ({ month, ...v }));
}

/**
 * Number of unlinked old cancellations (income/expense) whose totals cannot be confirmed.
 * Without a range every row is counted; with a range only rows dated inside it.
 */
export function unconfirmedCancelCount(
  transactions: FinancialState['transactions'],
  from?: Date,
  to?: Date
): number {
  return transactions.filter(t => {
    if (!t.unconfirmedCancel || (t.type !== 'income' && t.type !== 'expense')) return false;
    if (from === undefined || to === undefined) return true;
    return isValidDate(t.date) && t.date >= from && t.date <= to;
  }).length;
}

/**
 * Single rule for "is this transaction spending?".
 * Only a normal expense counts. card_payment settles debt already recognized at
 * approval time, internal_transfer moves money, income is not spending.
 * Dashboard, charts and budget usage must all use this predicate.
 * Refund rows are never spending (their effect is already in the original's net) and
 * unlinked old cancellations are unconfirmed, not confirmed spending.
 */
export function isSpending(t: Transaction): boolean {
  return t.type === 'expense' && !t.isRefundRow && !t.unconfirmedCancel;
}

/** True only for a real Date with a finite time value. */
export function isValidDate(d: unknown): d is Date {
  return d instanceof Date && Number.isFinite(d.getTime());
}

/** True only when both bounds are real dates and start <= end. */
export function isValidRange(from: unknown, to: unknown): boolean {
  return isValidDate(from) && isValidDate(to) && from.getTime() <= to.getTime();
}

/** Number of transactions whose date is not a valid Date (excluded from date-based aggregates). */
export function countInvalidDates(transactions: FinancialState['transactions']): number {
  return transactions.filter(t => !isValidDate(t.date)).length;
}

/**
 * Net spending in a date range (excludes internal_transfer and card_payment): original principal on
 * its own date plus linked refunds as negatives on the REFUND date. May be below 0.
 */
export function totalExpense(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): number {
  return transactions
    .filter(t => isPeriodSpending(t) && t.date >= from && t.date <= to)
    .reduce((sum, t) => sum + periodAmount(t), 0);
}

/**
 * Net spending per category inside a date range. Uncategorised rows use '미분류'.
 * Zero-sum categories are omitted; negative categories (refunds only) keep their sign.
 */
export function expenseByCategory(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): { name: string; value: number }[] {
  // An invalid range or date makes every comparison false, which would otherwise
  // let the row through; reject explicitly instead of mixing it into a period.
  if (!isValidRange(from, to)) return [];
  const map = new Map<string, number>();
  for (const t of transactions) {
    if (!isValidDate(t.date)) continue;
    if (!isPeriodSpending(t) || t.date < from || t.date > to) continue;
    const name = t.category || '미분류';
    map.set(name, (map.get(name) ?? 0) + periodAmount(t));
  }
  return Array.from(map.entries())
    .filter(([, v]) => v !== 0)
    .map(([name, value]) => ({ name, value }));
}

/**
 * Calendar-month income and spending totals (key 'YYYY-MM', ascending).
 * Month is taken from the UTC date string, matching how dates are parsed from
 * the API's date-only strings.
 */
export function monthlyTotals(
  transactions: FinancialState['transactions']
): { month: string; income: number; expense: number }[] {
  const map = new Map<string, { income: number; expense: number }>();
  for (const t of transactions) {
    if (!isValidDate(t.date)) continue;
    const month = t.date.toISOString().slice(0, 7);
    const entry = map.get(month) ?? { income: 0, expense: 0 };
    if (t.type === 'income') entry.income += periodAmount(t);
    else if (isPeriodSpending(t)) entry.expense += periodAmount(t);
    map.set(month, entry);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, v]) => ({ month, ...v }));
}

/**
 * Today's expenses (expense type only). Kept on its own rule on purpose: today's ORIGINAL
 * spending at its overall net. A refund received today for an earlier day's purchase is NOT
 * subtracted here (that would be a different, separately approved "오늘 순소비").
 */
export function todayExpense(
  transactions: FinancialState['transactions'],
  referenceDate: Date
): number {
  const start = new Date(referenceDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(referenceDate);
  end.setHours(23, 59, 59, 999);
  return transactions
    .filter(t => isSpending(t) && t.date >= start && t.date <= end)
    .reduce((sum, t) => sum + countedAmount(t), 0);
}
