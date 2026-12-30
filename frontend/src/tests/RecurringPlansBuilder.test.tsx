import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ApiSubscription } from '../api/types';

vi.mock('../api', () => ({ getSubscriptions: vi.fn(), getPaymentPlans: vi.fn(), createPaymentPlan: vi.fn() }));
vi.mock('../logic/businessDate', () => ({ koreaDateKey: () => '2027-01-01' }));
import * as api from '../api';
import RecurringPlansBuilder from '../components/manage/RecurringPlansBuilder';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const subscription: ApiSubscription = {
  id: 7, name: '합성 정기구독', expected_amount: 15000, recurrence: 'monthly', next_due: '2027-01-31',
  payment_day: 31, account_id: null, linked_transaction_id: null, active: true, note: null, created_at: '',
};
const plan = (due_date: string) => ({
  id: 42, name: subscription.name, expected_amount: 15000, due_date, subscription_id: 7,
  transaction_id: 99, state: 'linked', refund_check_needed: false, transaction_date: due_date,
  transaction_amount: 15000, transaction_merchant: '합성 판매자', transaction_refunded_amount: null, created_at: '',
});
const onRefresh = vi.fn();

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'matchMedia', { writable: true, value: (q: string) => ({
    matches: false, media: q, onchange: null, addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  }) });
});
beforeEach(() => {
  vi.resetAllMocks();
  m.getSubscriptions.mockResolvedValue([{ ...subscription }]);
  m.getPaymentPlans.mockResolvedValue({ as_of: '2027-01-01', items: [] });
  m.createPaymentPlan.mockImplementation(async (body: { due_date: string }) => plan(body.due_date));
  onRefresh.mockResolvedValue(undefined);
});
afterEach(cleanup);

async function preview() {
  render(<RecurringPlansBuilder subs={[subscription]} onRefresh={onRefresh} />);
  expect(m.getSubscriptions).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.mouseDown(within(dialog).getByRole('combobox'));
  fireEvent.click(await screen.findByText(/합성 정기구독/, { selector: '.ant-select-item-option-content' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '미리보기' }));
  await within(dialog).findByText('2027-03-31');
  return dialog;
}
function checkbox(dialog: HTMLElement, date: string) {
  return within(within(dialog).getByText(date).closest('tr')!).getByRole('checkbox') as HTMLInputElement;
}
const createButton = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: '선택한 예정 생성' });

