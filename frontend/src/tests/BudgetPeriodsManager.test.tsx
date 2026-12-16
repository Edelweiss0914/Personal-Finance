import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getBudgetPeriods: vi.fn(),
  getCategories: vi.fn(),
  createBudgetPeriod: vi.fn(),
  deleteBudgetPeriod: vi.fn(),
  closeBudgetPeriod: vi.fn(),
  addAllocation: vi.fn(),
  updateAllocation: vi.fn(),
  deleteAllocation: vi.fn(),
  rolloverBudgetPeriod: vi.fn(),
}));

import * as api from '../api';
import { ApiError } from '../api/client';
import { BudgetPeriodsManager } from '../components/manage/BudgetPeriodsManager';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 합성 예시다. 2026-12-10~2027-01-09 예산에 용돈 200,000원, 순사용 70,000원.
const CATS = [
  { id: 1, name: '용돈', kind: 'expense' },
  { id: 2, name: '식비', kind: 'expense' },
  { id: 3, name: '적금', kind: 'expense' },
];
function alloc(id: number, cat: number, allocated: number, policy: string, used: number, carryIn = 0) {
  const total = allocated + carryIn;
  return {
    id, category_id: cat, allocated, carry_in: carryIn, protection_policy: policy,
    total_budget: total, recognized_expense: used, remaining: Math.max(total - used, 0), overrun: Math.max(used - total, 0),
  };
}
const SOURCE = {
  id: 10, start_date: '2026-12-10', end_date: '2027-01-09', status: 'closed', stored_status: 'open', created_at: '',
  rollover_source_id: null, rollover_next_period_id: null, rollover_eligible: true, rollover_reason: null,
  allocations: [
    alloc(1, 1, 200_000, 'carryover', 70_000),
    alloc(2, 2, 100_000, 'spendable', 30_000),
    alloc(3, 3, 50_000, 'protected', 0),
  ],
};
const NEXT = {
  id: 11, start_date: '2027-01-10', end_date: '2027-02-09', status: 'open', stored_status: 'open', created_at: '',
  rollover_source_id: 10, rollover_next_period_id: null, rollover_eligible: false, rollover_reason: null,
  allocations: [
    alloc(4, 1, 200_000, 'carryover', 0, 130_000),
    alloc(5, 2, 100_000, 'spendable', 0),
    alloc(6, 3, 50_000, 'protected', 0),
  ],
};
const LINKED_SOURCE = { ...SOURCE, stored_status: 'closed', rollover_eligible: false, rollover_next_period_id: 11 };

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {} unobserve() {} disconnect() {}
  };
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (q: string) => ({
      matches: false, media: q, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }),
  });
});
beforeEach(() => {
  Object.values(m).forEach(f => f.mockReset());
  m.getCategories.mockResolvedValue(CATS);
  m.getBudgetPeriods.mockResolvedValue([SOURCE]);
});
afterEach(cleanup);

async function openRolloverModal() {
  render(<BudgetPeriodsManager onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: /마감하고 다음 급여 예산 만들기/ }));
  return await screen.findByRole('dialog');
}
const onChanged = vi.fn();
beforeEach(() => onChanged.mockReset());

