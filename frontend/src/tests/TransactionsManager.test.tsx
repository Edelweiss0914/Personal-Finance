import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

// 목록 조회 계약: 실제 getAllTransactions(실제 getTransactions → 실제 URL 조립)를 그대로 쓰고,
// 맨 아래 fetch 계층(api.get)만 페이지 응답 함수(pageGet)로 바꾼다. pageGet은 {limit, offset}만 받는다.
const pageGet = vi.hoisted(() => vi.fn());

// 요청 키를 예측 가능하게: key-1, key-2 …
const keySeq = vi.hoisted(() => ({ n: 0 }));

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    newRequestKey: () => `key-${++keySeq.n}`,
    api: {
      get: (path: string) => {
        const u = new URL(path, 'http://local');
        if (u.pathname !== '/transactions') throw new Error(`unexpected GET ${path}`);
        const l = u.searchParams.get('limit');
        const o = u.searchParams.get('offset');
        return pageGet({ ...(l ? { limit: Number(l) } : {}), ...(o ? { offset: Number(o) } : {}) });
      },
    },
  };
});

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    getTransactions: pageGet,
    getAllTransactions: actual.getAllTransactions,
    createTransaction: vi.fn(),
    updateTransaction: vi.fn(),
    deleteTransaction: vi.fn(),
    reverseTransaction: vi.fn(),
    getTransactionRefunds: vi.fn(),
    getAccounts: vi.fn(),
    getCategories: vi.fn(),
    getBudgetCorrectionOperation: vi.fn(),
  };
});

import * as api from '../api';
import { ApiError } from '../api/client';
import { TransactionsManager } from '../components/manage/TransactionsManager';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const TX = [{
  id: 1, kind: 'expense', amount: 5000, occurred_on: '2026-12-12', category_id: null,
  merchant: '가게', memo: null, status: 'normal', original_id: null, created_at: '',
  ledger_entries: [{ account_id: 1, signed_amount: -5000 }],
}];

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
  keySeq.n = 0;
  m.getAccounts.mockResolvedValue([{ id: 1, name: '현금', active: true }]);
  m.getCategories.mockResolvedValue([]);
  m.getBudgetCorrectionOperation.mockImplementation(async (key: string) => ({
    operation_id: 1, operation: 'delete', request_key: key, transaction_id: 1, replayed: false, created_at: '', events: [],
  }));
});
afterEach(cleanup);

// 행 작업은 '더보기' 버튼을 눌러 메뉴를 연 뒤 항목을 고른다(hover 전용 아님).
function openMenu(idx = 0) {
  fireEvent.click(screen.getAllByRole('button', { name: '더보기' })[idx]);
}
// 닫히는 중(jsdom은 애니메이션을 끝내지 않음)이거나 숨겨진 메뉴는 열린 것으로 세지 않는다.
function openMenuPopups() {
  return Array.from(document.querySelectorAll('.ant-dropdown')).filter(
    el => !/ant-dropdown-hidden|-leave/.test(el.className),
  );
}
async function pickAction(label: string | RegExp, idx = 0) {
  openMenu(idx);
  const items = await screen.findAllByRole('menuitem', { name: label });
  fireEvent.click(items[items.length - 1]);
}
async function confirmDelete(idx = 0) {
  await pickAction('삭제', idx);
  const buttons = await screen.findAllByRole('button', { name: '삭제' });
  fireEvent.click(buttons[buttons.length - 1]);
}

describe('TransactionsManager request failures', () => {
  it('first load failure is shown as an error, not an empty ledger; retry recovers', async () => {
    m.getTransactions.mockRejectedValueOnce(new ApiError(500, 'boom')).mockResolvedValue(TX);
    render(<TransactionsManager />);
    expect(await screen.findByText(/빈 장부가 아닙니다/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '다시 조회' }));
    expect(await screen.findByText('가게')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/빈 장부가 아닙니다/)).toBeNull());
  });

  it('delete failure: error shown, parent not notified, list kept', async () => {
    m.getTransactions.mockResolvedValue(TX);
    m.deleteTransaction.mockRejectedValue(new ApiError(409, 'conflict'));
    const onChanged = vi.fn();
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    await confirmDelete();
    expect(await screen.findByText(/거래 삭제 실패/)).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByText('가게')).toBeTruthy();
  });

  it('StrictMode effect re-run still ends loading and shows the rows', async () => {
    m.getTransactions.mockResolvedValue(TX);
    render(<StrictMode><TransactionsManager /></StrictMode>);
    expect(await screen.findByText('가게')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('.ant-spin-spinning')).toBeNull());
    expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('delete succeeds but onChanged throws: not shown as a failure, delete sent once', async () => {
    m.getTransactions.mockResolvedValue(TX);
    m.deleteTransaction.mockResolvedValue(undefined);
    const onChanged = vi.fn(() => { throw new Error('parent boom'); });
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    await confirmDelete();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 50));
    expect(screen.queryByText(/거래 삭제 실패/)).toBeNull();
    expect(m.deleteTransaction).toHaveBeenCalledTimes(1);
  });

  it('edit failure is shown inside the open modal and the input is kept', async () => {
    m.getTransactions.mockResolvedValue(TX);
    m.updateTransaction.mockRejectedValue(new ApiError(409, 'locked'));
    render(<TransactionsManager />);
    await screen.findByText('가게');
    await pickAction('편집');
    const input = (await screen.findAllByDisplayValue('가게'))[0] as HTMLInputElement;
    fireEvent.change(input, { target: { value: '새가게' } });
    fireEvent.click(screen.getByRole('button', { name: /저\s*장/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText(/거래 편집 실패/)).toBeTruthy());
    expect((within(dialog).getByDisplayValue('새가게') as HTMLInputElement).value).toBe('새가게');
  });

  it('create succeeds but onChanged rejects/throws: modal closes, no failure, no resend', async () => {
    m.getTransactions.mockResolvedValue(TX);
    m.createTransaction.mockResolvedValue({});
    const onChanged = vi.fn(() => { throw new Error('boom'); });
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    await waitFor(() => expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /거래 추가/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('종류')).toBeTruthy();
    // drive the form through the public submit path with an income row
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[0]);
    fireEvent.click(await screen.findByText('수입', { selector: '.ant-select-item-option-content' }));
    fireEvent.click(within(dialog).getByText('오늘'));
    fireEvent.change(within(dialog).getByRole('spinbutton'), { target: { value: '1000' } });
    fireEvent.mouseDown(await within(dialog).findByLabelText('계좌'));
    fireEvent.click(await screen.findByText('현금', { selector: '.ant-select-item-option-content' }));
    fireEvent.click(within(dialog).getByRole('button', { name: /추\s*가/ }));
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await new Promise(r => setTimeout(r, 50));
    expect(screen.queryByText(/거래 추가 실패/)).toBeNull();
    expect(m.createTransaction).toHaveBeenCalledTimes(1);
  });

  it('delete succeeds but refresh fails: reported separately, parent notified, delete sent once', async () => {
    m.getTransactions.mockResolvedValueOnce(TX).mockRejectedValue(new ApiError(500, 'down'));
    m.deleteTransaction.mockResolvedValue(undefined);
    const onChanged = vi.fn();
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    await confirmDelete();
    expect(await screen.findByText(/처리됐으나 목록 재조회에 실패/)).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(m.deleteTransaction).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/이전에 불러온 자료/)).toBeTruthy();
  });

  describe('modal request lifecycle', () => {
    const TX2 = [...TX, { ...TX[0], id: 2, merchant: '다른가게' }];
    function deferred() {
      let resolve!: (v?: unknown) => void; let reject!: (e: unknown) => void;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }
    async function startEdit(): Promise<{ dialog: HTMLElement; d: ReturnType<typeof deferred> }> {
      m.getTransactions.mockResolvedValue(TX2);
      const d = deferred();
      m.updateTransaction.mockReturnValue(d.promise);
      render(<TransactionsManager />);
      await screen.findByText('다른가게');
      await pickAction('편집');
      const input = (await screen.findAllByDisplayValue('가게'))[0] as HTMLInputElement;
      fireEvent.change(input, { target: { value: '새가게' } });
      fireEvent.click(screen.getByRole('button', { name: /저\s*장/ }));
      await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(1));
      return { dialog: await screen.findByRole('dialog'), d };
    }

    it('cannot close the edit modal while saving; late failure shows in the same modal with input kept', async () => {
      const { dialog, d } = await startEdit();
      fireEvent.click(within(dialog).getByRole('button', { name: /취\s*소/ }));
      fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 27 });
      await new Promise(r => setTimeout(r, 30));
      expect(screen.queryByRole('dialog')).not.toBeNull();
      expect((within(screen.getByRole('dialog')).getByDisplayValue('새가게') as HTMLInputElement).value).toBe('새가게');
      d.reject(new ApiError(409, 'locked'));
      await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(/거래 편집 실패/)).toBeTruthy());
      expect((within(screen.getByRole('dialog')).getByDisplayValue('새가게') as HTMLInputElement).value).toBe('새가게');
    });

    it('cannot switch to another transaction while saving; late success closes the modal once', async () => {
      const { d } = await startEdit();
      // 저장 중에는 다른 행의 더보기 버튼이 막혀 메뉴가 열리지 않는다.
      const more = screen.getAllByRole('button', { name: '더보기', hidden: true })[1] as HTMLButtonElement;
      expect(more.disabled).toBe(true);
      fireEvent.click(more);
      await new Promise(r => setTimeout(r, 30));
      expect(openMenuPopups()).toHaveLength(0);
      expect(screen.queryByDisplayValue('다른가게')).toBeNull();
      expect((screen.getByDisplayValue('새가게') as HTMLInputElement).value).toBe('새가게');
      d.resolve({});
      await waitFor(() => expect(document.querySelector('.ant-modal.ant-zoom-leave')).not.toBeNull()); // jsdom never finishes the close animation
      expect(m.updateTransaction).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/거래 편집 실패/)).toBeNull();
    });

    it('double submit while saving sends only one request', async () => {
      const { dialog } = await startEdit();
      const form = dialog.querySelector('form') as HTMLFormElement;
      fireEvent.submit(form);
      fireEvent.submit(form);
      await new Promise(r => setTimeout(r, 30));
      expect(m.updateTransaction).toHaveBeenCalledTimes(1);
    });

    it('cannot close the create modal while saving; late failure stays in it', async () => {
      m.getTransactions.mockResolvedValue(TX);
      const d = deferred();
      m.createTransaction.mockReturnValue(d.promise);
      render(<TransactionsManager />);
      await screen.findByText('가게');
      await waitFor(() => expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: /거래 추가/ }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[0]);
      fireEvent.click(await screen.findByText('수입', { selector: '.ant-select-item-option-content' }));
      fireEvent.click(within(dialog).getByText('오늘'));
      fireEvent.change(within(dialog).getByRole('spinbutton'), { target: { value: '1000' } });
      fireEvent.mouseDown(await within(dialog).findByLabelText('계좌'));
      fireEvent.click(await screen.findByText('현금', { selector: '.ant-select-item-option-content' }));
      fireEvent.click(within(dialog).getByRole('button', { name: /추\s*가/ }));
      await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(1));
      fireEvent.click(within(dialog).getByRole('button', { name: /취\s*소/ }));
      fireEvent.keyDown(dialog, { key: 'Escape', keyCode: 27 });
      fireEvent.submit(dialog.querySelector('form') as HTMLFormElement);
      await new Promise(r => setTimeout(r, 30));
      expect(screen.queryByRole('dialog')).not.toBeNull();
      expect(m.createTransaction).toHaveBeenCalledTimes(1);
      d.reject(new ApiError(500, 'down'));
      await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(/거래 추가 실패/)).toBeTruthy());
      expect((within(screen.getByRole('dialog')).getByRole('spinbutton') as HTMLInputElement).value).toContain('1');
    });
  });
});

