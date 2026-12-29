import { describe, it, expect } from 'vitest';
import {
  totalBalance,
  protectedAmount,
  totalObligations,
  remainingBudgetCoverage,
  freeAmount,
  isSpending,
  totalExpense,
  todayExpense,
  expenseByCategory,
  monthlyTotals,
  countInvalidDates,
  isValidRange,
  totalIncome,
  unconfirmedCancelCount,
  spendingBreakdown,
  monthlySpendingBreakdown,
  spendableAmount,
  spendableScopeFromFlags,
} from '../logic/calculations';
import type { SpendableScope } from '../logic/calculations';
import type { Account, PurposeFund, Budget, Obligation, FinancialState, Transaction, CardSummary, PaymentPlanItem } from '../types/finance';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeAccount(id: string, balance: number | null): Account {
  return {
    id,
    name: id,
    kind: 'checking',
    balance,
    balanceAt: new Date('2026-12-15'),
    status: 'demo',
  };
}

function makeProtectedFund(id: string, accountId: string, amount: number | null): PurposeFund {
  return { id, accountId, purpose: id, isProtected: true, amount, status: 'demo' };
}

function makeBudget(id: string, target: number, recognized: number): Budget {
  return {
    id,
    category: id,
    periodStart: new Date('2026-12-10'),
    periodEnd: new Date('2027-01-09'),
    targetAmount: target,
    recognizedExpense: recognized,
  };
}

function makeObligation(id: string, amount: number, budgetId?: string): Obligation {
  return {
    id,
    description: id,
    remainingAmount: amount,
    dueDate: null,
    accountId: 'acc-kb',
    budgetId,
    status: 'demo',
  };
}

function makeState(
  balance: number,
  protected_: number,
  budgets: Budget[],
  obligations: Obligation[]
): FinancialState {
  return {
    accounts: [makeAccount('acc', balance)],
    purposeFunds: [makeProtectedFund('pf', 'acc', protected_)],
    transactions: [],
    budgets,
    obligations,
    referenceDate: new Date('2026-12-15'),
  };
}

// ── Scenario A: Card expense double-deduct prevention ─────────────────────────
// B=1000, P=200, budget target=300, card expense recognized=100, obligation U=100
// The obligation covers the SAME card expense already in recognizedExpense.
// So obligation has NO budgetId (already recognized → don't subtract from E).
// E = max(300-100, 0) - 0 (no linked obligation) = 200
// freeAmount = 1000 - 200 - 100 - 200 = 500
describe('Scenario A: card expense double-deduct prevention', () => {
  const budget = makeBudget('b1', 300, 100); // recognized=100
  const obligation = makeObligation('obl1', 100); // no budgetId → already recognized

  it('E = 200 (remaining budget, no double subtract)', () => {
    expect(remainingBudgetCoverage([budget], [obligation])).toBe(200);
  });

  it('freeAmount = 500 before card payment', () => {
    const state = makeState(1000, 200, [budget], [obligation]);
    const result = freeAmount(state);
    expect(result.isPending).toBe(false);
    expect(result.amount).toBe(500);
  });

  it('freeAmount = 500 after card payment (B=900, U=0)', () => {
    // After paying card: balance drops 100, obligation gone
    const state: FinancialState = {
      accounts: [makeAccount('acc', 900)],
      purposeFunds: [makeProtectedFund('pf', 'acc', 200)],
      transactions: [],
      budgets: [budget], // recognizedExpense still 100
      obligations: [], // obligation cleared
      referenceDate: new Date('2026-12-15'),
    };
    const result = freeAmount(state);
    expect(result.isPending).toBe(false);
    expect(result.amount).toBe(500);
  });
});

// ── Scenario B: Pre-expense obligation linked to budget ───────────────────────
// B=1000, P=200, budget target=300, recognizedExpense=0
// Obligation 100 IS linked to budget (not yet recognized as expense)
// E = max(300-0, 0) - 100 (linked) = 200
// U = 100
// freeAmount = 1000 - 200 - 100 - 200 = 500
describe('Scenario B: pre-expense obligation with budget link', () => {
  const budget = makeBudget('b1', 300, 0); // nothing recognized yet
  const obligation = makeObligation('obl1', 100, 'b1'); // linked to budget

  it('E = 200 (linked obligation subtracted from remaining)', () => {
    expect(remainingBudgetCoverage([budget], [obligation])).toBe(200);
  });

  it('U = 100', () => {
    expect(totalObligations([obligation])).toBe(100);
  });

  it('freeAmount = 500', () => {
    const state = makeState(1000, 200, [budget], [obligation]);
    const result = freeAmount(state);
    expect(result.isPending).toBe(false);
    expect(result.amount).toBe(500);
  });
});

// ── Scenario C: Budget overrun ────────────────────────────────────────────────
// B=1000, P=200, budget=300, card expense=350 (recognized), U=350
// E = max(300-350, 0) = 0
// freeAmount = 1000 - 200 - 350 - 0 = 450
describe('Scenario C: budget overrun', () => {
  const budget = makeBudget('b1', 300, 350); // overrun by 50
  const obligation = makeObligation('obl1', 350); // no budgetId (already recognized)

  it('E = 0 (no negative E)', () => {
    expect(remainingBudgetCoverage([budget], [obligation])).toBe(0);
  });

  it('freeAmount = 450', () => {
    const state = makeState(1000, 200, [budget], [obligation]);
    const result = freeAmount(state);
    expect(result.isPending).toBe(false);
    expect(result.amount).toBe(450);
  });
});