describe('RecurringPlansBuilder explicit preview and batch creation', () => {
  it('preview only reads, starts unselected, and disables even linked existing dates without backfill', async () => {
    m.getPaymentPlans.mockResolvedValue({ as_of: '2027-01-01', items: [plan('2027-02-28')] });
    const dialog = await preview();
    expect(m.getSubscriptions).toHaveBeenCalledTimes(1);
    expect(m.getPaymentPlans).toHaveBeenCalledTimes(1);
    expect(checkbox(dialog, '2027-01-31').checked).toBe(false);
    expect(checkbox(dialog, '2027-02-28').disabled).toBe(true);
    expect(checkbox(dialog, '2027-03-31').checked).toBe(false);
    expect(within(dialog).queryByText('2027-04-30')).toBeNull();
    expect((createButton(dialog) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(createButton(dialog));
    expect(m.createPaymentPlan).not.toHaveBeenCalled();
  });

  it('creates only explicitly selected dates and prevents duplicate submissions while a POST is pending', async () => {
    let finish!: (value: ReturnType<typeof plan>) => void;
    m.createPaymentPlan.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-03-31'));
    const submit = createButton(dialog);
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(m.createPaymentPlan).toHaveBeenCalledTimes(1));
    expect(m.createPaymentPlan).toHaveBeenCalledWith({
      subscription_id: 7, name: subscription.name, expected_amount: 15000, due_date: '2027-03-31',
    });
    await act(async () => finish(plan('2027-03-31')));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: '선택한 예정 생성' })).toBeNull());
  });

  it('aborts before any POST if the subscription configuration changed after preview', async () => {
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-01-31'));
    m.getSubscriptions.mockResolvedValue([{ ...subscription, expected_amount: 16000 }]);
    fireEvent.click(createButton(dialog));
    await waitFor(() => expect(m.getSubscriptions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByText('2027-03-31')).toBeNull());
    expect(m.createPaymentPlan).not.toHaveBeenCalled();
  });

  it('skips a date created by another client between preview and confirmation', async () => {
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-01-31'));
    fireEvent.click(checkbox(dialog, '2027-02-28'));
    m.getPaymentPlans.mockResolvedValue({ as_of: '2027-01-01', items: [plan('2027-01-31')] });
    fireEvent.click(createButton(dialog));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(m.createPaymentPlan).toHaveBeenCalledExactlyOnceWith({
      subscription_id: 7, name: subscription.name, expected_amount: 15000, due_date: '2027-02-28',
    });
  });

  it('stops on an uncertain network failure and requires a fresh preview before any further POST', async () => {
    const dialog = await preview();
    for (const date of ['2027-01-31', '2027-02-28', '2027-03-31']) fireEvent.click(checkbox(dialog, date));
    m.createPaymentPlan.mockResolvedValueOnce(plan('2027-01-31')).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(createButton(dialog));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(2);
    expect(m.createPaymentPlan.mock.calls.map(([body]) => body.due_date)).toEqual(['2027-01-31', '2027-02-28']);
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: '선택한 예정 생성' })).toBeNull());
    expect(within(dialog).getByText(/불확실한 날짜: 2027-02-28/)).toBeTruthy();
    expect(within(dialog).getByText(/생성: 1.*건너뜀: 0.*미시도: 1/)).toBeTruthy();
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(2);
    m.getPaymentPlans.mockResolvedValue({ as_of: '2027-01-01', items: [plan('2027-01-31'), plan('2027-02-28')] });
    const regenerate = within(dialog).getByRole('button', { name: /미리보기/ }) as HTMLButtonElement;
    await waitFor(() => expect(regenerate.disabled).toBe(false));
    fireEvent.click(regenerate);
    await within(dialog).findByText('2027-03-31');
    expect(checkbox(dialog, '2027-02-28').disabled).toBe(true);
    expect(checkbox(dialog, '2027-03-31').checked).toBe(false);
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(2);
  });

  it('rejects selected dates that became past relative to the fresh server reference date', async () => {
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-01-31'));
    m.getPaymentPlans.mockResolvedValue({ as_of: '2027-02-01', items: [] });
    fireEvent.click(createButton(dialog));
    await waitFor(() => expect(m.getPaymentPlans).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByText('2027-03-31')).toBeNull());
    expect(m.createPaymentPlan).not.toHaveBeenCalled();
  });

  it('stops later POSTs when unmounted during the first in-flight write', async () => {
    let finish!: (value: ReturnType<typeof plan>) => void;
    m.createPaymentPlan.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-01-31'));
    fireEvent.click(checkbox(dialog, '2027-02-28'));
    fireEvent.click(createButton(dialog));
    await waitFor(() => expect(m.createPaymentPlan).toHaveBeenCalledTimes(1));
    cleanup();
    await act(async () => finish(plan('2027-01-31')));
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(1);
  });

  it('retries only parent reads after a refresh failure and retains the batch result', async () => {
    onRefresh.mockRejectedValueOnce(new Error('reload failed')).mockResolvedValue(undefined);
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-01-31'));
    fireEvent.click(createButton(dialog));
    const retry = await within(dialog).findByRole('button', { name: '목록 다시 불러오기' });
    expect(within(dialog).getByText(/생성: 1.*건너뜀: 0.*미시도: 0/)).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: '목록 다시 불러오기' })).toBeNull());
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByText(/생성: 1.*건너뜀: 0.*미시도: 0/)).toBeTruthy();
  });

  it('requires a fresh preview after a preflight read fails and never turns read retry into a write', async () => {
    const dialog = await preview();
    fireEvent.click(checkbox(dialog, '2027-01-31'));
    m.getPaymentPlans.mockRejectedValueOnce(new Error('preflight read failed'));
    fireEvent.click(createButton(dialog));
    await within(dialog).findByText(/사전 확인 중 오류/);
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: /선택한 예정 생성/ })).toBeNull());
    expect(m.createPaymentPlan).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(within(dialog).queryByText(/생성: 0/)).toBeNull();
    const regenerate = within(dialog).getByRole('button', { name: /미리보기/ }) as HTMLButtonElement;
    await waitFor(() => expect(regenerate.disabled).toBe(false));
    fireEvent.click(regenerate);
    await within(dialog).findByText('2027-03-31');
    expect(checkbox(dialog, '2027-01-31').checked).toBe(false);
    expect(m.createPaymentPlan).not.toHaveBeenCalled();
  });
});
