import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ChartsPanel } from '../components/ChartsPanel';
import { Dashboard } from '../components/Dashboard';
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

describe('ChartsPanel refunds (synthetic)', () => {
  function withTx(tx: Record<string, unknown>[]): FinancialState {
    return {
      accounts: [], purposeFunds: [], budgets: [], obligations: [], referenceDate: new Date('2026-12-16'),
      transactions: tx.map((t, i) => ({ id: String(i), type: 'expense', category: '식비', categoryId: 1, accountId: 'a', ...t })),
    } as unknown as FinancialState;
  }
  const p = period('2026-12-10', '2027-01-09');

  it('fully cancelled (linked) spending is a confirmed 0 with no unconfirmed warning', () => {
    render(<ChartsPanel state={withTx([
      { date: new Date('2026-12-12'), amount: 30_000, netAmount: 0 },
      { date: new Date('2026-12-14'), amount: 30_000, netAmount: 0, isRefundRow: true },
    ])} currentPeriod={p} />);
    expect(screen.getByText(/인식된 지출 0원/)).toBeTruthy();
    expect(screen.queryByText(/미연결 취소/)).toBeNull();
  });

  it('unlinked old cancellation is flagged as unconfirmed instead of a confirmed 0', () => {
    render(<ChartsPanel state={withTx([
      { date: new Date('2026-12-12'), amount: 30_000, netAmount: 0, unconfirmedCancel: true },
    ])} currentPeriod={p} />);
    expect(screen.getAllByText(/미연결 취소 내역 1건/).length).toBeGreaterThan(0);
    expect(screen.getByText(/합계가 미확정/)).toBeTruthy();
    expect(screen.queryByText(/인식된 지출 0원/)).toBeNull();
  });
});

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

describe('ChartsPanel cross-period refunds (M1-4)', () => {
  const p = period('2026-12-10', '2027-01-09');
  function withTx(tx: Record<string, unknown>[]): FinancialState {
    return {
      accounts: [], purposeFunds: [], budgets: [], obligations: [], referenceDate: new Date('2026-12-16'),
      transactions: tx.map((t, i) => ({ id: String(i), type: 'expense', category: '식비', categoryId: 1, accountId: 'a', ...t })),
    } as unknown as FinancialState;
  }

  it('a period with only a received refund shows a negative net, not "지출 내역 없음"', () => {
    render(<ChartsPanel state={withTx([
      { date: new Date('2026-12-12'), amount: 10_000, netAmount: 0, isRefundRow: true, periodAmount: -10_000 },
    ])} currentPeriod={p} />);
    expect(screen.queryByText(/인식된 지출 0원/)).toBeNull();
    expect(screen.getByText(/실제 지출 0원 · 받은 환불 10,000원 · 순소비 -10,000원/)).toBeTruthy();
    // 분류별 부호 있는 목록 / 월별 순소비
    expect(screen.getByText('식비 -10,000원')).toBeTruthy();
    expect(screen.getByText(/12월 순소비 -10,000원/)).toBeTruthy();
  });

  it('spending equal to refunds is a net 0 that shows both amounts, not an empty period', () => {
    render(<ChartsPanel state={withTx([
      { date: new Date('2026-12-11'), amount: 10_000, netAmount: 0, periodAmount: 10_000 },
      { date: new Date('2026-12-12'), amount: 10_000, netAmount: 0, isRefundRow: true, periodAmount: -10_000 },
    ])} currentPeriod={p} />);
    expect(screen.queryByText(/인식된 지출 0원/)).toBeNull();
    expect(screen.getByText(/실제 지출 10,000원 · 받은 환불 10,000원 · 순소비 0원/)).toBeTruthy();
  });

  it('a period with no transactions keeps the plain empty message; headings say net spending', () => {
    render(<ChartsPanel state={withTx([])} currentPeriod={p} />);
    expect(screen.getByText(/인식된 지출 0원/)).toBeTruthy();
    expect(screen.getAllByText(/순소비/).length).toBeGreaterThan(0);
  });

  it('original month keeps its principal while the refund month goes negative', () => {
    render(<ChartsPanel state={withTx([
      { date: new Date('2026-11-20'), amount: 30_000, netAmount: 20_000, periodAmount: 30_000 },
      { date: new Date('2026-12-12'), amount: 10_000, netAmount: 0, isRefundRow: true, periodAmount: -10_000 },
    ])} currentPeriod={p} />);
    expect(screen.getByText(/11월 순소비 30,000원/)).toBeTruthy();
    expect(screen.getByText(/12월 순소비 -10,000원/)).toBeTruthy();
  });
});