// ── Scenario D: Misc validations ──────────────────────────────────────────────
describe('Scenario D: misc validations', () => {
  it('internal transfer does not change total balance', () => {
    // Two accounts: transfer 100 from A to B
    const before = [makeAccount('a', 500), makeAccount('b', 300)];
    const after = [makeAccount('a', 400), makeAccount('b', 400)];
    expect(totalBalance(before)).toBe(totalBalance(after));
  });

  it('purpose fund does not inflate total balance (totalBalance uses accounts only)', () => {
    const accounts = [makeAccount('acc', 1000)];
    const funds: PurposeFund[] = [makeProtectedFund('pf', 'acc', 300)];
    // totalBalance only sums accounts — funds are sub-allocations, not separate assets
    expect(totalBalance(accounts)).toBe(1000);
    // protectedAmount is deducted separately in freeAmount
    expect(protectedAmount(funds)).toBe(300);
  });

  it('unknown balance returns null, not 0', () => {
    const accounts = [makeAccount('acc1', 500), makeAccount('acc2', null)];
    expect(totalBalance(accounts)).toBeNull();
  });

  it('unknown balance causes freeAmount to be pending', () => {
    const state: FinancialState = {
      accounts: [makeAccount('acc', null)],
      purposeFunds: [],
      transactions: [],
      budgets: [],
      obligations: [],
      referenceDate: new Date('2026-12-15'),
    };
    const result = freeAmount(state);
    expect(result.isPending).toBe(true);
    expect(result.amount).toBeNull();
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('zero balance is different from unknown', () => {
    const zeroAccounts = [makeAccount('acc', 0)];
    const unknownAccounts = [makeAccount('acc', null)];
    expect(totalBalance(zeroAccounts)).toBe(0);
    expect(totalBalance(unknownAccounts)).toBeNull();
  });

  it('obligations outside current period still count in U', () => {
    const oldObligation = makeObligation('old', 500); // no period restriction
    expect(totalObligations([oldObligation])).toBe(500);
  });
});


// ── A: 카드 납부는 소비가 아니다 (PLAN R1, P0-1) ─────────────────────────────

function makeTx(
  id: string,
  type: Transaction['type'],
  amount: number,
  date: string,
  category = '식비',
): Transaction {
  return { id, date: new Date(date), type, amount, category, categoryId: 1, accountId: 'a' };
}

describe('Scenario A-1: card payment is not spending', () => {
  const from = new Date('2026-12-10');
  const to = new Date('2027-01-09');
  // 승인 12,000 → 같은 분류 부분납부 5,000 → 잔액 7,000
  const txs = [
    makeTx('1', 'expense', 12_000, '2026-12-12'),
    makeTx('2', 'card_payment', 5_000, '2026-12-13'),
    makeTx('3', 'card_payment', 7_000, '2026-12-14'),
  ];

  it('isSpending only accepts expense', () => {
    expect(isSpending(makeTx('x', 'expense', 1, '2026-12-12'))).toBe(true);
    expect(isSpending(makeTx('x', 'card_payment', 1, '2026-12-12'))).toBe(false);
    expect(isSpending(makeTx('x', 'internal_transfer', 1, '2026-12-12'))).toBe(false);
    expect(isSpending(makeTx('x', 'income', 1, '2026-12-12'))).toBe(false);
  });

  it('summary, category chart and monthly chart agree (12,000)', () => {
    expect(totalExpense(txs, from, to)).toBe(12_000);
    expect(expenseByCategory(txs, from, to)).toEqual([{ name: '식비', value: 12_000 }]);
    const dec = monthlyTotals(txs).find(m => m.month === '2026-12');
    expect(dec?.expense).toBe(12_000);
  });

  it('today expense ignores a payment made today', () => {
    expect(todayExpense(txs, new Date('2026-12-13T12:00:00+09:00'))).toBe(0);
  });

  it('payment alone in a later month counts as zero spending', () => {
    const next = [makeTx('9', 'card_payment', 12_000, '2027-01-12')];
    expect(totalExpense(next, new Date('2027-01-10'), new Date('2027-02-09'))).toBe(0);
    expect(expenseByCategory(next, new Date('2027-01-10'), new Date('2027-02-09'))).toEqual([]);
    expect(monthlyTotals(next)).toEqual([{ month: '2027-01', income: 0, expense: 0 }]);
  });

  it('internal transfer and uncategorised rows', () => {
    const mixed = [
      makeTx('1', 'internal_transfer', 50_000, '2026-12-12'),
      { ...makeTx('2', 'expense', 3_000, '2026-12-12'), category: '' },
      makeTx('3', 'income', 100_000, '2026-12-11'),
    ];
    expect(totalExpense(mixed, from, to)).toBe(3_000);
    expect(expenseByCategory(mixed, from, to)).toEqual([{ name: '미분류', value: 3_000 }]);
    expect(monthlyTotals(mixed)).toEqual([{ month: '2026-12', income: 100_000, expense: 3_000 }]);
  });
});

describe('A follow-up 3: invalid dates never throw or mix into totals', () => {
  const from = new Date('2026-12-10');
  const to = new Date('2027-01-09');
  const bad = { ...makeTx('b', 'expense', 9_000, '2026-12-12'), date: new Date('not-a-date') };
  const good = makeTx('g', 'expense', 2_000, '2026-12-12');

  it('mixed valid/invalid: invalid row is excluded everywhere, no exception', () => {
    const rows = [good, bad, { ...bad, id: 'b2', type: 'card_payment' as const }, { ...bad, id: 'b3', type: 'internal_transfer' as const }];
    expect(() => monthlyTotals(rows)).not.toThrow();
    expect(monthlyTotals(rows)).toEqual([{ month: '2026-12', income: 0, expense: 2_000 }]);
    expect(expenseByCategory(rows, from, to)).toEqual([{ name: '식비', value: 2_000 }]);
    expect(totalExpense(rows, from, to)).toBe(2_000);
    expect(countInvalidDates(rows)).toBe(3);
  });

  it('all invalid: empty results and a non-zero invalid count', () => {
    expect(monthlyTotals([bad])).toEqual([]);
    expect(expenseByCategory([bad], from, to)).toEqual([]);
    expect(countInvalidDates([bad])).toBe(1);
  });

  it('invalid period bounds return no aggregate instead of everything', () => {
    expect(expenseByCategory([good], new Date('x'), to)).toEqual([]);
    expect(expenseByCategory([good], from, new Date('x'))).toEqual([]);
  });

  it('reversed period (start after end) is reported as invalid, not as zero spending', () => {
    expect(isValidRange(from, to)).toBe(true);
    expect(isValidRange(to, from)).toBe(false);
    expect(isValidRange(new Date('x'), to)).toBe(false);
    expect(expenseByCategory([good], to, from)).toEqual([]);
  });
});

// ── M1-3: 환불은 원거래 순액으로만 반영한다 (모든 금액·날짜는 합성 예시) ──────────────
describe('M1-3 refund net aggregation', () => {
  const from = new Date('2026-12-10');
  const to = new Date('2027-01-09');
  const base = { category: '식비', categoryId: 1, accountId: 'a' } as const;
  const orig = (id: string, date: string, amount: number, netAmount: number): Transaction =>
    ({ ...base, id, date: new Date(date), type: 'expense', amount, netAmount });
  const refundRow = (id: string, date: string, amount: number): Transaction =>
    ({ ...base, id, date: new Date(date), type: 'expense', amount, netAmount: 0, isRefundRow: true });

  it('full cancel: spending, category, monthly and today are all 0 and the refund row is not added', () => {
    const txs = [orig('1', '2026-12-12', 30_000, 0), refundRow('2', '2026-12-14', 30_000)];
    expect(totalExpense(txs, from, to)).toBe(0);
    expect(expenseByCategory(txs, from, to)).toEqual([]);
    expect(monthlyTotals(txs)).toEqual([{ month: '2026-12', income: 0, expense: 0 }]);
    expect(todayExpense(txs, new Date('2026-12-14T12:00:00+09:00'))).toBe(0);
  });

  it('partial refund: every aggregate shows the same net (20,000)', () => {
    const txs = [orig('1', '2026-12-12', 30_000, 20_000), refundRow('2', '2026-12-12', 10_000)];
    expect(totalExpense(txs, from, to)).toBe(20_000);
    expect(expenseByCategory(txs, from, to)).toEqual([{ name: '식비', value: 20_000 }]);
    expect(monthlyTotals(txs)[0].expense).toBe(20_000);
    expect(todayExpense(txs, new Date('2026-12-12T12:00:00+09:00'))).toBe(20_000);
  });

  it("today's spending is today's originals' net; another day's refund received today is not mixed in", () => {
    const txs = [orig('1', '2026-12-10', 30_000, 20_000), refundRow('2', '2026-12-14', 10_000), orig('3', '2026-12-14', 5_000, 5_000)];
    expect(todayExpense(txs, new Date('2026-12-14T12:00:00+09:00'))).toBe(5_000);
    expect(isSpending(refundRow('2', '2026-12-14', 10_000))).toBe(false);
  });

  it('income cancel counts net income only; transfers and card payments stay excluded', () => {
    const inc: Transaction = { ...base, id: '1', date: new Date('2026-12-12'), type: 'income', amount: 50_000, netAmount: 0 };
    const incRefund: Transaction = { ...inc, id: '2', isRefundRow: true };
    const ok: Transaction = { ...inc, id: '3', netAmount: 7_000, amount: 7_000 };
    const tr: Transaction = { ...base, id: '4', date: new Date('2026-12-12'), type: 'internal_transfer', amount: 9_000, netAmount: 9_000 };
    const pay: Transaction = { ...tr, id: '5', type: 'card_payment' };
    expect(totalIncome([inc, incRefund, ok], from, to)).toBe(7_000);
    expect(totalExpense([tr, pay], from, to)).toBe(0);
    expect(monthlyTotals([inc, incRefund, ok]).map(m => m.income)).toEqual([7_000]);
  });

  it('rows without a net field keep using the principal (unchanged behaviour)', () => {
    const plain: Transaction = { ...base, id: '1', date: new Date('2026-12-12'), type: 'expense', amount: 4_000 };
    expect(totalExpense([plain], from, to)).toBe(4_000);
  });

  it('unlinked old cancellations are excluded from totals and counted, never shown as a confirmed 0', () => {
    const old: Transaction = { ...orig('1', '2026-12-12', 30_000, 0), unconfirmedCancel: true };
    const oldRev: Transaction = { ...orig('2', '2026-12-13', 30_000, 0), unconfirmedCancel: true };
    const elsewhere: Transaction = { ...orig('3', '2025-01-01', 1_000, 0), unconfirmedCancel: true };
    expect(totalExpense([old, oldRev], from, to)).toBe(0);
    expect(expenseByCategory([old, oldRev], from, to)).toEqual([]);
    expect(unconfirmedCancelCount([old, oldRev, elsewhere], from, to)).toBe(2);
    expect(unconfirmedCancelCount([old, oldRev, elsewhere])).toBe(3);
    expect(unconfirmedCancelCount([orig('9', '2026-12-12', 1, 1)], from, to)).toBe(0);
  });
});

// ── M1-4: 환불은 받은 날의 기간에 음수로 반영한다 (서버 period_amount 형태, 합성 예시) ──────
describe('M1-4 cross-period refund aggregation', () => {
  const base = { category: '식비', categoryId: 1, accountId: 'a' } as const;
  // 서버 규칙: 지출 원거래 = 원금(netAmount는 전체 환불 반영 후 순액), 환불 행 = -환불액
  const orig = (id: string, date: string, amount: number, netAmount: number): Transaction =>
    ({ ...base, id, date: new Date(date), type: 'expense', amount, netAmount, periodAmount: amount });
  const refundRow = (id: string, date: string, amount: number): Transaction =>
    ({ ...base, id, date: new Date(date), type: 'expense', amount, netAmount: 0, isRefundRow: true, periodAmount: -amount });
  const range = (a: string, b: string): [Date, Date] => [new Date(a), new Date(b)];

  it('different month and different pay period: original period stays 30,000 and only the refund period gets -10,000', () => {
    const txs = [orig('1', '2026-11-20', 30_000, 20_000), refundRow('2', '2026-12-12', 10_000)];
    expect(totalExpense(txs, ...range('2026-11-01', '2026-11-30'))).toBe(30_000);
    expect(totalExpense(txs, ...range('2026-12-01', '2026-12-31'))).toBe(-10_000);
    expect(totalExpense(txs, ...range('2026-11-10', '2026-12-09'))).toBe(30_000);
    expect(totalExpense(txs, ...range('2026-12-10', '2027-01-09'))).toBe(-10_000);
    expect(monthlyTotals(txs).map(m => [m.month, m.expense])).toEqual([['2026-11', 30_000], ['2026-12', -10_000]]);
  });

  it('same month / different pay period, and different month / same pay period, are independent axes', () => {
    const a = [orig('1', '2026-12-03', 30_000, 20_000), refundRow('2', '2026-12-12', 10_000)];
    expect(totalExpense(a, ...range('2026-12-01', '2026-12-31'))).toBe(20_000);
    expect(totalExpense(a, ...range('2026-12-01', '2026-12-09'))).toBe(30_000);
    expect(totalExpense(a, ...range('2026-12-10', '2026-12-31'))).toBe(-10_000);
    const b = [orig('1', '2026-12-31', 30_000, 20_000), refundRow('2', '2027-01-01', 10_000)]; // 연도 변경
    expect(totalExpense(b, ...range('2026-12-01', '2026-12-31'))).toBe(30_000);
    expect(totalExpense(b, ...range('2027-01-01', '2027-01-31'))).toBe(-10_000);
    expect(totalExpense(b, ...range('2026-12-10', '2027-01-09'))).toBe(20_000);
    expect(totalExpense(b, ...range('2027-01-01', '2027-01-01'))).toBe(-10_000); // 첫날
    expect(totalExpense(b, ...range('2026-12-31', '2026-12-31'))).toBe(30_000);  // 마지막 날
  });

  it('both same: nets out as before (20,000); refund inside range counts even with its original outside', () => {
    const txs = [orig('1', '2026-12-11', 30_000, 20_000), refundRow('2', '2026-12-12', 10_000)];
    expect(totalExpense(txs, ...range('2026-12-10', '2027-01-09'))).toBe(20_000);
    expect(totalExpense([txs[1]], ...range('2026-12-10', '2027-01-09'))).toBe(-10_000);
  });

  it('category list keeps negatives with their sign; zero-sum categories are omitted', () => {
    const txs = [
      refundRow('2', '2026-12-12', 10_000),
      { ...orig('3', '2026-12-13', 4_000, 4_000), category: '교통' },
      { ...orig('4', '2026-12-13', 6_000, 0), category: '의류' },
      { ...refundRow('5', '2026-12-14', 6_000), category: '의류' },
    ];
    const got = expenseByCategory(txs, ...range('2026-12-10', '2027-01-09'));
    expect(got).toEqual(expect.arrayContaining([{ name: '식비', value: -10_000 }, { name: '교통', value: 4_000 }]));
    expect(got.find(c => c.name === '의류')).toBeUndefined();
    expect(got).toHaveLength(2);
  });

  it('breakdown separates actual spending, received refunds and net; negatives are not clamped to 0', () => {
    const only = [refundRow('2', '2026-12-12', 10_000)];
    expect(spendingBreakdown(only, ...range('2026-12-10', '2027-01-09'))).toEqual({ spent: 0, refunded: 10_000, net: -10_000, rows: 1 });
    const zero = [orig('1', '2026-12-11', 10_000, 0), refundRow('2', '2026-12-12', 10_000)];
    expect(spendingBreakdown(zero, ...range('2026-12-10', '2027-01-09'))).toEqual({ spent: 10_000, refunded: 10_000, net: 0, rows: 2 });
    expect(spendingBreakdown([], ...range('2026-12-10', '2027-01-09'))).toEqual({ spent: 0, refunded: 0, net: 0, rows: 0 });
    expect(monthlySpendingBreakdown(only)).toEqual([{ month: '2026-12', spent: 0, refunded: 10_000, net: -10_000 }]);
  });

  it("today's spending keeps the existing rule: another day's refund received today is NOT subtracted", () => {
    const txs = [orig('1', '2026-12-10', 30_000, 20_000), refundRow('2', '2026-12-14', 10_000), orig('3', '2026-12-14', 5_000, 5_000)];
    expect(todayExpense(txs, new Date('2026-12-14T12:00:00+09:00'))).toBe(5_000);
    expect(todayExpense([refundRow('2', '2026-12-14', 10_000)], new Date('2026-12-14T12:00:00+09:00'))).toBe(0);
  });

  it('unlinked old cancellations and non-spending kinds still add 0', () => {
    const old: Transaction = { ...orig('1', '2026-12-12', 30_000, 0), unconfirmedCancel: true, periodAmount: 0 };
    const pay: Transaction = { ...orig('2', '2026-12-12', 9_000, 9_000), type: 'card_payment', periodAmount: 0 };
    expect(totalExpense([old, pay], ...range('2026-12-10', '2027-01-09'))).toBe(0);
    expect(spendingBreakdown([old, pay], ...range('2026-12-10', '2027-01-09')).rows).toBe(0);
  });
});

// ── M5 D018: 자유소비 가능액 (모든 값은 가상 합성 예시, 기준일 2027-01-13) ─────────────
const PERIOD = { start: new Date('2027-01-10'), end: new Date('2027-02-09') };

function acct(id: string, balance: number | null, kind: Account['kind'] = 'checking'): Account {
  return { id, name: id, kind, balance, balanceAt: new Date('2027-01-13'), status: 'known' };
}
function budgetOf(id: string, target: number, recognized: number, usage: string[] = []): Budget {
  return { ...makeBudget(id, target, recognized), remaining: Math.max(target - recognized, 0), usageTransactionIds: usage };
}
function card(id: string, liabilityAccountId: string, over: Partial<CardSummary> = {}): CardSummary {
  return { cardId: id, name: id, settlementAccountId: 'cash', liabilityAccountId, outstanding: 0, nextDueDate: null, unverifiedCount: 0, recheckCount: 0, ...over };
}
function plan(id: string, amount: number, dueDate: string | null, over: Partial<PaymentPlanItem> = {}): PaymentPlanItem {
  return { id, name: id, expectedAmount: amount, dueDate, state: dueDate ? 'upcoming' : 'undated', transactionId: null, refundCheckNeeded: false, ...over };
}
function scope(over: Partial<SpendableScope> = {}): SpendableScope {
  return {
    cashAccountIds: ['cash'], essentialBudgetIds: ['rent'], confirmNoProtected: false, confirmNoEssential: false,
    planDecisions: {}, obligationDecisions: {}, itemBudgets: {}, planSameAs: {}, ...over,
  };
}
function base(over: Partial<FinancialState> = {}): FinancialState {
  return {
    accounts: [acct('cash', 1_000_000), acct('cardacc', -100_000, 'card')],
    purposeFunds: [makeProtectedFund('pf', 'cash', 200_000)],
    transactions: [],
    budgets: [budgetOf('rent', 300_000, 100_000, ['tx-card'])],
    obligations: [],
    referenceDate: new Date('2027-01-13'),
    cards: [card('c1', 'cardacc', { outstanding: 40_000, nextDueDate: '2027-01-25' })],
    paymentPlans: [],
    coreLoad: 'ok',
    ...over,
  };
}

describe('M5 자유소비 가능액: 고정 합성 인수', () => {
  it('현금100-보호20-카드채무10-남은필수예산20 = 50만, 청구 미납 4만은 추가 공제 0', () => {
    const r = spendableAmount(base(), PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.amount).toBe(500_000);
    expect(r.parts).toMatchObject({ cash: 1_000_000, protectedTotal: 200_000, cardDebt: 100_000, obligations: 0, plans: 0, budgetReserve: 200_000 });
    expect(r.notes.join(' ')).toContain('40,000');
  });

  it('카드 4만원 납부 후(현금96·채무6)에도 결과 50만, 예산 사용 그대로', () => {
    const paid = base({ accounts: [acct('cash', 960_000), acct('cardacc', -60_000, 'card')] });
    const r = spendableAmount(paid, PERIOD, scope());
    expect(r.amount).toBe(500_000);
    expect(r.parts?.budgetReserve).toBe(200_000);
  });

  it('월세 8만 = 수동 의무 = M4 예정, 남은 필수예산 20만 안: 공제 8만 + 추가 예산 12만만', () => {
    const s = base({
      obligations: [{ ...makeObligation('o1', 80_000), accountId: 'cash', status: 'known' }],
      paymentPlans: [plan('p1', 80_000, '2027-01-25')],
    });
    const r = spendableAmount(s, PERIOD, scope({
      planDecisions: { p1: 'include' }, planSameAs: { p1: 'o1' }, itemBudgets: { 'obl:o1': 'rent' },
    }));
    expect(r.status).toBe('ok');
    expect(r.parts).toMatchObject({ obligations: 80_000, plans: 0, budgetReserve: 120_000 });
    expect(r.amount).toBe(1_000_000 - 200_000 - 100_000 - 80_000 - 120_000);
    expect(r.lines.some(l => l.key === 'plan:p1' && l.amount === 0 && /같은/.test(l.reason ?? ''))).toBe(true);
  });

  it('같은 거래에 연결된 M4는 추가 공제 0, 범위 밖·다음 기간 예정은 사유와 함께 0', () => {
    const s = base({
      paymentPlans: [
        plan('linked', 50_000, '2027-01-20', { state: 'linked', transactionId: 'tx-card' }),
        plan('out', 30_000, '2027-01-20'),
        plan('next', 70_000, '2027-02-20'),
      ],
    });
    const r = spendableAmount(s, PERIOD, scope({ planDecisions: { out: 'out' } }));
    expect(r.status).toBe('ok');
    expect(r.parts?.plans).toBe(0);
    expect(r.amount).toBe(500_000);
    const by = (k: string) => r.lines.find(l => l.key === k);
    expect(by('plan:linked')?.reason).toMatch(/이미 거래/);
    expect(by('plan:out')?.reason).toMatch(/범위 밖/);
    expect(by('plan:next')?.reason).toMatch(/다음 기간/);
  });

  it('확인한 미연결 M4(기한 경과 포함)는 한 번 공제하고 예산 안이면 그만큼 추가 확보를 줄인다', () => {
    const s = base({ paymentPlans: [plan('late', 60_000, '2027-01-05', { state: 'overdue' })] });
    const r = spendableAmount(s, PERIOD, scope({ planDecisions: { late: 'include' }, itemBudgets: { 'plan:late': 'rent' } }));
    expect(r.parts).toMatchObject({ plans: 60_000, budgetReserve: 140_000 });
    expect(r.amount).toBe(500_000);   // 공제 6만 + 예산 14만 = 20만 (예산 남은액 20만 안에서 겹치지 않음)
  });

  it('예산 밖 의무는 예산 확보를 줄이지 않고, 예산 초과분 공제는 0원까지만 줄인다', () => {
    const s = base({ obligations: [{ ...makeObligation('big', 350_000), accountId: 'cash' }] });
    const outside = spendableAmount(s, PERIOD, scope());
    expect(outside.parts).toMatchObject({ obligations: 350_000, budgetReserve: 200_000 });
    const inside = spendableAmount(s, PERIOD, scope({ itemBudgets: { 'obl:big': 'rent' } }));
    expect(inside.parts?.budgetReserve).toBe(0);
  });

  it('음수 결과는 0으로 자르지 않고 부족액으로 낸다', () => {
    const s = base({ accounts: [acct('cash', 300_000), acct('cardacc', -100_000, 'card')] });
    const r = spendableAmount(s, PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.amount).toBe(300_000 - 200_000 - 100_000 - 200_000);
    expect(r.shortfall).toBe(200_000);
  });
});

describe('M5 자유소비 가능액: 범위·보호자금·카드', () => {
  it('포함하지 않은 계좌의 잔액과 그 계좌의 목적자금은 더하지도 빼지도 않는다', () => {
    const s = base({
      accounts: [acct('cash', 1_000_000), acct('reserve', 5_000_000, 'savings'), acct('cardacc', -100_000, 'card')],
      purposeFunds: [makeProtectedFund('pf', 'cash', 200_000), makeProtectedFund('pfr', 'reserve', 3_000_000)],
    });
    expect(spendableAmount(s, PERIOD, scope()).amount).toBe(500_000);
    const both = spendableAmount(s, PERIOD, scope({ cashAccountIds: ['cash', 'reserve'] }));
    expect(both.parts?.cash).toBe(6_000_000);
    expect(both.parts?.protectedTotal).toBe(3_200_000);
  });

  it('포함 계좌 사이 이체는 합계를 바꾸지 않는다(원장 잔액 합)', () => {
    const before = base({ accounts: [acct('cash', 600_000), acct('pay', 400_000), acct('cardacc', -100_000, 'card')] });
    const after = base({ accounts: [acct('cash', 100_000), acct('pay', 900_000), acct('cardacc', -100_000, 'card')] });
    const sc = scope({ cashAccountIds: ['cash', 'pay'] });
    expect(spendableAmount(before, PERIOD, sc).amount).toBe(spendableAmount(after, PERIOD, sc).amount);
  });

  it('카드 계좌를 현금으로 고르면 잠정(현금에 더하지 않음), 양수 카드 잔액은 상계하지 않는다', () => {
    // D031: 다른 포함 계좌의 잔액이 있으므로 기반은 있다 → 숫자는 내되 잠정. 카드 잔액은 합계에 들어가지 않는다.
    const r = spendableAmount(base(), PERIOD, scope({ cashAccountIds: ['cash', 'cardacc'] }));
    expect(r.status).toBe('provisional');
    expect(r.parts?.cash).toBe(1_000_000);
    expect(r.amount).toBe(500_000);
    expect(r.reasons.join(' | ')).toMatch(/카드 계좌.*포함할 수 없/);
    const pos = base({ accounts: [acct('cash', 1_000_000), acct('cardacc', 30_000, 'card')] });
    const r2 = spendableAmount(pos, PERIOD, scope());
    expect(r2.parts?.cardDebt).toBe(0);
    expect(r2.amount).toBe(1_000_000 - 200_000 - 200_000);
  });

  it('보호자금 없음은 사용자가 확인해야 하고, 확인 전에는 0원 확정이 아니라 잠정, 미입력 금액은 미확인 목록', () => {
    const none = base({ purposeFunds: [] });
    const prov = spendableAmount(none, PERIOD, scope());
    expect(prov.status).toBe('provisional');
    expect(prov.amount).toBe(1_000_000 - 100_000 - 200_000);   // 보호자금을 모르는 채로 낸 값이라 잠정
    expect(prov.reasons.join(' | ')).toMatch(/보호자금 미등록/);
    const ok = spendableAmount(none, PERIOD, scope({ confirmNoProtected: true }));
    expect(ok.status).toBe('ok');
    expect(ok.parts?.protectedTotal).toBe(0);
    const unk = base({ purposeFunds: [makeProtectedFund('pf', 'cash', null)] });
    const u = spendableAmount(unk, PERIOD, scope());
    expect(u.status).toBe('provisional');
    expect(u.amount).toBe(1_000_000 - 100_000 - 200_000);
    expect(u.reasons.join(' | ')).toMatch(/보호 자금 미확인: pf/);
  });

  it('카드 연결 누락·중복·채무계좌 확인 불가·카드 자료 읽기 실패는 잠정(카드 채무는 계좌 잔액 기준으로 계속 공제)', () => {
    for (const cards of [[], [card('a', 'cardacc'), card('b', 'cardacc')], [card('a', 'cardacc'), card('x', 'ghost')], null, undefined] as (CardSummary[] | null | undefined)[]) {
      const r = spendableAmount(base({ cards }), PERIOD, scope());
      expect(r.status).toBe('provisional');
      expect(r.parts?.cardDebt).toBe(100_000);
      expect(r.amount).toBe(500_000);
    }
    expect(spendableAmount(base({ cards: [] }), PERIOD, scope()).reasons.join(' ')).toMatch(/카드 연결 누락/);
    expect(spendableAmount(base({ cards: null }), PERIOD, scope()).reasons.join(' ')).toMatch(/카드 자료를 읽지 못/);
  });

  it('카드 채무 계좌 잔액을 모르면 0원으로 확정하지 않고 잠정 + 미확인 사유', () => {
    const s = base({ accounts: [acct('cash', 1_000_000), acct('cardacc', null, 'card')] });
    const r = spendableAmount(s, PERIOD, scope());
    expect(r.status).toBe('provisional');
    expect(r.reasons.join(' ')).toMatch(/카드 채무 잔액 미확인: cardacc/);
  });

  it('미대조·환불 재대조 카드는 확인 항목으로 알리되 채무 공제액은 그대로', () => {
    const s = base({ cards: [card('c1', 'cardacc', { unverifiedCount: 1, recheckCount: 2 })] });
    const r = spendableAmount(s, PERIOD, scope());
    expect(r.amount).toBe(500_000);
    expect(r.notes.join(' ')).toMatch(/미확인 1건/);
    expect(r.notes.join(' ')).toMatch(/재대조 2건/);
  });
});


describe('M5 자유소비 가능액: 기반 부재(blocked)와 잠정(provisional)', () => {
  // 기반 부재: 숫자를 내지 않는다. 이유와 해야 할 일을 blockers에 담는다.
  const blockedWith = (r: ReturnType<typeof spendableAmount>, re: RegExp) => {
    expect(r.status).toBe('blocked');
    expect(r.amount).toBeNull();
    expect(r.shortfall).toBeNull();
    expect(r.parts).toBeNull();
    expect(r.blockers.join(' | ')).toMatch(re);
  };
  // 잠정: 가능한 값으로 계산한 숫자 + 미확인 사유. 사유 없이 확정(ok)처럼 나오지 않는다.
  const provisionalWith = (r: ReturnType<typeof spendableAmount>, re: RegExp, amount?: number) => {
    expect(r.status).toBe('provisional');
    expect(typeof r.amount).toBe('number');
    expect(r.blockers).toEqual([]);
    expect(r.provisional.join(' | ')).toMatch(re);
    expect(r.reasons.join(' | ')).toMatch(re);
    if (amount !== undefined) expect(r.amount).toBe(amount);
  };

  it('기반 부재: 조회 실패·상태 미확인(이전 자료)은 숫자 없이 이유', () => {
    blockedWith(spendableAmount(base({ coreLoad: 'failed' }), PERIOD, scope()), /조회 실패/);
    blockedWith(spendableAmount(base({ coreLoad: undefined }), PERIOD, scope()), /조회 상태 미확인/);
  });

  it('기반 부재: 급여 기간 없음·겹침(null)·포함 계좌 없음·포함 계좌 잔액 미확인은 숫자 없이 이유와 할 일', () => {
    blockedWith(spendableAmount(base(), null, scope()), /급여 예산 기간/);
    blockedWith(spendableAmount(base(), PERIOD, scope({ cashAccountIds: [] })), /포함.*계좌.*(체크|설정)/);
    blockedWith(spendableAmount(base({ accounts: [acct('cash', null), acct('cardacc', -1, 'card')] }), PERIOD, scope()), /계좌 잔액 미확인: cash/);
  });

  it('기반 부재: 포함 계좌가 카드뿐이면 현금 기반이 없다', () => {
    blockedWith(spendableAmount(base(), PERIOD, scope({ cashAccountIds: ['cardacc'] })), /현금으로 합산할 계좌가 없/);
  });

  it('기반 부재가 있으면 다른 잠정 사유가 있어도 숫자를 내지 않는다(사유는 함께 남김)', () => {
    const r = spendableAmount(base({ purposeFunds: [] }), null, scope());
    expect(r.status).toBe('blocked');
    expect(r.amount).toBeNull();
    expect(r.reasons.join(' | ')).toMatch(/급여 예산 기간/);
  });

  it('잠정: 필수예산 미지정이거나 없는 예산을 가리키면 숫자는 내되 사유, 없음 확인 후에는 확정 0', () => {
    provisionalWith(spendableAmount(base(), PERIOD, scope({ essentialBudgetIds: [] })), /필수예산 미지정/, 1_000_000 - 200_000 - 100_000);
    provisionalWith(spendableAmount(base(), PERIOD, scope({ essentialBudgetIds: ['ghost'] })), /필수예산을 찾을 수 없/);
    const ok = spendableAmount(base(), PERIOD, scope({ essentialBudgetIds: [], confirmNoEssential: true }));
    expect(ok.status).toBe('ok');
    expect(ok.parts?.budgetReserve).toBe(0);
  });

  it('잠정 M4: 조회 실패·날짜 미정(선택 전)·미연결 확인 전·금액 누락·환불 확인', () => {
    provisionalWith(spendableAmount(base({ paymentPlans: null }), PERIOD, scope()), /납부 예정을 읽지 못/, 500_000);
    provisionalWith(spendableAmount(base({ paymentPlans: undefined }), PERIOD, scope()), /납부 예정 조회 상태 미확인/, 500_000);
    // 금액이 확인된 미결정 예정은 안전 쪽(공제)으로 잠정 계산한다: 500,000 − 10,000
    provisionalWith(spendableAmount(base({ paymentPlans: [plan('u', 10_000, null)] }), PERIOD, scope()), /날짜 미정: u/, 490_000);
    provisionalWith(spendableAmount(base({ paymentPlans: [plan('d', 10_000, '2027-01-20')] }), PERIOD, scope()), /확인 필요: d/, 490_000);
    provisionalWith(spendableAmount(base({ paymentPlans: [plan('m', 0, '2027-01-20')] }), PERIOD, scope({ planDecisions: { m: 'include' } })), /예정 금액 누락: m/, 500_000);
    provisionalWith(
      spendableAmount(base({ paymentPlans: [plan('r', 10_000, '2027-01-20', { state: 'refund_check', transactionId: 'tx9', refundCheckNeeded: true })] }), PERIOD, scope()),
      /환불 확인 필요: r/, 500_000,
    );
  });

  it('날짜 미정 M4는 이번에 확보를 고르면 공제(확정), 범위 밖을 고르면 사유와 함께 제외(확정)', () => {
    const s = base({ paymentPlans: [plan('u', 10_000, null)] });
    const inc = spendableAmount(s, PERIOD, scope({ planDecisions: { u: 'include' } }));
    expect(inc.status).toBe('ok');
    expect(inc.parts?.plans).toBe(10_000);
    const out = spendableAmount(s, PERIOD, scope({ planDecisions: { u: 'out' } }));
    expect(out.status).toBe('ok');
    expect(out.parts?.plans).toBe(0);
  });

  it('잠정: 카드채무 계좌에 걸린 수동 의무·예산 사용 거래와 같은 의무는 중복 확인 전 안전 쪽 공제, 확인 후 한 번만', () => {
    const o = { ...makeObligation('card-bill', 90_000), accountId: 'cardacc', sourceTransactionId: 'tx-card' };
    const s = base({ obligations: [o] });
    provisionalWith(spendableAmount(s, PERIOD, scope()), /중복 확인 필요: card-bill/, 500_000 - 90_000);
    const dup = spendableAmount(s, PERIOD, scope({ obligationDecisions: { 'card-bill': 'duplicate' } }));
    expect(dup.status).toBe('ok');
    expect(dup.parts?.obligations).toBe(0);
    expect(dup.amount).toBe(500_000);
    const sep = spendableAmount(s, PERIOD, scope({ obligationDecisions: { 'card-bill': 'separate' } }));
    expect(sep.status).toBe('ok');
    expect(sep.parts?.obligations).toBe(90_000);
  });

  it('잠정: M4가 가리키는 수동 의무가 없거나 제외됐으면 사유(그 예정은 안전하게 공제하고 잠정)', () => {
    const s = base({ paymentPlans: [plan('p', 10_000, '2027-01-20')] });
    provisionalWith(spendableAmount(s, PERIOD, scope({ planDecisions: { p: 'include' }, planSameAs: { p: 'nope' } })), /같은 수동 의무를 찾을 수 없/);
  });

  it('잠정: 의무 금액 누락(NaN)은 0원으로 확정하지 않고 미확인 사유', () => {
    const s = base({ obligations: [{ ...makeObligation('bad', Number.NaN), accountId: 'cash' }] });
    provisionalWith(spendableAmount(s, PERIOD, scope()), /의무 금액 미확인: bad/, 500_000);
  });

  it('잠정: 의무의 원천 거래가 있는데 예산 사용 근거를 받지 못했으면 근거 불명 사유', () => {
    const noUsage: Budget = { ...budgetOf('rent', 300_000, 100_000), usageTransactionIds: undefined };
    const o = { ...makeObligation('o9', 10_000), accountId: 'cash', sourceTransactionId: 'tx-x' };
    provisionalWith(spendableAmount(base({ budgets: [noUsage], obligations: [o] }), PERIOD, scope()), /예산 사용 근거 미확인: o9/);
  });

  it('모든 사유가 해소되면 잠정 표시 없이 ok (사유 0건)', () => {
    const r = spendableAmount(base(), PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.reasons).toEqual([]);
    expect(r.blockers).toEqual([]);
    expect(r.provisional).toEqual([]);
  });

  it('M6/M7 재사용용 출처: 기준일·기간·계좌·예산 ID가 결과에 담긴다', () => {
    const r = spendableAmount(base(), PERIOD, scope());
    expect(r.basis).toMatchObject({ referenceDate: '2027-01-13', periodStart: '2027-01-10', periodEnd: '2027-02-09', accountIds: ['cash'], budgetIds: ['rent'] });
  });
});

// ── D028: 마감 뒤 정정 반영분(J)과 M5 (가상 합성 예시) ───────────────────────────────
// 필수예산 '필수 생활비': 새 배정 300,000 + 정정 −20,000 = 유효 280,000, 사용 100,000 → 남은 180,000.
describe('M5 D028 정정 반영 필수예산', () => {
  const corrected = (over: Partial<Budget> = {}): Budget => ({
    ...budgetOf('rent', 280_000, 100_000, ['tx-card']),
    allocated: 300_000, carryIn: 0, correctionTotal: -20_000, balance: 180_000, overrun: 0, heldCorrections: 0, ...over,
  });
  // D031: 미반영 정정·근거 불명은 기반 부재가 아니라 잠정 사유다. 서버가 준 남은 예산으로 숫자는 내고 사유를 함께 둔다.
  const provisionalWith = (r: ReturnType<typeof spendableAmount>, re: RegExp, amount: number) => {
    expect(r.status).toBe('provisional');
    expect(r.amount).toBe(amount);
    expect(r.provisional.join(' | ')).toMatch(re);
  };

  it('정정 −2만이 이미 필수예산 남은액에 들어 있다: 한 번만 반영, 현금·카드채무·보호자금은 그대로', () => {
    const r = spendableAmount(base({ budgets: [corrected()] }), PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.parts).toMatchObject({ cash: 1_000_000, protectedTotal: 200_000, cardDebt: 100_000, obligations: 0, plans: 0, budgetReserve: 180_000 });
    expect(r.amount).toBe(1_000_000 - 200_000 - 100_000 - 180_000);
    expect(r.notes.join(' ')).toMatch(/정정 반영 -20,000원.*이미 포함.*추가 공제 0원/);
  });

  it('정정이 +5천(양수)이면 부호를 지켜 남은액이 늘고 현금은 그대로', () => {
    const r = spendableAmount(base({ budgets: [corrected({ targetAmount: 305_000, remaining: 205_000, balance: 205_000, correctionTotal: 5_000 })] }), PERIOD, scope());
    expect(r.parts).toMatchObject({ cash: 1_000_000, budgetReserve: 205_000 });
    expect(r.notes.join(' ')).toMatch(/정정 반영 \+5,000원/);
  });

  it('부족(초과) 예산은 남은액 0원, 부족액은 새 의무로 더하지 않고 알림만', () => {
    const over = corrected({ targetAmount: 280_000, recognizedExpense: 290_000, remaining: 0, balance: -10_000, overrun: 10_000 });
    const r = spendableAmount(base({ budgets: [over] }), PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.parts).toMatchObject({ obligations: 0, budgetReserve: 0 });
    expect(r.amount).toBe(1_000_000 - 200_000 - 100_000);
    expect(r.notes.join(' ')).toMatch(/부족 10,000원.*더하지 않았습니다/);
  });

  it('같은 필수예산 안의 별도 공제분은 정정 반영 남은액에서 0원까지만 줄인다(이중 공제 없음)', () => {
    const s = base({ budgets: [corrected()], obligations: [{ ...makeObligation('o1', 80_000), accountId: 'cash' }] });
    const r = spendableAmount(s, PERIOD, scope({ itemBudgets: { 'obl:o1': 'rent' } }));
    expect(r.parts).toMatchObject({ obligations: 80_000, budgetReserve: 100_000 });
    expect(r.amount).toBe(1_000_000 - 200_000 - 100_000 - 80_000 - 100_000);
  });

  it('필수예산에 미반영 정정(보류)이 있으면 잠정: 반영된 남은액 18만으로 숫자는 내고 사유를 둔다', () => {
    provisionalWith(spendableAmount(base({ budgets: [corrected({ heldCorrections: 2 })] }), PERIOD, scope()), /미반영 정정 2건.*rent/, 520_000);
  });

  it('보류 여부를 읽지 못했으면(null) 0건으로 보지 않고 잠정 사유로 남긴다', () => {
    provisionalWith(spendableAmount(base({ budgets: [corrected({ heldCorrections: null })] }), PERIOD, scope()), /정정.*확인하지 못/, 520_000);
  });

  it('선택하지 않은 예산의 보류는 가용액을 막지 않는다(전역 차단 없음)', () => {
    const other: Budget = { ...budgetOf('fun', 100_000, 0), heldCorrections: 3 };
    const r = spendableAmount(base({ budgets: [corrected(), other] }), PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.parts?.budgetReserve).toBe(180_000);
  });

  it('서버 잔액·예산·정정 값이 서로 맞지 않으면 근거 불명 잠정(더 큰 남은액으로 안전하게 계산)', () => {
    provisionalWith(spendableAmount(base({ budgets: [corrected({ balance: 170_000 })] }), PERIOD, scope()), /맞지 않/, 520_000);
    provisionalWith(spendableAmount(base({ budgets: [corrected({ remaining: 150_000 })] }), PERIOD, scope()), /맞지 않/, 520_000);
  });

  it('정정 필드가 없는 예산(옛 응답·합성)은 기존 계산 그대로', () => {
    const r = spendableAmount(base(), PERIOD, scope());
    expect(r.status).toBe('ok');
    expect(r.amount).toBe(500_000);
  });

  it('같은 입력으로 두 번 계산해도 같다(입력을 바꾸지 않음)', () => {
    const s = base({ budgets: [corrected()] });
    const a = spendableAmount(s, PERIOD, scope());
    const b = spendableAmount(s, PERIOD, scope());
    expect(b.amount).toBe(a.amount);
    expect(s.budgets[0].remaining).toBe(180_000);
  });
});

// ── D031: 계좌·카테고리에 저장한 설정에서 범위를 만든다 (가상 합성 예시) ─────────────────
// 급여계좌 800,000 + 용돈계좌 150,000 = 포함 계좌 합계 950,000. 용돈계좌 잔액은 따로 빼지 않는다.
describe('D031 저장된 포함 계좌·필수예산 설정으로 계산', () => {
  const flagged = (id: string, balance: number | null, include: boolean, kind: Account['kind'] = 'checking'): Account =>
    ({ ...acct(id, balance, kind), includeInSpendable: include });
  const essential = (id: string, target: number, recognized: number, isEssential: boolean): Budget =>
    ({ ...budgetOf(id, target, recognized, ['tx-card']), isEssential });
  const d031 = (over: Partial<FinancialState> = {}): FinancialState => base({
    accounts: [flagged('pay', 800_000, true), flagged('allowance', 150_000, true), flagged('saving', 5_000_000, false, 'savings'), flagged('cardacc', -100_000, false, 'card')],
    purposeFunds: [makeProtectedFund('pf', 'pay', 200_000), makeProtectedFund('pf-saving', 'saving', 3_000_000)],
    budgets: [essential('rent', 300_000, 100_000, true), essential('fun', 100_000, 0, false)],
    cards: [card('c1', 'cardacc', { outstanding: 40_000 })],
    ...over,
  });
  const run = (s: FinancialState, over: Partial<SpendableScope> = {}) => spendableAmount(s, PERIOD, { ...spendableScopeFromFlags(s), ...over });

  it('체크한 계좌·필수예산만 범위가 된다 (체크 안 한 저축계좌와 그 보호자금, 필수 아닌 예산은 제외)', () => {
    const sc = spendableScopeFromFlags(d031());
    expect(sc.cashAccountIds).toEqual(['pay', 'allowance']);
    expect(sc.essentialBudgetIds).toEqual(['rent']);
    expect(sc.planDecisions).toEqual({});
    expect(sc.confirmNoProtected).toBe(false);
  });

  it('포함 계좌 합산 950,000 − 보호 200,000 − 카드 100,000 − 필수예산 남은 200,000 = 450,000, 용돈계좌는 따로 공제하지 않는다', () => {
    const r = run(d031());
    expect(r.status).toBe('ok');
    expect(r.parts).toMatchObject({ cash: 950_000, protectedTotal: 200_000, cardDebt: 100_000, obligations: 0, plans: 0, budgetReserve: 200_000 });
    expect(r.amount).toBe(450_000);
    // 용돈계좌 잔액이 늘면 그만큼만 늘어난다(별도 공제 없음)
    const more = run(d031({ accounts: [flagged('pay', 800_000, true), flagged('allowance', 250_000, true), flagged('saving', 5_000_000, false, 'savings'), flagged('cardacc', -100_000, false, 'card')] }));
    expect(more.amount).toBe(550_000);
    expect(r.basis.accountIds).toEqual(['pay', 'allowance']);
  });

  it('설정을 바꾸면 같은 데이터에서도 결과가 다시 계산된다 (용돈계좌 해제, 필수예산 추가)', () => {
    const off = d031({ accounts: [flagged('pay', 800_000, true), flagged('allowance', 150_000, false), flagged('saving', 5_000_000, false, 'savings'), flagged('cardacc', -100_000, false, 'card')] });
    expect(run(off).amount).toBe(800_000 - 200_000 - 100_000 - 200_000);
    const both = d031({ budgets: [essential('rent', 300_000, 100_000, true), essential('fun', 100_000, 0, true)] });
    expect(run(both).parts?.budgetReserve).toBe(300_000);
    expect(run(both).amount).toBe(950_000 - 200_000 - 100_000 - 300_000);
  });

  it('포함 계좌가 하나도 없으면 숫자 없이 계좌 설정으로 안내한다(기반 부재)', () => {
    const none = d031({ accounts: [flagged('pay', 800_000, false), flagged('cardacc', -100_000, false, 'card')] });
    const r = run(none);
    expect(r.status).toBe('blocked');
    expect(r.amount).toBeNull();
    expect(r.blockers.join(' ')).toMatch(/자유 사용 가능액에 포함/);
  });

  it('필수예산으로 지정된 카테고리가 없으면 잠정 사유 "필수예산 미지정", 숫자는 예산 확보 0으로 가정하지 않고 표시만 잠정', () => {
    const r = run(d031({ budgets: [essential('rent', 300_000, 100_000, false)] }));
    expect(r.status).toBe('provisional');
    expect(r.provisional.join(' ')).toMatch(/필수예산 미지정.*카테고리/);
    expect(r.amount).toBe(950_000 - 200_000 - 100_000);
  });

  it('마감 뒤 정정(−2만)은 필수예산 남은액에 이미 한 번 들어 있다: 설정 기반 계산에서도 다시 빼지 않는다', () => {
    const corrected: Budget = { ...essential('rent', 280_000, 100_000, true), allocated: 300_000, carryIn: 0, correctionTotal: -20_000, balance: 180_000, overrun: 0, heldCorrections: 0 };
    const r = run(d031({ budgets: [corrected] }));
    expect(r.status).toBe('ok');
    expect(r.parts?.budgetReserve).toBe(180_000);
    expect(r.amount).toBe(950_000 - 200_000 - 100_000 - 180_000);
    expect(r.notes.join(' ')).toMatch(/정정 반영 -20,000원.*추가 공제 0원/);
  });

  it('납부 예정·의무 중복 방지는 설정 기반에서도 한 번만: 같은 월세 8만이 의무·예정에 둘 다 있어도 8만만 공제', () => {
    const s = d031({
      obligations: [{ ...makeObligation('o1', 80_000), accountId: 'pay' }],
      paymentPlans: [plan('p1', 80_000, '2027-01-25')],
    });
    const r = run(s, { planDecisions: { p1: 'include' }, planSameAs: { p1: 'o1' }, itemBudgets: { 'obl:o1': 'rent' } });
    expect(r.status).toBe('ok');
    expect(r.parts).toMatchObject({ obligations: 80_000, plans: 0, budgetReserve: 120_000 });
    expect(r.amount).toBe(950_000 - 200_000 - 100_000 - 80_000 - 120_000);
  });
});
