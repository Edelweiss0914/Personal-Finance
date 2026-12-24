import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../api', () => ({
  getAccounts: vi.fn(),
  createAccount: vi.fn(),
  updateAccount: vi.fn(),
  getCategories: vi.fn(),
  getAllTransactions: vi.fn(),
  createCategory: vi.fn(),
  updateCategory: vi.fn(),
  reorderCategories: vi.fn(),
  getBudgetPeriods: vi.fn(),
  getBudgetCorrections: vi.fn(),
  downloadBackup: vi.fn(),
  previewBackup: vi.fn(),
  restoreBackup: vi.fn(),
  previewLedgerReset: vi.fn(),
  resetLedger: vi.fn(),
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
// 최소 fixture(이유): 백업·복원 탭의 인증 패널이 마운트 때 GET /owner-auth/status 를 부른다. 이 파일은 그 fetch 를 지정하지 않아
// 첫 상태 조회 실패가 암묵적이었고, 이제 첫 조회 실패/진행 중에는 미리보기·복원이 막히므로 실제 서버 계약의 7개 필드
// disabled-status 응답(기능 꺼짐)을 명시한다. 가상 합성 응답이며, 예상 밖 fetch 는 숨기지 않고 실패하도록 둔다(이 URL 외에는 오류).
const OWNER_OFF = { enabled: false, authenticated: false, code_sent: false, recipient: null, expires_at: null, retry_after_seconds: 0, csrf_token: null };
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url) === '/api/v1/owner-auth/status') {
      return new Response(JSON.stringify(OWNER_OFF), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`예상 밖 fetch: ${String(url)}`);
  }));
  m.getAccounts.mockResolvedValue([acc(1, '급여계좌', true)]);
  m.getCategories.mockResolvedValue([cat(1, '월세', true), cat(2, '취미', false)]);
  m.getBudgetPeriods.mockResolvedValue([]);
  m.getAllTransactions.mockResolvedValue([]);
  m.getBudgetCorrections.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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


  it('분류 이름·필수 속성을 저장하면 이미 열었던 거래 탭도 새 분류 목록을 다시 조회한다(저장 실패 시에는 다시 만들지 않는다)', async () => {
    m.updateCategory.mockRejectedValueOnce(new Error('저장 실패')).mockResolvedValue(cat(2, '취미생활', true));
    render(<ManagePanel />);
    await openPanel();
    await openTab('거래');
    await waitFor(() => expect(m.getAllTransactions).toHaveBeenCalledTimes(1));
    const catCallsBefore = m.getCategories.mock.calls.length;
    await openTab('카테고리');
    fireEvent.click(within(await rowOf('취미')).getByText('편집'));
    let dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByText('저장'));
    await waitFor(() => expect(m.updateCategory).toHaveBeenCalledTimes(1));
    // 첫 저장은 실패: 거래 탭은 그대로(재조회 없음), 입력 창은 남아 있다
    expect(m.getAllTransactions).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    dlg = screen.getByRole('dialog');
    fireEvent.click(within(dlg).getByText('저장'));
    await waitFor(() => expect(m.updateCategory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(m.getAllTransactions.mock.calls.length).toBeGreaterThan(1));
    expect(m.getCategories.mock.calls.length).toBeGreaterThan(catCallsBefore);
    // 이력 표시용 조회는 비활성 포함 opt-in
    expect(m.getCategories.mock.calls.some(c => c[1]?.includeInactive === true)).toBe(true);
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
    await screen.findByTestId('owner-auth-disabled');   // 첫 상태 조회가 끝나야 미리보기를 시작할 수 있다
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

  // ── 전체 장부 삭제 → 상위 대시보드 + 이미 열린 관리 화면 재조회 ──
  const resetPreview = { status: 'ok', tables: tables(2), total_rows: 2, no_change: false, confirm_token: 'reset-tok-synthetic', expires_in_seconds: 600, message: 'ok' };
  const resetResult = { status: 'cleared', tables: tables(2), total_rows: 2, message: '전체 장부를 삭제했습니다.', post_commit_verified: true, cleanup_error: false };

  async function runReset() {
    await openTab('백업·복원');
    await screen.findByTestId('owner-auth-disabled');
    fireEvent.click(screen.getByRole('button', { name: /삭제 대상 건수 확인/ }));
    await screen.findByTestId('ledger-reset-preview');
    fireEvent.change(screen.getByLabelText('삭제 확인 문구 입력'), { target: { value: '전체 장부 삭제' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /전체 장부 삭제에 동의/ }));
    fireEvent.click(screen.getByRole('button', { name: /전체 장부 삭제 실행/ }));
  }

  it('전체 삭제가 확정되면 onChanged 1회 + 이미 열었던 계좌·예산·카테고리 화면이 다시 조회되고 영수증은 유지된다', async () => {
    m.previewLedgerReset.mockResolvedValue(resetPreview);
    m.resetLedger.mockResolvedValue(resetResult);
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await openTab('예산 기간');
    await waitFor(() => expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1));
    await openTab('카테고리');
    await waitFor(() => expect(m.getCategories.mock.calls.length).toBeGreaterThanOrEqual(1));
    const catCalls = m.getCategories.mock.calls.length;

    await runReset();
    expect(await screen.findByTestId('ledger-reset-result')).toHaveTextContent('전체 장부를 삭제했습니다');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(m.getAccounts.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(m.getBudgetPeriods.mock.calls.length).toBeGreaterThan(1));
    expect(m.getCategories.mock.calls.length).toBeGreaterThan(catCalls);
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
    expect(m.resetLedger).toHaveBeenCalledWith('reset-tok-synthetic', '전체 장부 삭제', true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ledger-reset-result')).toBeInTheDocument();
  });

  it('삭제 실패·응답 유실은 onChanged 도 재조회도 하지 않고 삭제 여부 불명으로 안내한다', async () => {
    const { BinaryApiError } = await import('../api/client');
    m.previewLedgerReset.mockResolvedValue(resetPreview);
    m.resetLedger.mockRejectedValue(new BinaryApiError('network', 0, null, '응답 없음'));
    const onChanged = vi.fn();
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await runReset();
    expect(await screen.findByTestId('ledger-reset-error')).toHaveTextContent('삭제 여부를 알 수 없습니다');
    await new Promise(r => setTimeout(r, 30));
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getAccounts).toHaveBeenCalledTimes(1);
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
  });

  it('상위 onChanged가 rejected Promise여도 열린 화면 재조회와 삭제 영수증은 유지되고 재삭제를 권하지 않는다', async () => {
    m.previewLedgerReset.mockResolvedValue(resetPreview);
    m.resetLedger.mockResolvedValue(resetResult);
    const onChanged = vi.fn(() => Promise.reject(new Error('dashboard reload failed')));
    render(<ManagePanel onChanged={onChanged} />);
    await openPanel();
    await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
    await runReset();
    const r = await screen.findByTestId('ledger-reset-result');
    await waitFor(() => expect(r).toHaveTextContent('새로 고치는 중 오류'));
    expect(r).toHaveTextContent('전체 장부를 삭제했습니다');
    await waitFor(() => expect(m.getAccounts.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByTestId('ledger-reset-error')).toBeNull();
    expect(screen.queryByRole('button', { name: /전체 장부 삭제 실행/ })).toBeNull();
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
  });
});
