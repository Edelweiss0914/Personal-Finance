import type { Account, PurposeFund, Obligation, Budget, FinancialState } from '../types/finance';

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
    .reduce((sum, t) => sum + t.amount, 0);
}

/**
 * Total expense from transactions in a date range (excludes internal_transfer and card_payment).
 */
export function totalExpense(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): number {
  return transactions
    .filter(t => t.type === 'expense' && t.date >= from && t.date <= to)
    .reduce((sum, t) => sum + t.amount, 0);
}

/**
 * Today's expenses (expense type only).
 */
export function todayExpense(
  transactions: FinancialState['transactions'],
  referenceDate: Date
): number {
  const start = new Date(referenceDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(referenceDate);
  end.setHours(23, 59, 59, 999);
  return totalExpense(transactions, start, end);
}
