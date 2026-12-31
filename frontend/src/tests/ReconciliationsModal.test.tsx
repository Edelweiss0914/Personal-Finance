import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ApiAccount } from '../api/types';
import { ApiError } from '../api/client';

vi.mock('../api', () => ({
  getAccounts: vi.fn(), getReconciliations: vi.fn(), previewReconciliation: vi.fn(), createReconciliation: vi.fn(),
}));
import * as api from '../api';
import { ReconciliationsModal } from '../components/manage/ReconciliationsModal';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const account: ApiAccount = {
  id: 7, name: '합성 대조 계좌', kind: 'checking', active: true, opening_balance: 10000,
  opening_date: '2026-12-01', balance: 9000, note: null, created_at: '2026-12-01T00:00:00Z',
  reconciliation_adjustment_total: 0, has_reconciliation_adjustments: false,
};
type Body = {
  kind: 'check' | 'adjust' | 'reverse'; observed_balance: number | null; reverses_id: number | null;
  expected_balance: number; reason: string; request_key: string;
};
const record = (body: Body, extra = {}) => ({
  id: 101, account_id: account.id, kind: body.kind, observed_balance: body.observed_balance,
  book_balance_before: body.expected_balance,
  delta: body.kind === 'check' ? 0 : body.kind === 'reverse' ? -500 : body.observed_balance! - body.expected_balance,
  reason: body.reason, request_key: body.request_key, reverses_id: body.reverses_id,
  created_at: '2026-12-31T00:00:00Z', ...extra,
});
const oldAdjustment = record({kind: 'adjust', observed_balance: 10500, reverses_id: null,
  expected_balance: 10000, reason: '합성 과거 조정', request_key: 'synthetic-old'}, {id: 51});
const onClose = vi.fn();
const onChanged = vi.fn();

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'matchMedia', { writable: true, value: (q: string) => ({
    matches: false, media: q, onchange: null, addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  }) });
});
beforeEach(() => {
  vi.resetAllMocks();
  m.getAccounts.mockResolvedValue([{ ...account }]);
  m.getReconciliations.mockResolvedValue([]);
  m.previewReconciliation.mockImplementation(async (_id: number, body: Pick<Body, 'kind' | 'observed_balance' | 'reverses_id'>) => {
    const delta = body.kind === 'check' ? 0 : body.kind === 'reverse' ? -500 : body.observed_balance! - 9000;
    return { ...body, current_balance: 9000, difference: body.observed_balance === null ? null : body.observed_balance - 9000,
      delta, balance_after: 9000 + delta };
  });
  m.createReconciliation.mockImplementation(async (_id: number, body: Body) => record(body));
  onChanged.mockResolvedValue(undefined);
});
afterEach(cleanup);

async function open(value = account) {
  m.getAccounts.mockResolvedValue([{ ...value }]);
  render(<ReconciliationsModal account={value} onClose={onClose} onChanged={onChanged} />);
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(m.getAccounts).toHaveBeenCalledTimes(1));
  return dialog;
}
const btn = (dialog: HTMLElement, name: string) => within(dialog).getByRole('button', { name: new RegExp(name + '$') });
const disabled = (element: HTMLElement) => (element as HTMLButtonElement).disabled;
function observed(dialog: HTMLElement, value: string) {
  fireEvent.change(within(dialog).getByLabelText(/실제 잔액/), { target: { value } });
}
function reason(dialog: HTMLElement, value: string) {
  fireEvent.change(within(dialog).getByLabelText(/^사유/), { target: { value } });
}
async function prepare(dialog: HTMLElement, kind: Body['kind'] = 'check', value = '9500', note = '') {
  if (kind !== 'reverse') {
    fireEvent.click(within(dialog).getByRole('radio', { name: kind === 'check' ? '확인' : '조정' }));
    observed(dialog, value);
  }
  reason(dialog, note);
  fireEvent.click(btn(dialog, '비교하기'));
  const confirm = await within(dialog).findByRole('checkbox', { name: '내용을 확인했습니다' });
  return confirm;
}
async function ready(value = account) {
  const dialog = await open(value);
  await within(dialog).findByText(/현재 잔액:/);
  return dialog;
}