// M3-1: 급여기간과 달력월을 서로 다른 이름으로 구분해 표시 (합성 예시: 12/31 50,000원, 1/9 20,000원)
describe('ChartsPanel period vs calendar month labels (M3-1)', () => {
  const p = period('2026-12-10', '2027-01-09');
  const s = {
    accounts: [], purposeFunds: [], budgets: [], obligations: [], referenceDate: new Date('2027-01-10'),
    transactions: [
      { id: 'a', type: 'expense', category: '용돈', categoryId: 1, accountId: 'a', date: new Date('2026-12-31'), amount: 50_000, netAmount: 50_000, periodAmount: 50_000 },
      { id: 'b', type: 'expense', category: '용돈', categoryId: 1, accountId: 'a', date: new Date('2027-01-09'), amount: 20_000, netAmount: 20_000, periodAmount: 20_000 },
    ],
  } as unknown as FinancialState;

  it('names the salary-period breakdown and the calendar-month spending separately with their own totals', () => {
    render(<ChartsPanel state={s} currentPeriod={p} />);
    expect(screen.getByText(/급여기간별 분류/)).toBeTruthy();
    expect(screen.getByText(/2026-12-10 ~ 2027-01-09/)).toBeTruthy();
    expect(screen.getByText(/순소비 70,000원/)).toBeTruthy();
    expect(screen.getByText(/달력월 소비/)).toBeTruthy();
    expect(screen.getByText(/12월 순소비 50,000원/)).toBeTruthy();
    expect(screen.getByText(/1월 순소비 20,000원/)).toBeTruthy();
  });

  it('never substitutes another budget when there is no single in-progress period', () => {
    render(<ChartsPanel state={s} currentPeriod={null} />);
    expect(screen.getByText(/진행 중인 급여 예산 기간이 없거나 하나로 정할 수 없습니다/)).toBeTruthy();
    expect(screen.queryByText(/순소비 70,000원/)).toBeNull();
  });
});

describe('Dashboard period label (M3-1)', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (q: string) => ({
        matches: false, media: q, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      }),
    });
  });
  const base = { accounts: [], purposeFunds: [], obligations: [], budgets: [], transactions: [], referenceDate: new Date('2027-01-10T12:00:00') } as unknown as FinancialState;

  it('labels the in-progress salary period', () => {
    render(<Dashboard state={base} currentPeriod={period('2027-01-10', '2027-02-09')} onReload={() => {}} />);
    expect(screen.getByText(/급여 예산 기간:/)).toBeTruthy();
  });

  it('without a single current period it points to the management screen instead of guessing', () => {
    render(<Dashboard state={base} currentPeriod={null} onReload={() => {}} />);
    expect(screen.getByText(/예정 기간은 예산 관리에서 확인/)).toBeTruthy();
  });
});

// Dashboard의 이번 기간 요약·예산 미반영 안내 (정상 컴포넌트 렌더 검증, 합성 예시)
describe('Dashboard cross-period refunds (M1-4)', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: (q: string) => ({
        matches: false, media: q, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      }),
    });
  });
  const p = period('2026-12-10', '2027-01-09');
  function dash(tx: Record<string, unknown>[]): FinancialState {
    return {
      accounts: [], purposeFunds: [], obligations: [], referenceDate: new Date('2026-12-16T12:00:00'),
      budgets: [{ id: 'b1', category: '교통', periodStart: new Date('2026-12-10'), periodEnd: new Date('2027-01-09'), targetAmount: 100_000, recognizedExpense: 0 }],
      transactions: tx.map((t, i) => ({ id: String(i), type: 'expense', category: '식비', categoryId: 1, accountId: 'a', ...t })),
    } as unknown as FinancialState;
  }

  it('shows a negative net spending with actual spending and received refunds, and says the budget was not touched', () => {
    render(<Dashboard state={dash([
      { date: new Date('2026-12-12'), amount: 10_000, netAmount: 0, isRefundRow: true, periodAmount: -10_000 },
    ])} currentPeriod={p} onReload={() => {}} />);
    expect(screen.getByText('-10,000원')).toBeTruthy();
    expect(screen.getByText(/실제 지출 0원 · 받은 환불 10,000원/)).toBeTruthy();
    expect(screen.getByText(/예산에는 반영되지 않은 환불 1건/)).toBeTruthy();
  });

  it("today's spending stays on its own rule: a refund received today for an earlier purchase is not subtracted", () => {
    render(<Dashboard state={dash([
      { date: new Date('2026-12-11'), amount: 30_000, netAmount: 20_000, periodAmount: 30_000 },
      { date: new Date('2026-12-16'), amount: 10_000, netAmount: 0, isRefundRow: true, periodAmount: -10_000 },
      { date: new Date('2026-12-16'), amount: 5_000, netAmount: 5_000, periodAmount: 5_000 },
    ])} currentPeriod={p} onReload={() => {}} />);
    // 이번 기간 순소비 = 30,000 - 10,000 + 5,000 = 25,000, 오늘 소비 = 5,000
    expect(screen.getByText('25,000원')).toBeTruthy();
    const todayRow = screen.getByText(/오늘 소비/).closest('tr') as HTMLElement;
    expect(todayRow.textContent).toContain('5,000원');
    expect(todayRow.textContent).not.toContain('-');
  });
});