// ── M1-3: 원거래 환불 기록 (합성 예시 데이터) ──────────────────────────────────
describe('TransactionsManager refunds', () => {
  const REFUND_FIELDS = { refunded_amount: 0, remaining_refundable: 5000, net_amount: 5000, refund_count: 0, unconfirmed_cancel: false };
  const ORIG = { ...TX[0], ...REFUND_FIELDS };
  const PARTIAL = { ...TX[0], id: 5, status: 'partial_refund', merchant: '부분가게', refunded_amount: 2000, remaining_refundable: 3000, net_amount: 3000, refund_count: 1, unconfirmed_cancel: false };
  const REFUND_ROW = { ...TX[0], id: 6, amount: 2000, status: 'cancelled', original_id: 5, merchant: '환불행', occurred_on: '2026-12-13', ledger_entries: [{ account_id: 1, signed_amount: 2000 }], refunded_amount: 0, remaining_refundable: 0, net_amount: 0, refund_count: 0, unconfirmed_cancel: false };
  const DONE = { ...TX[0], id: 7, status: 'cancelled', merchant: '완료가게', refunded_amount: 5000, remaining_refundable: 0, net_amount: 0, refund_count: 1, unconfirmed_cancel: false };
  const LEGACY = { ...TX[0], id: 8, status: 'cancelled', merchant: '옛취소', refunded_amount: 0, remaining_refundable: 0, net_amount: 0, refund_count: 0, unconfirmed_cancel: true };
  const INCOME = { ...ORIG, id: 9, kind: 'income', merchant: '월급', ledger_entries: [{ account_id: 1, signed_amount: 5000 }], remaining_refundable: 5000 };

  async function openRefund(label = '환불 기록') {
    await pickAction(label);
    return await screen.findByRole('dialog');
  }

  it('shows principal, cumulative and remaining, and sends the confirmed remaining with a partial amount', async () => {
    m.getTransactions.mockResolvedValue([ORIG]);
    m.reverseTransaction.mockResolvedValue({});
    const onChanged = vi.fn();
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    const dialog = await openRefund();
    expect(within(dialog).getByText(/원금: 5,000원/)).toBeTruthy();
    expect(within(dialog).getByText(/누적 환불: 0원/)).toBeTruthy();
    expect(within(dialog).getByText(/남은 환불 가능액/)).toBeTruthy();
    expect(within(dialog).getByText(/실제 금융기관에 환불을 요청하지 않/)).toBeTruthy();
    fireEvent.click(within(dialog).getByText('부분 금액'));
    fireEvent.change(await within(dialog).findByRole('spinbutton'), { target: { value: '1000' } });
    fireEvent.change(within(dialog).getByPlaceholderText('YYYY-MM-DD'), { target: { value: '2026-12-12' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /기록\s*저장/ }));
    await waitFor(() => expect(m.reverseTransaction).toHaveBeenCalledTimes(1));
    expect(m.reverseTransaction).toHaveBeenCalledWith(1, { occurred_on: '2026-12-12', amount: 1000, expected_remaining: 5000 });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.getTransactions.mock.calls.length).toBeGreaterThanOrEqual(2); // 저장 후 목록 재조회
  });

  it('full-remaining mode sends no amount, only the confirmed remaining', async () => {
    m.getTransactions.mockResolvedValue([ORIG]);
    m.reverseTransaction.mockResolvedValue({});
    render(<TransactionsManager />);
    await screen.findByText('가게');
    const dialog = await openRefund();
    fireEvent.change(within(dialog).getByPlaceholderText('YYYY-MM-DD'), { target: { value: '2026-12-12' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /기록\s*저장/ }));
    await waitFor(() => expect(m.reverseTransaction).toHaveBeenCalledTimes(1));
    expect(m.reverseTransaction).toHaveBeenCalledWith(1, { occurred_on: '2026-12-12', expected_remaining: 5000 });
  });

  it('a rejected refund shows the reason inside the dialog, keeps the input and does not notify the parent', async () => {
    m.getTransactions.mockResolvedValue([ORIG]);
    m.reverseTransaction.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '지출일과 환불일의 월이 달라 기록할 수 없습니다.' })));
    const onChanged = vi.fn();
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    const dialog = await openRefund();
    fireEvent.click(within(dialog).getByText('부분 금액'));
    fireEvent.change(await within(dialog).findByRole('spinbutton'), { target: { value: '1500' } });
    fireEvent.change(within(dialog).getByPlaceholderText('YYYY-MM-DD'), { target: { value: '2027-01-02' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /기록\s*저장/ }));
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(/월이 달라 기록할 수 없습니다/)).toBeTruthy());
    const again = screen.getByRole('dialog');
    expect((within(again).getByPlaceholderText('YYYY-MM-DD') as HTMLInputElement).value).toBe('2027-01-02');
    expect((within(again).getByRole('spinbutton') as HTMLInputElement).value).toContain('1500');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('partially refunded original shows status, cumulative/remaining and its linked history; edit/delete are blocked', async () => {
    m.getTransactions.mockResolvedValue([PARTIAL, REFUND_ROW]);
    m.getTransactionRefunds.mockResolvedValue([REFUND_ROW]);
    render(<TransactionsManager />);
    await screen.findByText('부분가게');
    expect(screen.getAllByText('부분환불').length).toBeGreaterThan(0);
    const dialog = await openRefund();
    expect(await within(dialog).findByText(/2026-12-13/)).toBeTruthy(); // 연결된 환불 이력
    expect(m.getTransactionRefunds).toHaveBeenCalledWith(5);
    cleanup();
    m.getTransactions.mockResolvedValue([PARTIAL, REFUND_ROW]);
    render(<TransactionsManager />);
    await screen.findByText('부분가게');
    for (const i of [0, 1]) {
      openMenu(i);
      const edit = (await screen.findAllByRole('menuitem', { name: '편집' })).pop() as HTMLElement;
      const del = (await screen.findAllByRole('menuitem', { name: '삭제' })).pop() as HTMLElement;
      expect(edit.getAttribute('aria-disabled')).toBe('true');
      expect(del.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(del);
      fireEvent.click(edit);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(m.deleteTransaction).not.toHaveBeenCalled();
  });

  it('completed originals, refund rows and unlinked old cancellations offer no refund button; old ones are flagged', async () => {
    m.getTransactions.mockResolvedValue([DONE, REFUND_ROW, LEGACY]);
    render(<TransactionsManager />);
    await screen.findByText('완료가게');
    expect(screen.getAllByText(/합계 미확정/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/환불 내역/).length).toBeGreaterThan(0);
    const edits: HTMLElement[] = [];
    for (const i of [0, 1, 2]) {
      openMenu(i);
      edits.push((await screen.findAllByRole('menuitem', { name: '편집' })).pop() as HTMLElement);
    }
    expect(screen.queryAllByRole('menuitem', { name: '환불 기록', hidden: true })).toHaveLength(0);
    expect(screen.queryAllByRole('menuitem', { name: /전액\s*취소/, hidden: true })).toHaveLength(0);
    // 미연결 일반(옛) 거래의 편집은 유지: 환불 연결된 행(DONE·REFUND_ROW)은 막히고 옛 취소(LEGACY)는 열려 있다.
    expect(edits.map(e => e.getAttribute('aria-disabled'))).toEqual(['true', 'true', 'false']);
  });

  it('income gets a full-cancel only action without a partial amount input', async () => {
    m.getTransactions.mockResolvedValue([INCOME]);
    render(<TransactionsManager />);
    await screen.findByText('월급');
    openMenu();
    expect(await screen.findByRole('menuitem', { name: /전액\s*취소/ })).toBeTruthy();
    expect(screen.queryAllByRole('menuitem', { name: '환불 기록' })).toHaveLength(0);
    fireEvent.click(screen.getByRole('menuitem', { name: /전액\s*취소/ }));
    const ok = (await screen.findAllByRole('button', { name: /전액\s*취소/ })).pop() as HTMLElement;
    m.reverseTransaction.mockResolvedValue({});
    fireEvent.click(ok);
    await waitFor(() => expect(m.reverseTransaction).toHaveBeenCalledTimes(1));
    const body = m.reverseTransaction.mock.calls[0][1];
    expect(body.amount).toBeUndefined();
    expect(body.expected_remaining).toBe(5000);
  });
});

