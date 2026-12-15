import { describe, it, expect } from 'vitest';
import {
  totalBalance,
  protectedAmount,
  totalObligations,
  remainingBudgetCoverage,
  freeAmount,
} from '../logic/calculations';
import type { Account, PurposeFund, Budget, Obligation, FinancialState } from '../types/finance';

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
