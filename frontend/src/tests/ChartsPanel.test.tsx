import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ChartsPanel } from '../components/ChartsPanel';
import type { FinancialState } from '../types/finance';
import type { ApiBudgetPeriod } from '../api/types';

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {} unobserve() {} disconnect() {}
  };
});
afterEach(cleanup);

function state(date: string): FinancialState {
  return {
    accounts: [], purposeFunds: [], budgets: [], obligations: [], referenceDate: new Date('2026-12-16'),
    transactions: [{ id: '1', date: new Date(date), type: 'expense', amount: 9_000, category: '식비', categoryId: 1, accountId: 'a' }],
  } as unknown as FinancialState;
}

function period(start: string, end: string): ApiBudgetPeriod {
  return { id: 1, start_date: start, end_date: end, status: 'open', created_at: '', allocations: [] };
}

describe('ChartsPanel invalid period', () => {
  it('reversed period shows a reason, never "지출 내역 없음 (0원)"', () => {
    render(<ChartsPanel state={state('2026-12-12')} currentPeriod={period('2027-01-09', '2026-12-10')} />);
    expect(screen.getByText(/예산 기간 날짜가 올바르지 않아/)).toBeTruthy();
    expect(screen.queryByText(/인식된 지출 0원/)).toBeNull();
  });

  it('unparseable period shows a reason', () => {
    render(<ChartsPanel state={state('2026-12-12')} currentPeriod={period('abc', '2027-01-09')} />);
    expect(screen.getByText(/예산 기간 날짜가 올바르지 않아/)).toBeTruthy();
  });

  it('valid period with no spending keeps the plain empty message', () => {
    render(<ChartsPanel state={state('2025-01-01')} currentPeriod={period('2026-12-10', '2027-01-09')} />);
    expect(screen.getByText(/인식된 지출 0원/)).toBeTruthy();
  });
});