describe('ReconciliationsModal explicit comparison and financial writes', () => {
  it('loads fresh state, previews a discrepancy without writing, and requires explicit confirmation for check', async () => {
    const dialog = await ready();
    expect(m.getAccounts).toHaveBeenCalledWith({ includeInactive: true });
    expect(m.getReconciliations).toHaveBeenCalledWith(7, { limit: 50 });
    const confirm = await prepare(dialog);
    expect(m.previewReconciliation).toHaveBeenCalledWith(7, {kind: 'check', observed_balance: 9500, reverses_id: null});
    expect(m.createReconciliation).not.toHaveBeenCalled();
    expect(within(dialog).getByText('변동액: 0원')).toBeTruthy();
    expect(disabled(btn(dialog, '저장'))).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(btn(dialog, '저장'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
    expect(m.createReconciliation.mock.calls[0][1]).toMatchObject({kind: 'check', observed_balance: 9500, expected_balance: 9000, reverses_id: null, reason: ''});
  });

  it('requires a reason for adjustment and submits the pre-adjustment balance exactly once', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog, 'adjust'));
    expect(disabled(btn(dialog, '저장'))).toBe(true);
    reason(dialog, '합성 조정 사유');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    fireEvent.click(btn(dialog, '비교하기'));
    fireEvent.click(await within(dialog).findByRole('checkbox', {name: '내용을 확인했습니다'}));
    let resolve!: (value: ReturnType<typeof record>) => void;
    m.createReconciliation.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const save = btn(dialog, '저장');
    fireEvent.click(save); fireEvent.click(save);
    await waitFor(() => expect(m.createReconciliation).toHaveBeenCalledTimes(1));
    const body = m.createReconciliation.mock.calls[0][1] as Body;
    expect(body).toMatchObject({kind: 'adjust', expected_balance: 9000, observed_balance: 9500, reason: '합성 조정 사유'});
    expect(body.request_key).toBeTruthy();
    expect(disabled(within(dialog).getByLabelText(/실제 잔액/))).toBe(true);
    await act(async () => resolve(record(body)));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
  });

  it('reverses only an adjustment delta at the current balance and never offers reversal for check records', async () => {
    m.getReconciliations.mockResolvedValue([oldAdjustment, record({kind: 'check', observed_balance: 9000, reverses_id: null, expected_balance: 9000, reason: '합성 확인', request_key: 'old-check'}, {id: 52})]);
    const dialog = await ready();
    expect(within(dialog).getAllByRole('button', {name: '조정 취소'})).toHaveLength(1);
    fireEvent.click(btn(dialog, '조정 취소'));
    expect(within(dialog).getByText(/이후 거래는 영향받지 않습니다/)).toBeTruthy();
    fireEvent.click(await prepare(dialog, 'reverse', '', '합성 취소 사유'));
    expect(within(dialog).getByText('변동액: -500원')).toBeTruthy();
    fireEvent.click(btn(dialog, '저장'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createReconciliation.mock.calls[0][1]).toMatchObject({kind: 'reverse', observed_balance: null, reverses_id: 51, expected_balance: 9000, reason: '합성 취소 사유'});
  });

  it.each([{...account, active: false}, {...account, kind: 'card' as const}])('keeps $kind/$active accounts read-only while preserving history', async value => {
    m.getReconciliations.mockResolvedValue([oldAdjustment]);
    const dialog = await ready(value);
    expect(within(dialog).getByText('합성 과거 조정')).toBeTruthy();
    expect(within(dialog).getByText(/조회 전용/)).toBeTruthy();
    expect(within(dialog).queryByRole('button', {name: '비교하기'})).toBeNull();
    expect(within(dialog).queryByRole('button', {name: '조정 취소'})).toBeNull();
    expect(m.previewReconciliation).not.toHaveBeenCalled();
    expect(m.createReconciliation).not.toHaveBeenCalled();
  });

  it('rejects blank, fractional and unsafe integer input but accepts negative integer balances', async () => {
    const dialog = await ready();
    for (const value of ['', '1.5', '9007199254740992']) {
      observed(dialog, ''); observed(dialog, value);
      expect(disabled(btn(dialog, '비교하기'))).toBe(true);
      fireEvent.click(btn(dialog, '비교하기'));
    }
    expect(m.previewReconciliation).not.toHaveBeenCalled();
    observed(dialog, '-500');
    fireEvent.click(btn(dialog, '비교하기'));
    await within(dialog).findByRole('checkbox');
    expect(m.previewReconciliation).toHaveBeenLastCalledWith(7, {kind: 'check', observed_balance: -500, reverses_id: null});
  });

  it('discards a late preview after the reason changes and allows a new comparison', async () => {
    const dialog = await ready();
    observed(dialog, '9500');
    let resolve!: (value: unknown) => void;
    m.previewReconciliation.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    fireEvent.click(btn(dialog, '비교하기'));
    reason(dialog, '바뀐 사유');
    await act(async () => resolve({kind: 'check', observed_balance: 9500, reverses_id: null, current_balance: 9000, difference: 500, delta: 0, balance_after: 9000}));
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(disabled(btn(dialog, '저장'))).toBe(true);
    fireEvent.click(btn(dialog, '비교하기'));
    await within(dialog).findByRole('checkbox');
    expect(m.previewReconciliation).toHaveBeenCalledTimes(2);
    expect(m.createReconciliation).not.toHaveBeenCalled();
  });

  it('invalidates a stale 409 preview instead of silently applying against the new balance', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog, 'adjust', '9500', '합성 조정'));
    m.createReconciliation.mockRejectedValueOnce(new ApiError(409, JSON.stringify({detail: '잔액이 변경됐습니다'})));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByText(/잔액이 변경됐습니다/);
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(disabled(btn(dialog, '저장'))).toBe(true);
    expect((within(dialog).getByLabelText(/실제 잔액/) as HTMLInputElement).value).toBe('9500');
    fireEvent.click(btn(dialog, '저장'));
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
  });
});