describe('BudgetPeriodsManager rollover (M3-1, synthetic)', () => {
  it('offers the rollover only for an eligible ended period and explains why not otherwise', async () => {
    m.getBudgetPeriods.mockResolvedValue([
      SOURCE,
      { ...SOURCE, id: 20, start_date: '2026-10-10', end_date: '2026-11-09', rollover_eligible: false, rollover_reason: '이미 마감 기록이 있어 새 연결을 만들 수 없습니다.' },
    ]);
    render(<BudgetPeriodsManager />);
    expect(await screen.findAllByRole('button', { name: /마감하고 다음 급여 예산 만들기/ })).toHaveLength(1);
    expect(screen.getByText(/이미 마감 기록이 있어 새 연결을 만들 수 없습니다/)).toBeTruthy();
  });

  it('prefills dates and shows new allocation and received carry-over separately before saving', async () => {
    const dlg = await openRolloverModal();
    expect(within(dlg).getByText(/2027-01-10 ~ 2027-02-09/)).toBeTruthy();
    const row = within(dlg).getByText('용돈').closest('[data-rollover-row]') as HTMLElement;
    expect(row.textContent).toContain('새 배정');
    expect(row.textContent).toContain('받은 이월 130,000원');
    expect(row.textContent).toContain('합계 330,000원');
    // 일반·보호 분류는 양수 잔액이 있어도 이월 0원
    const food = within(dlg).getByText('식비').closest('[data-rollover-row]') as HTMLElement;
    expect(food.textContent).toContain('받은 이월 0원');
    // 이월 대상 분류는 빼거나 정책을 바꿀 수 없다
    expect((within(row).getByRole('button', { name: '제거' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(food).getByRole('button', { name: '제거' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('sends one confirm with the expected carry and refreshes once on success', async () => {
    m.rolloverBudgetPeriod.mockResolvedValue({ source_period: LINKED_SOURCE, next_period: NEXT, replayed: false });
    m.getBudgetPeriods.mockResolvedValueOnce([SOURCE]).mockResolvedValue([LINKED_SOURCE, NEXT]);
    const dlg = await openRolloverModal();
    fireEvent.click(within(dlg).getByRole('button', { name: /확정/ }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.rolloverBudgetPeriod).toHaveBeenCalledTimes(1);
    const [id, body] = m.rolloverBudgetPeriod.mock.calls[0];
    expect(id).toBe(10);
    expect(body.start_date).toBe('2027-01-10');
    expect(body.end_date).toBe('2027-02-09');
    const pocket = body.allocations.find((a: { category_id: number }) => a.category_id === 1);
    expect(pocket).toMatchObject({ allocated: 200_000, protection_policy: 'carryover', expected_carry_in: 130_000 });
    expect(await screen.findByText(/다음 기간 연결됨/)).toBeTruthy();
  });

  it('keeps the modal and shows the server reason when saving fails; nothing is refreshed', async () => {
    m.rolloverBudgetPeriod.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '이미 다음 기간이 등록되어 있어 연결할 수 없습니다.' })));
    const dlg = await openRolloverModal();
    fireEvent.click(within(dlg).getByRole('button', { name: /확정/ }));
    expect(await screen.findByText(/이미 다음 기간이 등록되어 있어 연결할 수 없습니다/)).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1);
  });

  it('reports a refresh failure separately without sending the confirm again', async () => {
    m.rolloverBudgetPeriod.mockResolvedValue({ source_period: LINKED_SOURCE, next_period: NEXT, replayed: false });
    m.getBudgetPeriods.mockResolvedValueOnce([SOURCE]).mockRejectedValue(new Error('network'));
    const dlg = await openRolloverModal();
    fireEvent.click(within(dlg).getByRole('button', { name: /확정/ }));
    expect(await screen.findByText(/저장은 완료되었지만 목록을 새로 읽지 못했습니다/)).toBeTruthy();
    expect(m.rolloverBudgetPeriod).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('detail view splits 새 배정 from 받은 이월 and locks deletion of a confirmed link', async () => {
    m.getBudgetPeriods.mockResolvedValue([LINKED_SOURCE, NEXT]);
    render(<BudgetPeriodsManager />);
    expect(await screen.findByText(/이월 받음/)).toBeTruthy();
    const rows = await screen.findAllByRole('row');
    const nextRow = rows.find(r => r.textContent?.includes('2027-01-10')) as HTMLElement;
    expect((within(nextRow).getByRole('button', { name: '삭제' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(nextRow).getByRole('button', { name: /상세/ }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getAllByText('새 배정').length).toBeGreaterThan(0);
    expect(within(dlg).getAllByText('받은 이월').length).toBeGreaterThan(0);
    expect(within(dlg).getByText('130,000원')).toBeTruthy();
    expect(within(dlg).getAllByText('330,000원').length).toBeGreaterThan(0);
  });
});