// ── M1-4: 교차 달·급여기간 환불 안내 (합성 예시) ────────────────────────────────
describe('TransactionsManager cross-period refunds (M1-4)', () => {
  const ORIG = { ...TX[0], amount: 30000, ledger_entries: [{ account_id: 1, signed_amount: -30000 }], occurred_on: '2026-11-20',
    refunded_amount: 0, remaining_refundable: 30000, net_amount: 30000, period_amount: 30000, refund_count: 0, unconfirmed_cancel: false };
  const PARTIAL = { ...ORIG, id: 5, status: 'partial_refund', merchant: '부분가게', refunded_amount: 10000, remaining_refundable: 20000, net_amount: 20000, refund_count: 1 };

  async function submitRefund(day: string) {
    await pickAction('환불 기록');
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('부분 금액'));
    fireEvent.change(await within(dialog).findByRole('spinbutton'), { target: { value: '10000' } });
    fireEvent.change(within(dialog).getByPlaceholderText('YYYY-MM-DD'), { target: { value: day } });
    fireEvent.click(within(dialog).getByRole('button', { name: /기록\s*저장/ }));
  }

  it('a different-month refund date is sent as typed and explains that it lowers the refund month only', async () => {
    m.getTransactions.mockResolvedValue([ORIG]);
    m.reverseTransaction.mockResolvedValue({ budget_applied: true, budget_note: null });
    render(<TransactionsManager />);
    await screen.findByText('가게');
    await pickAction('환불 기록');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/받은 날짜의 달·급여기간에서 차감/)).toBeTruthy();
    expect(within(dialog).getByText(/원래 기간의 소비·예산은 바뀌지 않/)).toBeTruthy();
    cleanup();
    m.getTransactions.mockResolvedValue([ORIG]);
    render(<TransactionsManager />);
    await screen.findByText('가게');
    await submitRefund('2026-12-12');
    await waitFor(() => expect(m.reverseTransaction).toHaveBeenCalledWith(1, { occurred_on: '2026-12-12', amount: 10000, expected_remaining: 30000 }));
    expect(await screen.findByText(/환불일 기간의 예산에 반영/)).toBeTruthy();
  });

  it('saved without budget: the ledger/history result is confirmed and the budget non-application is stated with its reason', async () => {
    m.getTransactions.mockResolvedValue([ORIG]);
    m.reverseTransaction.mockResolvedValue({ budget_applied: false, budget_note: '환불일(2026-12-12)에 해당하는 예산 기간이 없어 예산에는 반영되지 않았습니다.' });
    render(<TransactionsManager />);
    await screen.findByText('가게');
    await submitRefund('2026-12-12');
    expect(await screen.findByText(/환불 기록은 저장되었습니다/)).toBeTruthy();
    expect(screen.getByText(/예산에는 반영되지 않았습니다/)).toBeTruthy();
    expect(screen.queryByText(/취소\/환불 실패/)).toBeNull();
  });

  it('rejection reasons (closed refund date / overlapping periods) stay in the dialog with the input kept', async () => {
    m.getTransactions.mockResolvedValue([ORIG]);
    m.reverseTransaction.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '환불일이 이미 마감된 예산 기간에 속해 환불을 기록할 수 없습니다.' })));
    const onChanged = vi.fn();
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('가게');
    await submitRefund('2026-11-25');
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(/이미 마감된 예산 기간/)).toBeTruthy());
    expect((within(screen.getByRole('dialog')).getByPlaceholderText('YYYY-MM-DD') as HTMLInputElement).value).toBe('2026-11-25');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('labels the original’s net as "after all refunds" and keeps cumulative / remaining from the server', async () => {
    m.getTransactions.mockResolvedValue([PARTIAL]);
    m.getTransactionRefunds.mockResolvedValue([]);
    render(<TransactionsManager />);
    await screen.findByText('부분가게');
    expect(screen.getByText(/전체 환불 반영 후 20,000원/)).toBeTruthy();
    await pickAction('환불 기록');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/원금: 30,000원/)).toBeTruthy();
    expect(within(dialog).getByText(/누적 환불: 10,000원/)).toBeTruthy();
    expect(within(dialog).getByText(/남은 환불 가능액: 20,000원/)).toBeTruthy();
    expect(within(dialog).getByText(/전체 환불 반영 후 금액: 20,000원/)).toBeTruthy();
  });
});