describe('ReconciliationsModal uncertain outcomes and read-only refresh', () => {
  it('keeps empty result lookup uncertain and retries only the identical frozen body and key', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog, 'adjust', '9500', '합성 조정'));
    m.createReconciliation.mockRejectedValueOnce(new TypeError('connection lost'));
    fireEvent.click(btn(dialog, '저장'));
    const verify = await within(dialog).findByRole('button', {name: '저장 결과 확인'});
    const body = m.createReconciliation.mock.calls[0][1];
    expect(disabled(within(dialog).getByLabelText(/실제 잔액/))).toBe(true);
    fireEvent.click(verify);
    await within(dialog).findByText(/불확실한 상태 유지/);
    expect(m.getReconciliations).toHaveBeenLastCalledWith(7, {request_key: body.request_key, limit: 1});
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.click(btn(dialog, '같은 요청 재시도'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createReconciliation).toHaveBeenCalledTimes(2);
    expect(m.createReconciliation.mock.calls[1][1]).toEqual(body);
  });

  it('resolves an uncertain write through matching request-key lookup without posting again', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog));
    m.createReconciliation.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByRole('button', {name: '저장 결과 확인'});
    const body = m.createReconciliation.mock.calls[0][1] as Body;
    m.getReconciliations.mockImplementation(async (_id, query) => query?.request_key ? [record(body)] : []);
    fireEvent.click(btn(dialog, '저장 결과 확인'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
  });

  it.each(['malformed', 'mismatched receipt'])('treats %s success responses as uncertain rather than committed', async variant => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog, 'adjust', '9500', '합성 조정'));
    m.createReconciliation.mockImplementationOnce(async (_id, body: Body) => variant === 'malformed' ? {} : record(body, {observed_balance: 9800, delta: 800}));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByRole('button', {name: '저장 결과 확인'});
    expect(onChanged).not.toHaveBeenCalled();
    expect(disabled(within(dialog).getByLabelText(/실제 잔액/))).toBe(true);
  });

  it('does not resolve a request-key lookup containing a different account or payload', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog));
    m.createReconciliation.mockRejectedValueOnce(new TypeError('lost response'));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByRole('button', {name: '저장 결과 확인'});
    const body = m.createReconciliation.mock.calls[0][1] as Body;
    m.getReconciliations.mockResolvedValueOnce([record(body, {account_id: 99})]);
    fireEvent.click(btn(dialog, '저장 결과 확인'));
    await within(dialog).findByText(/조회된 행이 예상과 다릅니다/);
    expect(onChanged).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('button', {name: '같은 요청 재시도'})).toBeTruthy();
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
  });

  it.each(['history', 'parent'])('retries reads only after a saved write whose %s refresh failed', async failure => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog, 'adjust', '9500', '합성 조정'));
    if (failure === 'history') m.getReconciliations.mockRejectedValueOnce(new Error('read failed'));
    else onChanged.mockRejectedValueOnce(new Error('parent failed'));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByText('저장은 완료됐습니다. 조회만 다시 시도하세요.');
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
    fireEvent.click(btn(dialog, '조회 재시도'));
    await waitFor(() => expect(within(dialog).queryByText('저장은 완료됐습니다. 조회만 다시 시도하세요.')).toBeNull());
    expect(onChanged).toHaveBeenCalledTimes(failure === 'parent' ? 2 : 1);
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole('button', {name: '저장'})).toBeTruthy();
  });

  it('loads older history using the oldest cursor and deduplicates repeated rows', async () => {
    const rows = Array.from({length: 50}, (_, i) => ({...oldAdjustment, id: 100 - i, reason: `이력 ${100 - i}`, request_key: `key-${100 - i}`}));
    m.getReconciliations.mockResolvedValueOnce(rows).mockResolvedValueOnce([rows[49], {...oldAdjustment, id: 50, reason: '더 오래된 합성 이력'}]);
    const dialog = await ready();
    fireEvent.click(btn(dialog, '더 보기'));
    await within(dialog).findByText('더 오래된 합성 이력');
    expect(m.getReconciliations).toHaveBeenLastCalledWith(7, {limit: 50, before_id: 51});
    expect(within(dialog).getAllByText('이력 51')).toHaveLength(1);
    expect(within(dialog).queryByRole('button', {name: '더 보기'})).toBeNull();
    expect(m.createReconciliation).not.toHaveBeenCalled();
  });
});
describe('ReconciliationsModal confirmation and concurrent result checks', () => {
  it('requires a new explicit confirmation after comparing the same inputs again', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog));
    expect(disabled(btn(dialog, '저장'))).toBe(false);
    fireEvent.click(btn(dialog, '비교하기'));
    await waitFor(() => expect(m.previewReconciliation).toHaveBeenCalledTimes(2));
    const confirm = await within(dialog).findByRole('checkbox', {name: '내용을 확인했습니다'});
    expect((confirm as HTMLInputElement).checked).toBe(false);
    expect(disabled(btn(dialog, '저장'))).toBe(true);
    expect(m.createReconciliation).not.toHaveBeenCalled();
  });

  it('uses freshly loaded account status rather than stale active props to allow writes', async () => {
    m.getAccounts.mockResolvedValue([{...account, active: false}]);
    render(<ReconciliationsModal account={account} onClose={onClose} onChanged={onChanged} />);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/조회 전용/);
    expect(within(dialog).queryByRole('button', {name: '비교하기'})).toBeNull();
    expect(m.createReconciliation).not.toHaveBeenCalled();
  });

  it('does not post an uncertain retry while a result lookup is still pending', async () => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog));
    m.createReconciliation.mockRejectedValueOnce(new TypeError('lost response'));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByRole('button', {name: '저장 결과 확인'});
    let resolve!: (value: unknown[]) => void;
    m.getReconciliations.mockReturnValueOnce(new Promise(r => {resolve = r;}));
    fireEvent.click(btn(dialog, '저장 결과 확인'));
    fireEvent.click(btn(dialog, '저장 결과 확인'));
    fireEvent.click(btn(dialog, '같은 요청 재시도'));
    expect(m.getReconciliations).toHaveBeenCalledTimes(2);
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
    await act(async () => resolve([]));
    await within(dialog).findByText(/불확실한 상태 유지/);
    expect(m.createReconciliation).toHaveBeenCalledTimes(1);
  });
});
describe('ReconciliationsModal delayed original write safety', () => {
  it.each([401, 409])('keeps the original request pending after uncertain retry returns %s', async status => {
    const dialog = await ready();
    fireEvent.click(await prepare(dialog, 'adjust', '9500', '합성 조정'));
    m.createReconciliation.mockRejectedValueOnce(new TypeError('original response lost'))
      .mockRejectedValueOnce(new ApiError(status, JSON.stringify({detail: '재시도 응답'})));
    fireEvent.click(btn(dialog, '저장'));
    await within(dialog).findByRole('button', {name: '같은 요청 재시도'});
    const original = m.createReconciliation.mock.calls[0][1];
    fireEvent.click(btn(dialog, '같은 요청 재시도'));
    await waitFor(() => expect(m.createReconciliation).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(disabled(within(dialog).getByLabelText(/실제 잔액/))).toBe(true));
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.createReconciliation.mock.calls[1][1]).toEqual(original);
    await waitFor(() => expect(disabled(btn(dialog, '같은 요청 재시도'))).toBe(false));
    fireEvent.click(btn(dialog, '같은 요청 재시도'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createReconciliation).toHaveBeenCalledTimes(3);
    expect(m.createReconciliation.mock.calls[2][1]).toEqual(original);
  });
});