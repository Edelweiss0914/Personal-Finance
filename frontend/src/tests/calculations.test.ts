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
} from '../logic/calculations';
import type { Account, PurposeFund, Budget, Obligation, FinancialState, Transaction } from '../types/finance';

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
    expect(todayExpense(txs, new Date('2026-12-13T12:00:00'))).toBe(0);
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
    expect(todayExpense(txs, new Date('2026-12-14T12:00:00'))).toBe(0);
  });

  it('partial refund: every aggregate shows the same net (20,000)', () => {
    const txs = [orig('1', '2026-12-12', 30_000, 20_000), refundRow('2', '2026-12-12', 10_000)];
    expect(totalExpense(txs, from, to)).toBe(20_000);
    expect(expenseByCategory(txs, from, to)).toEqual([{ name: '식비', value: 20_000 }]);
    expect(monthlyTotals(txs)[0].expense).toBe(20_000);
    expect(todayExpense(txs, new Date('2026-12-12T12:00:00'))).toBe(20_000);
  });

  it("today's spending is today's originals' net; another day's refund received today is not mixed in", () => {
    const txs = [orig('1', '2026-12-10', 30_000, 20_000), refundRow('2', '2026-12-14', 10_000), orig('3', '2026-12-14', 5_000, 5_000)];
    expect(todayExpense(txs, new Date('2026-12-14T12:00:00'))).toBe(5_000);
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
    expect(todayExpense(txs, new Date('2026-12-14T12:00:00'))).toBe(5_000);
    expect(todayExpense([refundRow('2', '2026-12-14', 10_000)], new Date('2026-12-14T12:00:00'))).toBe(0);
  });

  it('unlinked old cancellations and non-spending kinds still add 0', () => {
    const old: Transaction = { ...orig('1', '2026-12-12', 30_000, 0), unconfirmedCancel: true, periodAmount: 0 };
    const pay: Transaction = { ...orig('2', '2026-12-12', 9_000, 9_000), type: 'card_payment', periodAmount: 0 };
    expect(totalExpense([old, pay], ...range('2026-12-10', '2027-01-09'))).toBe(0);
    expect(spendingBreakdown([old, pay], ...range('2026-12-10', '2027-01-09')).rows).toBe(0);
  });
});