// Korea business-date defaults are independent of the host timezone.
describe('TransactionsManager default dates use Korea today', () => {
  const ORIG = { ...TX[0], refunded_amount: 0, remaining_refundable: 5000, net_amount: 5000, refund_count: 0, unconfirmed_cancel: false };
  const INCOME = { ...ORIG, id: 9, kind: 'income', merchant: '월급', ledger_entries: [{ account_id: 1, signed_amount: 5000 }] };
  const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
  const savedTz = env.TZ;

  afterEach(() => {
    vi.useRealTimers();
    if (savedTz === undefined) delete env.TZ; else env.TZ = savedTz;
  });

  // Host timezone, UTC instant, expected Korea date.
  const CASES: Array<[string, string, string]> = [
    ['UTC', '2026-12-15T15:00:00Z', '2026-12-16'],
    ['Asia/Seoul', '2026-12-15T16:30:00Z', '2026-12-16'],   // 한국 새벽 01:30, UTC는 전날
    ['Asia/Seoul', '2026-12-15T14:59:59Z', '2026-12-15'],   // 한국 23:59:59 (자정 직전)
    ['Asia/Seoul', '2026-12-15T15:00:00Z', '2026-12-16'],   // 한국 정확히 자정
    ['America/Los_Angeles', '2026-12-16T03:00:00Z', '2026-12-16'], // 로컬 전날 19:00, UTC는 다음날
    ['America/Los_Angeles', '2026-12-16T07:59:59Z', '2026-12-16'], // 로컬 23:59:59
    ['America/Los_Angeles', '2026-12-16T08:00:00Z', '2026-12-16'], // 로컬 자정
    ['America/Los_Angeles', '2027-01-01T03:00:00Z', '2027-01-01'], // 연말 경계
  ];

  for (const [tz, now, local] of CASES) {
    it(`refund form default date is Korea ${local} (TZ=${tz}, now=${now})`, async () => {
      env.TZ = tz;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      m.getTransactions.mockResolvedValue([ORIG]);
      render(<TransactionsManager />);
      await screen.findByText('가게');
      await pickAction('환불 기록');
      const dialog = await screen.findByRole('dialog');
      expect((within(dialog).getByPlaceholderText('YYYY-MM-DD') as HTMLInputElement).value).toBe(local);
    });

    it(`full cancel sends Korea ${local} as occurred_on (TZ=${tz}, now=${now})`, async () => {
      env.TZ = tz;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      m.getTransactions.mockResolvedValue([INCOME]);
      m.reverseTransaction.mockResolvedValue({});
      render(<TransactionsManager />);
      await screen.findByText('월급');
      await pickAction(/전액\s*취소/);
      const ok = (await screen.findAllByRole('button', { name: /전액\s*취소/ })).pop() as HTMLElement;
      fireEvent.click(ok);
      await waitFor(() => expect(m.reverseTransaction).toHaveBeenCalledTimes(1));
      expect(m.reverseTransaction).toHaveBeenCalledWith(9, { occurred_on: local, expected_remaining: 5000 });
    });
  }
});

