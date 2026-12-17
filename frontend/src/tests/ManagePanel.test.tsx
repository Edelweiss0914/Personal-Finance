import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getAccounts: vi.fn(),
  createAccount: vi.fn(),
  updateAccount: vi.fn(),
  getCategories: vi.fn(),
  createCategory: vi.fn(),
  updateCategory: vi.fn(),
  reorderCategories: vi.fn(),
  getBudgetPeriods: vi.fn(),
  getBudgetCorrections: vi.fn(),
}));

import * as api from '../api';
import { ManagePanel } from '../components/ManagePanel';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 가상 합성 예시.
const acc = (id: number, name: string, include: boolean) => ({
  id, name, kind: 'checking', opening_balance: 0, opening_date: '2026-01-01', active: true, note: null, created_at: '', balance: 100_000,
  include_in_spendable: include,
});
const cat = (id: number, name: string, essential: boolean) => ({ id, name, kind: 'expense', active: true, is_essential: essential, sort_order: id });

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
  vi.resetAllMocks();
  m.getAccounts.mockResolvedValue([acc(1, '급여계좌', true)]);
  m.getCategories.mockResolvedValue([cat(1, '월세', true), cat(2, '취미', false)]);
  m.getBudgetPeriods.mockResolvedValue([]);
  m.getBudgetCorrections.mockResolvedValue([]);
});
afterEach(cleanup);

const rowOf = async (name: string) => (await screen.findByText(name, { selector: 'td, td *' })).closest('tr') as HTMLElement;

async function openTab(label: string) {
  fireEvent.click(await screen.findByRole('tab', { name: label }));
}

async function openPanel() {
  fireEvent.click(await screen.findByText('데이터 관리'));
}

describe('ManagePanel 카테고리 변경 → 대시보드 재조회', () => {
  it('카테고리를 저장하면 상위 onChanged가 정확히 1번 호출되고 예산 탭이 다시 만들어진다', async () => {
    m.updateCategory.mockResolvedValue(cat(2, '취미', true));
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();

    await openTab('예산 기간');
    await waitFor(() => expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1));

    await openTab('카테고리');
    fireEvent.click(within(await rowOf('취미')).getByText('편집'));
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '필수예산(기타 확보 예산에 포함)' }));
    fireEvent.click(within(dlg).getByText('저장'));

    await waitFor(() => expect(m.updateCategory).toHaveBeenCalledTimes(1));
    expect(m.updateCategory.mock.calls[0][1]).toMatchObject({ is_essential: true });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    // catVersion 갱신 유지: 예산 탭이 재마운트되어 다시 조회한다.
    await waitFor(() => expect(m.getBudgetPeriods).toHaveBeenCalledTimes(2));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('계좌를 저장하면 기존처럼 onChanged가 1번 호출되고 예산 탭은 다시 만들어지지 않는다', async () => {
    m.updateAccount.mockResolvedValue(acc(1, '급여계좌', false));
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();

    await openTab('예산 기간');
    await waitFor(() => expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1));
    await openTab('계좌');

    fireEvent.click(within(await rowOf('급여계좌')).getByText('편집'));
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '자유 사용 가능액에 포함' }));
    fireEvent.click(within(dlg).getByText('저장'));

    await waitFor(() => expect(m.updateAccount).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1);
  });

  it('onChanged를 넘기지 않아도 카테고리 저장이 오류 없이 끝난다', async () => {
    m.updateCategory.mockResolvedValue(cat(2, '취미', true));
    render(<ManagePanel />);
    await openPanel();
    await openTab('카테고리');
    fireEvent.click(within(await rowOf('취미')).getByText('편집'));
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByText('저장'));
    await waitFor(() => expect(m.updateCategory).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(m.getCategories.mock.calls.length).toBeGreaterThanOrEqual(2)); // 저장 후 목록 재조회까지 진행
  });
});
