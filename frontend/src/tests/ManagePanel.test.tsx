import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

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
  downloadBackup: vi.fn(),
  previewBackup: vi.fn(),
  restoreBackup: vi.fn(),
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

describe('ManagePanel 백업·복원 탭', () => {
  // 가상 합성 백업: 20종 중 계좌 2건.
  const tables = (n: number) => Object.fromEntries(
    ['accounts', 'categories', 'transactions', 'ledger_entries', 'cards', 'card_statements', 'card_statement_items', 'budget_periods',
      'budget_allocations', 'budget_movements', 'budget_close_snapshots', 'budget_correction_operations', 'budget_correction_events',
      'budget_correction_entries', 'subscriptions', 'payment_plans', 'purchase_goals', 'purpose_funds', 'obligations', 'ingestion_events']
      .map((t, i) => [t, i === 0 ? n : 0]),
  );
  const preview = {
    status: 'ok', format_version: 1, schema_revision: '0013', created_at: '2026-12-18T03:04:05Z',
    tables: tables(2), total_rows: 2, no_change: false, confirm_token: 'tok-synthetic', expires_in_seconds: 600, message: 'ok',
  };

  async function runRestore() {
    await openTab('백업·복원');
    const file = new File([new Uint8Array([80, 75])], 'finance-backup.zip', { type: 'application/zip' });
    fireEvent.change(await screen.findByLabelText('백업 ZIP 파일 선택'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: /미리보기/ }));
    await screen.findByTestId('backup-preview');
    fireEvent.click(screen.getByRole('checkbox', { name: /복원에 동의/ }));
    fireEvent.click(screen.getByRole('button', { name: /복원 실행/ }));
  }

  it('복원이 확정(restored)되면 onChanged 1회 + 이미 열었던 계좌·예산 화면이 다시 조회된다', async () => {
    m.previewBackup.mockResolvedValue(preview);
    m.restoreBackup.mockResolvedValue({ status: 'restored', tables: tables(2), total_rows: 2, message: '복원이 끝났습니다.' });
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await openTab('예산 기간');
    await waitFor(() => expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1));
    await openTab('카테고리');
    await waitFor(() => expect(m.getCategories.mock.calls.length).toBeGreaterThanOrEqual(1));
    const catCalls = m.getCategories.mock.calls.length;

    await runRestore();
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(m.getAccounts.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(m.getBudgetPeriods.mock.calls.length).toBeGreaterThan(1));
    expect(m.getCategories.mock.calls.length).toBeGreaterThan(catCalls);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // 결과 화면은 다시 만들어지지 않고 유지된다.
    expect(screen.getByTestId('backup-result')).toBeInTheDocument();
  });

  it('no_change·실패·미리보기만으로는 onChanged도 재조회도 없다', async () => {
    m.previewBackup.mockResolvedValue({ ...preview, tables: tables(0), total_rows: 0, no_change: true });
    m.restoreBackup.mockResolvedValue({ status: 'no_change', tables: tables(0), total_rows: 0, message: '빈 백업이라 변경된 내용이 없습니다.' });
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await runRestore();
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('변경 없음');
    await new Promise(r => setTimeout(r, 30));
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getAccounts).toHaveBeenCalledTimes(1);
  });

  it('복원 응답 유실(네트워크)도 성공으로 추정해 재조회·onChanged 하지 않는다', async () => {
    const { BinaryApiError } = await import('../api/client');
    m.previewBackup.mockResolvedValue(preview);
    m.restoreBackup.mockRejectedValue(new BinaryApiError('network', 0, null, '응답 없음'));
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await runRestore();
    expect(await screen.findByTestId('backup-error')).toHaveTextContent('저장 여부를 알 수 없습니다');
    await new Promise(r => setTimeout(r, 30));
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getAccounts).toHaveBeenCalledTimes(1);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('상위 onChanged가 rejected Promise여도 열린 화면 재조회는 유지되고 복원 완료·재복원 차단·확인 안내가 남는다', async () => {
    m.previewBackup.mockResolvedValue(preview);
    m.restoreBackup.mockResolvedValue({ status: 'restored', tables: tables(2), total_rows: 2, message: '복원이 끝났습니다.' });
    const onChanged = vi.fn(() => Promise.reject(new Error('dashboard reload failed')));
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await runRestore();
    const r = await screen.findByTestId('backup-result');
    await waitFor(() => expect(r).toHaveTextContent('다시 복원하지 마세요'));
    expect(r).toHaveTextContent('복원이 끝났습니다');
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(m.getAccounts.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByTestId('backup-error')).toBeNull();
    expect(screen.queryByRole('button', { name: /복원 실행/ })).toBeNull();
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('onChanged를 넘기지 않아도 복원 성공 처리가 오류 없이 끝나고 열린 화면은 재조회된다', async () => {
    m.previewBackup.mockResolvedValue(preview);
    m.restoreBackup.mockResolvedValue({ status: 'restored', tables: tables(2), total_rows: 2, message: '복원이 끝났습니다.' });
    render(<ManagePanel />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await runRestore();
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    await waitFor(() => expect(m.getAccounts.mock.calls.length).toBeGreaterThan(1));
  });
});