// ── 목록 완전성: 100건·200건을 넘는 가상 장부에서 오래된 수입 (모두 합성 예시) ─────────
describe('TransactionsManager list completeness beyond one page (synthetic)', () => {
  type Row = Record<string, unknown> & { id: number; occurred_on: string; kind: string };
  const base = { category_id: null, memo: null, status: 'normal', original_id: null, created_at: '',
    refunded_amount: 0, remaining_refundable: 0, net_amount: 0, refund_count: 0, unconfirmed_cancel: false };
  // 최신 11월 지출 250건(id 1..250), 입력 순서상 나중이지만 날짜는 오래된 10월 수입(id 251)
  const NOV: Row[] = Array.from({ length: 250 }, (_, i) => ({
    ...base, id: i + 1, kind: 'expense', amount: 1000 + i, occurred_on: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
    merchant: `11월지출${i + 1}`, ledger_entries: [{ account_id: 1, signed_amount: -(1000 + i) }],
  }));
  const OCT_INCOME: Row = { ...base, id: 251, kind: 'income', amount: 3000000, occurred_on: '2026-10-05', category_id: 5,
    merchant: '10월월급', ledger_entries: [{ account_id: 1, signed_amount: 3000000 }] };
  const TOTAL = NOV.length + 1;
  const NEWEST = '11월지출224'; // 최신 날짜(11-28) 중 id가 가장 큰 행 = API 정렬상 첫 행

  let db: Row[];
  /** 실제 API 계약: occurred_on desc, id desc 정렬 후 limit(기본 100)·offset(기본 0) 적용. */
  function serve(p: { limit?: number; offset?: number } | undefined) {
    const sorted = [...db].sort((a, b) => (a.occurred_on === b.occurred_on ? b.id - a.id : a.occurred_on < b.occurred_on ? 1 : -1));
    const off = p?.offset ?? 0;
    return Promise.resolve(sorted.slice(off, off + (p?.limit ?? 100)));
  }
  const balance = () => db.reduce((s, r) => s + (r.ledger_entries as { signed_amount: number }[]).reduce((a, e) => a + e.signed_amount, 0), 0);

  beforeEach(() => {
    db = [...NOV];
    pageGet.mockImplementation(serve);
    m.getCategories.mockResolvedValue([{ id: 5, name: '급여' }]);
  });

  function incomeOnlyRowShown() { return screen.queryByText('10월월급'); }
  async function filterOctDates() {
    fireEvent.change(screen.getByPlaceholderText('시작일 (YYYY-MM-DD)'), { target: { value: '2026-10-01' } });
    fireEvent.change(screen.getByPlaceholderText('종료일 (YYYY-MM-DD)'), { target: { value: '2026-10-31' } });
  }

  it('user symptom: income typed after newer November rows is saved once, hits the balance, and is visible in the list', async () => {
    m.createTransaction.mockImplementation(async (body: { amount: number; occurred_on: string; account_id: number }) => {
      db.push({ ...OCT_INCOME, amount: body.amount, occurred_on: body.occurred_on });
      return {};
    });
    const before = balance();
    render(<TransactionsManager />);
    await screen.findByText(NEWEST);
    await waitFor(() => expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /거래 추가/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[0]);
    fireEvent.click(await screen.findByText('수입', { selector: '.ant-select-item-option-content' }));
    fireEvent.change(within(dialog).getByPlaceholderText('YYYY-MM-DD'), { target: { value: '2026-10-05' } });
    fireEvent.change(within(dialog).getByRole('spinbutton'), { target: { value: '3000000' } });
    fireEvent.mouseDown(await within(dialog).findByLabelText('계좌'));
    fireEvent.click(await screen.findByText('현금', { selector: '.ant-select-item-option-content' }));
    fireEvent.click(within(dialog).getByRole('button', { name: /추\s*가/ }));
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(1));
    // 저장·잔액 반영(영속성)은 목록 표시와 별개로 확인한다. 예산기간 API는 이 화면에서 쓰지 않는다(목에 없음).
    expect(m.createTransaction.mock.calls[0][0]).toMatchObject({ kind: 'income', amount: 3000000, occurred_on: '2026-10-05', account_id: 1 });
    expect(balance() - before).toBe(3000000);
    await waitFor(() => expect(pageGet.mock.calls.length).toBeGreaterThanOrEqual(2));
    // 목록 표시: 10월 날짜 범위로 좁히면 방금 저장한 수입이 보여야 한다.
    await filterOctDates();
    expect(await screen.findByText('10월월급')).toBeTruthy();
    expect(m.createTransaction).toHaveBeenCalledTimes(1);
  });

  it('reads every page with explicit offsets (limit-sized steps), in order, with no gaps or repeats', async () => {
    db = [...NOV, OCT_INCOME];
    render(<TransactionsManager />);
    await waitFor(() => expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(false));
    const calls = pageGet.mock.calls.map(c => c[0] as { limit?: number; offset?: number });
    expect(calls.length).toBe(Math.ceil(TOTAL / (calls[0].limit as number)));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    calls.forEach((c, i) => { expect(c.limit).toBe(calls[0].limit); expect(c.offset ?? 0).toBe(i * (c.limit as number)); });
    const seen = (await Promise.all(calls.map(c => serve(c)))).flat().map(r => r.id);
    expect(seen.length).toBe(TOTAL);
    expect(new Set(seen).size).toBe(TOTAL);
    // 서버 정렬 계약: 가장 오래된 날짜의 수입은 마지막 위치
    expect(seen[seen.length - 1]).toBe(251);
  });

  it('date, kind and category filters and table paging all include the old income beyond page one', async () => {
    db = [...NOV, OCT_INCOME];
    render(<TransactionsManager />);
    await screen.findByText(NEWEST);
    // 표 페이지 이동: 마지막 페이지(251건/20 = 13쪽)에 가장 오래된 수입이 있다
    expect(incomeOnlyRowShown()).toBeNull();
    fireEvent.click(screen.getByTitle('13').querySelector('a, button') ?? screen.getByTitle('13'));
    expect(await screen.findByText('10월월급')).toBeTruthy();
    // 날짜
    cleanup(); render(<TransactionsManager />); await screen.findByText(NEWEST);
    await filterOctDates();
    expect(await screen.findByText('10월월급')).toBeTruthy();
    // 종류
    cleanup(); render(<TransactionsManager />); await screen.findByText(NEWEST);
    fireEvent.mouseDown(screen.getAllByRole('combobox')[0]);
    fireEvent.click(await screen.findByText('수입', { selector: '.ant-select-item-option-content' }));
    expect(await screen.findByText('10월월급')).toBeTruthy();
    // 카테고리
    cleanup(); render(<TransactionsManager />); await screen.findByText(NEWEST);
    fireEvent.mouseDown(screen.getAllByRole('combobox')[1]);
    fireEvent.click(await screen.findByText('급여', { selector: '.ant-select-item-option-content' }));
    expect(await screen.findByText('10월월급')).toBeTruthy();
  });

  it('boundary: exactly two full pages needs a third (empty) request and shows every row once', async () => {
    const extra: Row[] = Array.from({ length: 150 }, (_, i) => ({
      ...base, id: 1000 + i, kind: 'expense', amount: 500, occurred_on: '2026-09-01', merchant: `9월지출${i}`,
      ledger_entries: [{ account_id: 1, signed_amount: -500 }],
    }));
    db = [...NOV, ...extra];                       // 400건 = 200 x 2
    render(<TransactionsManager />);
    await screen.findByText(NEWEST);
    const calls = pageGet.mock.calls.map(c => c[0] as { limit?: number; offset?: number });
    expect(calls.map(c => c.offset ?? 0)).toEqual([0, 200, 400]);
  });

  it('the same transaction on two pages (list changed while reading) is an error, never a double-counted total', async () => {
    db = [...NOV, OCT_INCOME];
    pageGet.mockImplementation((p: { limit?: number; offset?: number } | undefined) =>
      serve(p).then(rows => ((p?.offset ?? 0) > 0 ? [...rows, { ...NOV[0] }] : rows)));
    render(<TransactionsManager />);
    expect(await screen.findByText(/빈 장부가 아닙니다/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(NEWEST)).toBeNull();
  });

  it('a failing later page is an error, not a complete or empty ledger', async () => {
    db = [...NOV, OCT_INCOME];
    pageGet.mockImplementation((p: { limit?: number; offset?: number } | undefined) =>
      (p?.offset ?? 0) > 0 ? Promise.reject(new ApiError(500, 'page2 down')) : serve(p));
    render(<TransactionsManager />);
    expect(await screen.findByText(/빈 장부가 아닙니다/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(NEWEST)).toBeNull();
  });
});

// ── D028: 마감 뒤 정정 결과 안내·요청 키 (모든 값은 가상 합성 예시) ───────────────────
describe('TransactionsManager D028 정정 결과와 재요청 키', () => {
  const CATS2 = [{ id: 1, name: '용돈', kind: 'expense', active: true }, { id: 2, name: '식비', kind: 'expense', active: true }];
  const TXC = { ...TX[0], category_id: 1, merchant: '가게' };
  const TXC2 = { ...TXC, id: 2, merchant: '다른가게' };
  const evt = (over: Record<string, unknown> = {}) => ({
    id: 1, operation_id: 1, operation: 'create', request_key: 'key-1', transaction_id: 11, period_id: 10, allocation_id: 30, category_id: 1,
    usage_before: 0, usage_after: 20_000, delta_usage: 20_000, status: 'applied', hold_reason: null, message: null,
    balance_at_close: 100_000, carry_out_at_close: 100_000, corrected_balance: 80_000, corrected_carry_out: 80_000,
    target_period_id: 11, target_allocation_id: 40, applied_amount: -20_000, resolved_at: null, resolved_by_event_id: null,
    created_at: '2027-01-12T00:00:00Z', ...over,
  });
  const receipt = (events: unknown[], over: Record<string, unknown> = {}) => ({
    operation_id: 1, operation: 'create', request_key: 'key-1', transaction_id: 11, replayed: false, created_at: '', events, ...over,
  });
  beforeEach(() => { m.getCategories.mockResolvedValue(CATS2); m.getTransactions.mockResolvedValue([TXC, TXC2]); });

  async function fillCreate() {
    await waitFor(() => expect((screen.getByRole('button', { name: /거래 추가/ }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: /거래 추가/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.mouseDown(within(dialog).getAllByRole('combobox')[0]);
    const kinds = await screen.findAllByText('지출', { selector: '.ant-select-item-option-content' });
    fireEvent.click(kinds[kinds.length - 1]);
    fireEvent.click(within(dialog).getByText('오늘'));
    fireEvent.change(within(dialog).getByRole('spinbutton'), { target: { value: '20000' } });
    fireEvent.mouseDown(await within(dialog).findByLabelText('계좌'));
    const cash = await screen.findAllByText('현금', { selector: '.ant-select-item-option-content' });
    fireEvent.click(cash[cash.length - 1]);
    return dialog;
  }
  async function openCreate(parent: () => void = onChanged) {
    render(<TransactionsManager onChanged={parent} />);
    await screen.findByText('다른가게');
    return fillCreate();
  }
  const submitCreate = (dlg: HTMLElement) => fireEvent.click(within(dlg).getByRole('button', { name: /추\s*가/ }));
  const onChanged = vi.fn();
  beforeEach(() => onChanged.mockReset());

  async function openEdit(idx = 0) {
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('다른가게');
    await pickAction('편집', idx);
    const dlg = await screen.findByRole('dialog');
    return dlg;
  }
  const changeMemo = (dlg: HTMLElement, v: string) => {
    const memo = within(dlg).getAllByRole('textbox').find(el => (el as HTMLInputElement).id.endsWith('memo')) as HTMLInputElement;
    fireEvent.change(memo, { target: { value: v } });
  };
  const saveEdit = (dlg: HTMLElement) => fireEvent.click(within(dlg).getByRole('button', { name: /저\s*장/ }));

  it('거래 추가: 요청 키를 본문에 보내고, 응답 유실 뒤 같은 내용 재시도는 같은 키, 내용이 바뀌면 새 키', async () => {
    m.createTransaction.mockRejectedValueOnce(new Error('network')).mockRejectedValueOnce(new Error('network')).mockResolvedValue(receiptTx(null));
    const dlg = await openCreate();
    submitCreate(dlg);
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(1));
    expect(await within(dlg).findByText(/서버 처리 여부를 확인하지 못했습니다/)).toBeTruthy();
    submitCreate(dlg);
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(2));
    expect(m.createTransaction.mock.calls[0][0].request_key).toBe('key-1');
    expect(m.createTransaction.mock.calls[1][0].request_key).toBe('key-1');          // 같은 내용 → 같은 키
    expect(m.createTransaction.mock.calls[1][0]).toEqual(m.createTransaction.mock.calls[0][0]);
    await within(dlg).findByText(/서버 처리 여부를 확인하지 못했습니다/);
    fireEvent.change(within(dlg).getByRole('spinbutton'), { target: { value: '30000' } });
    submitCreate(dlg);
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(3));
    expect(m.createTransaction.mock.calls[2][0].request_key).toBe('key-2');          // 다른 내용 → 새 키
    expect(m.createTransaction.mock.calls[2][0].amount).toBe(30_000);
  });

  it('성공한 뒤 같은 입력을 다시 추가하면(서로 다른 실제 지출) 새 키를 쓴다', async () => {
    m.createTransaction.mockResolvedValue(receiptTx(null));
    let dlg = await openCreate();
    submitCreate(dlg);
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector('.ant-modal.ant-zoom-leave')).not.toBeNull());
    dlg = await fillCreate();                                // 같은 화면에서 같은 내용을 한 번 더 입력
    submitCreate(dlg);
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(2));
    expect(m.createTransaction.mock.calls[1][0]).toEqual({ ...m.createTransaction.mock.calls[0][0], request_key: 'key-2' });
  });

  function receiptTx(bc: unknown) { return { ...TXC, id: 11, budget_correction: bc }; }

  it('저장 결과 안내: 마감 기간 정정이 현재 기간에 반영되면 금액과 부호를 알린다', async () => {
    m.createTransaction.mockResolvedValue(receiptTx(receipt([evt()])));
    const dlg = await openCreate();
    submitCreate(dlg);
    const note = await screen.findByTestId('correction-notice');
    expect(note.textContent).toMatch(/거래가 저장되었습니다/);
    expect(note.textContent).toMatch(/지난 마감 기간.*용돈/);
    expect(note.textContent).toMatch(/2027-01-10|현재 기간 예산에 -20,000원 반영/);
    expect(note.className).toMatch(/ant-alert-success/);
  });

  it('저장 결과 안내: 거래는 저장됐지만 예산 반영이 보류되면 둘을 구분해 알리고 예산 화면으로 안내', async () => {
    const held = evt({ status: 'held', hold_reason: 'no_current_period', applied_amount: 0, target_period_id: null, target_allocation_id: null, message: '오늘 날짜가 속한 예산 기간이 없어 현재 기간에 반영하지 못했습니다.' });
    m.createTransaction.mockResolvedValue(receiptTx(receipt([held])));
    const dlg = await openCreate();
    submitCreate(dlg);
    const note = await screen.findByTestId('correction-notice');
    expect(note.textContent).toMatch(/거래는 저장되었습니다/);
    expect(note.textContent).toMatch(/예산 반영은 보류/);
    expect(note.textContent).toMatch(/오늘 날짜가 속한 예산 기간이 없어/);
    expect(note.textContent).toMatch(/예산 관리.*미반영 차액 다시 확인/);
    expect(note.className).toMatch(/ant-alert-warning/);
    expect(screen.queryByText(/거래 추가 실패/)).toBeNull();
  });

  it('저장 결과 안내: 이월에 영향이 없으면 그렇게 알리고, 영향 없는 거래(null)는 안내를 만들지 않는다', async () => {
    m.createTransaction.mockResolvedValueOnce(receiptTx(receipt([evt({ status: 'no_carry_effect', applied_amount: 0, target_period_id: null })])));
    const dlg = await openCreate();
    submitCreate(dlg);
    expect((await screen.findByTestId('correction-notice')).textContent).toMatch(/이월액은 달라지지 않아/);
    cleanup();
    m.createTransaction.mockResolvedValue(receiptTx(null));
    const dlg2 = await openCreate();
    submitCreate(dlg2);
    await waitFor(() => expect(m.createTransaction).toHaveBeenCalledTimes(2));
    await new Promise(r => setTimeout(r, 30));
    expect(screen.queryByTestId('correction-notice')).toBeNull();
  });

  it('저장 결과 안내: 같은 요청이 이미 처리되어 이전 결과를 돌려받았으면(replayed) 새로 반영하지 않았다고 알린다', async () => {
    m.createTransaction.mockResolvedValue(receiptTx(receipt([evt()], { replayed: true })));
    const dlg = await openCreate();
    submitCreate(dlg);
    expect((await screen.findByTestId('correction-notice')).textContent).toMatch(/이미 처리된 같은 요청.*다시 반영하지 않았습니다/);
  });

  it('저장은 성공했는데 목록 재조회·부모 알림이 실패해도 정정 안내는 남고 쓰기는 한 번만 보낸다', async () => {
    m.createTransaction.mockResolvedValue(receiptTx(receipt([evt({ status: 'held', hold_reason: 'no_link', applied_amount: 0, message: '확정 이월 연결이 없어 반영하지 않았습니다.' })])));
    m.getTransactions.mockResolvedValueOnce([TXC, TXC2]).mockRejectedValue(new ApiError(500, 'down'));
    const dlg = await openCreate(vi.fn(() => { throw new Error('parent'); }));
    submitCreate(dlg);
    expect((await screen.findByTestId('correction-notice')).textContent).toMatch(/확정 이월 연결이 없어/);
    expect(await screen.findByText(/처리됐으나 목록 재조회에 실패/)).toBeTruthy();
    expect(m.createTransaction).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/거래 추가 실패/)).toBeNull();
  });

  it('편집: 요청 키와 화면이 본 분류(expected_category_id)를 함께 보내고, 같은 수정 재시도는 같은 키', async () => {
    m.updateTransaction.mockRejectedValueOnce(new Error('network')).mockResolvedValue(receiptTx(null));
    const dlg = await openEdit(0);
    changeMemo(dlg, '점심');
    saveEdit(dlg);
    await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(1));
    await within(dlg).findByText(/거래 편집 실패/);
    saveEdit(dlg);
    await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(2));
    const [id1, body1] = m.updateTransaction.mock.calls[0];
    const [id2, body2] = m.updateTransaction.mock.calls[1];
    expect(id1).toBe(1); expect(id2).toBe(1);
    expect(body1).toMatchObject({ memo: '점심', expected_category_id: 1, request_key: 'key-1' });
    expect(body1).not.toHaveProperty('category_id');       // 분류를 건드리지 않은 메모 편집: 분류 키 생략(= 변경 안 함)
    expect(body2).toEqual(body1);
  });

  it('편집: 분류 비우기는 명시 null(기존 분류 확인값 포함)로 보낸다 — 생략으로 기존 분류가 남지 않는다', async () => {
    m.updateTransaction.mockResolvedValue(receiptTx(null));
    const dlg = await openEdit(0);
    const clear = dlg.querySelector('.ant-select-clear') as HTMLElement;
    expect(clear).toBeTruthy();
    fireEvent.mouseDown(clear); fireEvent.click(clear);
    saveEdit(dlg);
    await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(1));
    const body = m.updateTransaction.mock.calls[0][1];
    expect(body).toHaveProperty('category_id', null);
    expect(body).toHaveProperty('expected_category_id', 1);
  });

  it('편집: 원래 미분류였던 거래는 기대 분류를 명시 null로 보내 다른 곳에서 붙은 분류를 덮어쓰지 않는다', async () => {
    m.getTransactions.mockResolvedValue([TX[0], TXC2]);          // TX[0] = 분류 없음
    m.updateTransaction.mockResolvedValue(receiptTx(null));
    const dlg = await openEdit(0);
    changeMemo(dlg, '미분류 메모');
    saveEdit(dlg);
    await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(1));
    const body = m.updateTransaction.mock.calls[0][1];
    expect(body).toHaveProperty('expected_category_id', null);
    expect(body).not.toHaveProperty('category_id');
  });

  it('편집: 같은 거래라도 다른 수정이면, 다른 거래의 수정이면 새 키', async () => {
    m.updateTransaction.mockRejectedValue(new Error('network'));
    const dlg = await openEdit(0);
    changeMemo(dlg, '점심');
    saveEdit(dlg);
    await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(1));
    await within(dlg).findByText(/거래 편집 실패/);
    changeMemo(dlg, '저녁');
    saveEdit(dlg);
    await waitFor(() => expect(m.updateTransaction).toHaveBeenCalledTimes(2));
    expect(m.updateTransaction.mock.calls[1][1].request_key).toBe('key-2');
    expect(m.updateTransaction.mock.calls[1][1].memo).toBe('저녁');
  });

  it('편집 409(오래된 분류): 안내와 함께 목록을 다시 읽고 입력·창은 유지, 같은 키로 다른 내용 409도 따로 안내', async () => {
    m.updateTransaction.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ detail: '화면에서 확인한 분류가 현재 저장된 분류와 달라 변경하지 않았습니다. 목록을 새로 확인한 뒤 다시 시도하세요.' })));
    const dlg = await openEdit(0);
    changeMemo(dlg, '점심');
    const loadsBefore = m.getTransactions.mock.calls.length;
    saveEdit(dlg);
    expect(await within(dlg).findByText(/다른 화면에서 분류가 바뀌었습니다/)).toBeTruthy();
    await waitFor(() => expect(m.getTransactions.mock.calls.length).toBeGreaterThan(loadsBefore));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    m.updateTransaction.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ detail: '같은 요청 키로 다른 내용의 요청이 이미 처리되었습니다. 새 요청에는 새 키를 사용하세요. 아무것도 저장하지 않았습니다.' })));
    saveEdit(dlg);
    expect(await within(dlg).findByText(/같은 요청 키로 다른 내용/)).toBeTruthy();
    expect(within(dlg).getByText(/아무것도 저장하지 않았습니다/)).toBeTruthy();
  });

  it('삭제: 요청 키를 같이 보내고 204 뒤 저장된 영수증을 읽어 결과(반영 금액)를 알린다', async () => {
    m.deleteTransaction.mockResolvedValue(undefined);
    m.getBudgetCorrectionOperation.mockResolvedValue(receipt([evt({ operation: 'delete', usage_before: 20_000, usage_after: 0, delta_usage: -20_000, applied_amount: 20_000 })], { operation: 'delete' }));
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('다른가게');
    await confirmDelete();
    await waitFor(() => expect(m.deleteTransaction).toHaveBeenCalledTimes(1));
    expect(m.deleteTransaction).toHaveBeenCalledWith(1, 'key-1');
    const note = await screen.findByTestId('correction-notice');
    expect(m.getBudgetCorrectionOperation).toHaveBeenCalledWith('key-1');
    expect(note.textContent).toMatch(/거래가 삭제되었습니다/);
    expect(note.textContent).toMatch(/\+20,000원 반영/);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('삭제 성공 뒤 영수증 읽기가 실패해도 삭제 실패가 아니고 다시 삭제하지 않는다', async () => {
    m.deleteTransaction.mockResolvedValue(undefined);
    m.getBudgetCorrectionOperation.mockRejectedValue(new ApiError(500, 'down'));
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText('다른가게');
    await confirmDelete();
    expect(await screen.findByText(/삭제는 완료되었습니다.*정정 결과를 읽지 못했습니다/)).toBeTruthy();
    expect(screen.queryByText(/거래 삭제 실패/)).toBeNull();
    expect(m.deleteTransaction).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('삭제 영수증이 404(마감 기간 영향 없음 기록 없음)여도 삭제 실패로 바꾸지 않는다', async () => {
    m.deleteTransaction.mockResolvedValue(undefined);
    m.getBudgetCorrectionOperation.mockRejectedValue(new ApiError(404, JSON.stringify({ detail: '이 요청 키로 저장된 작업이 없습니다.' })));
    render(<TransactionsManager />);
    await screen.findByText('다른가게');
    await confirmDelete();
    await waitFor(() => expect(m.getBudgetCorrectionOperation).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/거래 삭제 실패/)).toBeNull();
  });

  it('삭제 실패 뒤 같은 거래 재시도는 같은 키, 다른 거래 삭제는 새 키', async () => {
    m.deleteTransaction.mockRejectedValueOnce(new Error('network')).mockResolvedValue(undefined);
    render(<TransactionsManager />);
    await screen.findByText('다른가게');
    // 지출 행 두 개의 삭제 버튼: 표 안의 버튼이 먼저, 확인 창의 버튼은 나중에 나타난다.
    const okButtons = () => Array.from(document.querySelectorAll('.ant-popconfirm-buttons .ant-btn-primary')) as HTMLElement[];
    async function confirmAt(idx: number, expectOkButtons: number) {
      await pickAction('삭제', idx);
      await waitFor(() => expect(okButtons().length).toBeGreaterThanOrEqual(expectOkButtons));
      okButtons()[okButtons().length - 1].click();
    }
    await confirmAt(0, 1);
    await screen.findByText(/거래 삭제 실패/);
    await confirmAt(0, 1);
    await waitFor(() => expect(m.deleteTransaction).toHaveBeenCalledTimes(2));
    expect(m.deleteTransaction.mock.calls[0]).toEqual([1, 'key-1']);
    expect(m.deleteTransaction.mock.calls[1]).toEqual([1, 'key-1']);
    await waitFor(() => expect(m.getBudgetCorrectionOperation).toHaveBeenCalledTimes(1));
    await confirmAt(1, 2);
    await waitFor(() => expect(m.deleteTransaction).toHaveBeenCalledTimes(3));
    expect(m.deleteTransaction.mock.calls[2]).toEqual([2, 'key-2']);
  });
});

// 레이아웃·작업 메뉴 계약(구조/동작 단언): jsdom은 실제 폭을 측정하지 못한다.
// 글자를 쪼개는 강제 줄바꿈·고정 폭은 쓰지 않고(사용자가 거절한 방식), 공간은 행당 '더보기' 메뉴 하나로 확보한다.
// 실제 브라우저 화면에서의 폭·스크롤은 여기서 확인하지 않는다.
describe('TransactionsManager table layout and row action menu', () => {
  const LONG = '아주긴가맹점이름'.repeat(12);
  const WIDE = [{
    id: 7, kind: 'expense', amount: 1234567890, occurred_on: '2026-12-12', category_id: null,
    merchant: LONG, memo: null, status: 'partial_refund', original_id: null, created_at: '',
    refunded_amount: 1000, net_amount: 1233567890, remaining_refundable: 1233567890, refund_count: 1,
    ledger_entries: [{ account_id: 1, signed_amount: -1234567890 }],
  }, {
    id: 8, kind: 'income', amount: 3000, occurred_on: '2026-12-13', category_id: null,
    merchant: '월급가게', memo: null, status: 'normal', original_id: null, created_at: '',
    refunded_amount: 0, remaining_refundable: 3000, refund_count: 0,
    ledger_entries: [{ account_id: 1, signed_amount: 3000 }],
  }, {
    id: 9, kind: 'expense', amount: 2000, occurred_on: '2026-12-14', category_id: null,
    merchant: '취소건', memo: null, status: 'normal', original_id: null, created_at: '', unconfirmed_cancel: true,
    ledger_entries: [{ account_id: 1, signed_amount: -2000 }],
  }, {
    id: 10, kind: 'expense', amount: 4000, occurred_on: '2026-12-15', category_id: null,
    merchant: '보통지출', memo: null, status: 'normal', original_id: null, created_at: '',
    refunded_amount: 0, remaining_refundable: 4000, refund_count: 0,
    ledger_entries: [{ account_id: 1, signed_amount: -4000 }],
  }];
  const ACCOUNT = '계좌이름'.repeat(15);

  async function renderWide(onChanged?: () => void) {
    m.getTransactions.mockResolvedValue(WIDE);
    m.getAccounts.mockResolvedValue([{ id: 1, name: ACCOUNT, active: true }]);
    render(<TransactionsManager onChanged={onChanged} />);
    await screen.findByText(LONG);
  }

  it('글자를 쪼개는 강제 줄바꿈·고정 폭 레이아웃을 쓰지 않는다', async () => {
    await renderWide();
    const table = document.querySelector('.ant-table table') as HTMLElement;
    expect(table.style.tableLayout).not.toBe('fixed');
    for (const el of Array.from(document.querySelectorAll('.ant-table td, .ant-table th, .ant-table .ant-tag')) as HTMLElement[]) {
      expect(el.style.overflowWrap).toBe('');
      expect(el.style.wordBreak).toBe('');
      expect(el.style.overflow).not.toBe('hidden');
      expect(el.style.textOverflow).toBe('');
    }
    // 가맹점·계좌명은 줄임표 없이 전체가 그대로 보인다.
    expect(screen.getByText(LONG).textContent).toBe(LONG);
    expect(screen.getAllByText(ACCOUNT)[0].textContent).toBe(ACCOUNT);
  });

  it('행마다 더보기 버튼 하나만 보이고 편집·환불 기록·전액 취소·삭제 버튼은 직접 나오지 않는다', async () => {
    await renderWide();
    expect(screen.getAllByRole('button', { name: '더보기' })).toHaveLength(WIDE.length);
    for (const name of ['편집', '환불 기록', /전액\s*취소/, '삭제']) {
      expect(screen.queryAllByRole('button', { name })).toHaveLength(0);
    }
  });

  it('더보기를 클릭하면 그 행에 가능한 항목만 열리고, 메뉴를 여는 것만으로는 API를 부르지 않는다', async () => {
    await renderWide();
    openMenu(3); // 보통 지출
    const names = (await screen.findAllByRole('menuitem')).map(i => i.textContent);
    expect(names).toEqual(['편집', '환불 기록', '삭제']);
    expect(m.deleteTransaction).not.toHaveBeenCalled();
    expect(m.reverseTransaction).not.toHaveBeenCalled();
    expect(m.updateTransaction).not.toHaveBeenCalled();
    expect(m.createTransaction).not.toHaveBeenCalled();
    expect(m.getTransactionRefunds).not.toHaveBeenCalled();
  });

  it('수입 행은 환불 기록 대신 전액 취소를, 환불 연결 행은 편집·삭제 비활성 + 환불 기록(남은 액 있음)을 보여준다', async () => {
    await renderWide();
    openMenu(1);
    const income = (await screen.findAllByRole('menuitem')).map(i => i.textContent);
    expect(income).toEqual(['편집', '전액 취소', '삭제']);
    cleanup();
    await renderWide();
    openMenu(0); // 부분환불: 환불 연결됨
    const linked = await screen.findAllByRole('menuitem');
    expect(linked.map(i => i.textContent)).toEqual(['편집', '환불 기록', '삭제']);
    expect(linked[0].getAttribute('aria-disabled')).toBe('true');
    expect(linked[1].getAttribute('aria-disabled')).toBeNull();
    expect(linked[2].getAttribute('aria-disabled')).toBe('true');
  });

  it('삭제를 고르면 메뉴가 닫혀도 확인 창이 남고, 확인 전·취소 시 API 0회, 확인하면 그 행 ID로 정확히 1회', async () => {
    m.deleteTransaction.mockResolvedValue(undefined);
    await renderWide();
    await pickAction('삭제', 3);
    await screen.findByText('거래를 삭제하시겠습니까? 잔액에 반영됩니다.');
    await waitFor(() => expect(openMenuPopups()).toHaveLength(0));
    expect(m.deleteTransaction).toHaveBeenCalledTimes(0);
    // 취소
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    await new Promise(r => setTimeout(r, 30));
    expect(m.deleteTransaction).toHaveBeenCalledTimes(0);
    // 다시 열어 확인
    await pickAction('삭제', 3);
    const ok = (await screen.findAllByRole('button', { name: '삭제' })).pop() as HTMLElement;
    fireEvent.click(ok);
    await waitFor(() => expect(m.deleteTransaction).toHaveBeenCalledTimes(1));
    expect(m.deleteTransaction.mock.calls[0][0]).toBe(10);
  });

  it('전액 취소도 확인 전·취소 시 API 0회, 확인하면 그 행 ID로 정확히 1회', async () => {
    m.reverseTransaction.mockResolvedValue({});
    await renderWide();
    await pickAction(/전액\s*취소/, 1);
    await screen.findByText(/전액 취소를 기록합니다/);
    expect(m.reverseTransaction).toHaveBeenCalledTimes(0);
    fireEvent.click(screen.getByRole('button', { name: '아니오' }));
    await new Promise(r => setTimeout(r, 30));
    expect(m.reverseTransaction).toHaveBeenCalledTimes(0);
    await pickAction(/전액\s*취소/, 1);
    const ok = (await screen.findAllByRole('button', { name: /전액\s*취소/ })).pop() as HTMLElement;
    fireEvent.click(ok);
    await waitFor(() => expect(m.reverseTransaction).toHaveBeenCalledTimes(1));
    expect(m.reverseTransaction.mock.calls[0][0]).toBe(8);
  });

  it('삭제 진행 중에는 더보기가 막혀 메뉴가 다시 열리지 않는다', async () => {
    let resolveDelete!: () => void;
    m.deleteTransaction.mockReturnValue(new Promise<void>(res => { resolveDelete = res; }));
    await renderWide();
    await confirmDelete(3);
    await waitFor(() => expect(m.deleteTransaction).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      for (const b of screen.getAllByRole('button', { name: '더보기' })) expect((b as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.click(screen.getAllByRole('button', { name: '더보기' })[0]);
    await new Promise(r => setTimeout(r, 30));
    expect(openMenuPopups()).toHaveLength(0);
    expect(m.deleteTransaction).toHaveBeenCalledTimes(1);
    resolveDelete();
    await waitFor(() => expect(m.getTransactions.mock.calls.length).toBeGreaterThan(1));
  });

  it('금액 보조줄·상태 문구·환불 이력은 그대로 읽힌다', async () => {
    m.getTransactionRefunds.mockResolvedValue([]);
    await renderWide();
    expect(screen.getByText(/전체 환불 반영 후 1,233,567,890원/)).toBeTruthy();
    expect(screen.getByText(/환불 1,000원 · 남음/)).toBeTruthy();
    expect(screen.getByText('미연결 취소 · 합계 미확정')).toBeTruthy();
    await pickAction('환불 기록', 0);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('연결된 환불 이력')).toBeTruthy();
    expect(m.getTransactionRefunds).toHaveBeenCalledWith(7);
  });
});
