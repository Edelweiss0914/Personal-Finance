import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getTransactions: vi.fn(),
  createTransaction: vi.fn(),
  updateTransaction: vi.fn(),
  deleteTransaction: vi.fn(),
  reverseTransaction: vi.fn(),
  getAccounts: vi.fn(),
  getCategories: vi.fn(),
}));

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
  m.getAccounts.mockResolvedValue([{ id: 1, name: '현금', active: true }]);
  m.getCategories.mockResolvedValue([]);
});
afterEach(cleanup);

async function confirmDelete() {
  fireEvent.click(screen.getAllByRole('button', { name: '삭제' })[0]);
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
    fireEvent.click(screen.getByRole('button', { name: '편집' }));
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
      fireEvent.click(screen.getAllByRole('button', { name: '편집' })[0]);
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
      fireEvent.click(screen.getAllByRole('button', { name: '편집', hidden: true })[1]);
      await new Promise(r => setTimeout(r, 30));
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
