import type { FinancialState } from '../types/finance';

/**
 * DEMO DATA — 합성 데이터 / 실제 연동 없음
 * All values are fictional. No real financial information.
 */
export const syntheticState: FinancialState = {
  referenceDate: new Date('2026-12-15T12:00:00+09:00'),

  accounts: [
    {
      id: 'acc-kb',
      name: '국민은행 (KB)',
      kind: 'checking',
      balance: 2_100_000,
      balanceAt: new Date('2026-12-15T09:00:00+09:00'),
      status: 'demo',
    },
    {
      id: 'acc-toss',
      name: '토스 (Toss)',
      kind: 'checking',
      balance: 480_000,
      balanceAt: new Date('2026-12-15T09:00:00+09:00'),
      status: 'demo',
    },
    {
      id: 'acc-post',
      name: '우체국 (Post)',
      kind: 'checking',
      balance: 50_000,
      balanceAt: new Date('2026-12-15T09:00:00+09:00'),
      status: 'demo',
    },
  ],

  purposeFunds: [
    {
      id: 'pf-savings',
      accountId: 'acc-kb',
      purpose: '저축',
      isProtected: true,
      amount: 1_000_000,
      status: 'demo',
    },
    {
      id: 'pf-emergency',
      accountId: 'acc-kb',
      purpose: '비상금',
      isProtected: true,
      amount: 100_000,
      status: 'demo',
    },
    {
      id: 'pf-essentials',
      accountId: 'acc-toss',
      purpose: '생필품',
      isProtected: false,
      amount: 50_000,
      status: 'demo',
    },
    {
      id: 'pf-allowance',
      accountId: 'acc-toss',
      purpose: '용돈',
      isProtected: false,
      amount: 200_000,
      status: 'demo',
    },
  ],

  transactions: [
    // Income: salary received on Dec 10
    {
      id: 'tx-salary',
      date: new Date('2026-12-10T10:00:00+09:00'),
      type: 'income',
      amount: 2_554_850,
      category: '급여',
      accountId: 'acc-kb',
    },
    // Internal transfer: KB → Toss on Dec 11
    {
      id: 'tx-transfer-out',
      date: new Date('2026-12-11T10:00:00+09:00'),
      type: 'internal_transfer',
      amount: 350_000,
      category: '내부이체',
      accountId: 'acc-kb',
      relatedTransactionId: 'tx-transfer-in',
    },
    {
      id: 'tx-transfer-in',
      date: new Date('2026-12-11T10:00:00+09:00'),
      type: 'internal_transfer',
      amount: 350_000,
      category: '내부이체',
      accountId: 'acc-toss',
      relatedTransactionId: 'tx-transfer-out',
    },
    // Card expense: food on Dec 12 (recognized, card not yet paid)
    {
      id: 'tx-food-card',
      date: new Date('2026-12-12T19:00:00+09:00'),
      type: 'expense',
      amount: 45_000,
      category: '식비',
      accountId: 'acc-kb',
      cardId: 'card-samsung',
      budgetId: 'budget-food',
    },
    // Card expense: transport on Dec 13
    {
      id: 'tx-transport',
      date: new Date('2026-12-13T08:30:00+09:00'),
      type: 'expense',
      amount: 15_000,
      category: '교통',
      accountId: 'acc-kb',
      cardId: 'card-samsung',
      budgetId: 'budget-transport',
    },
    // Card expense: essentials on Dec 14 (from toss)
    {
      id: 'tx-essentials',
      date: new Date('2026-12-14T14:00:00+09:00'),
      type: 'expense',
      amount: 32_000,
      category: '생필품',
      accountId: 'acc-toss',
      budgetId: 'budget-essentials',
    },
    // Allowance spending: today Dec 15
    {
      id: 'tx-allowance-today',
      date: new Date('2026-12-15T11:00:00+09:00'),
      type: 'expense',
      amount: 8_000,
      category: '용돈',
      accountId: 'acc-toss',
      budgetId: 'budget-allowance',
    },
  ],

  budgets: [
    {
      id: 'budget-food',
      category: '식비',
      periodStart: new Date('2026-12-10'),
      periodEnd: new Date('2027-01-09'),
      targetAmount: 300_000,
      recognizedExpense: 45_000,
    },
    {
      id: 'budget-transport',
      category: '교통',
      periodStart: new Date('2026-12-10'),
      periodEnd: new Date('2027-01-09'),
      targetAmount: 100_000,
      recognizedExpense: 15_000,
    },
    {
      id: 'budget-essentials',
      category: '생필품',
      periodStart: new Date('2026-12-10'),
      periodEnd: new Date('2027-01-09'),
      targetAmount: 50_000,
      recognizedExpense: 32_000,
    },
    {
      id: 'budget-allowance',
      category: '용돈',
      periodStart: new Date('2026-12-10'),
      periodEnd: new Date('2027-01-09'),
      targetAmount: 200_000,
      recognizedExpense: 8_000,
    },
    {
      id: 'budget-other',
      category: '기타',
      periodStart: new Date('2026-12-10'),
      periodEnd: new Date('2027-01-09'),
      targetAmount: 50_000,
      recognizedExpense: 0,
    },
  ],

  obligations: [
    // Samsung card payment due Jan 13 — covers recognized card expenses (food + transport)
    // These are ALREADY recognized in budget.recognizedExpense, so budgetId is set
    // to indicate the link. The obligation covers both food (45k) and transport (15k).
    // We model it as a single card bill obligation with NO budgetId
    // (since the expenses are already recognized — we must NOT subtract from E again).
    {
      id: 'obl-samsung-card',
      sourceTransactionId: 'tx-food-card',
      description: '삼성카드 대금 (12월 청구 예정)',
      remainingAmount: 60_000, // 45k food + 15k transport
      dueDate: new Date('2027-01-13'),
      accountId: 'acc-kb',
      // No budgetId: expenses already recognized, don't subtract from E
      status: 'demo',
    },
  ],
};

export const PERIOD_START = new Date('2026-12-10');
export const PERIOD_END = new Date('2027-01-09');
