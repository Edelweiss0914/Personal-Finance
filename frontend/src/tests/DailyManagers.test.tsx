import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within, act } from '@testing-library/react';
vi.mock('../api', () => ({ getAccounts: vi.fn(), createAccount: vi.fn(), updateAccount: vi.fn(), getPurposeFunds: vi.fn(), createPurposeFund: vi.fn(), updatePurposeFund: vi.fn(), deletePurposeFund: vi.fn() }));
import * as api from '../api';
import { AccountsManager } from '../components/manage/AccountsManager';
import { PurposeFundsManager } from '../components/manage/PurposeFundsManager';
const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const account = { id: 1, name: '합성계좌', kind: 'checking', opening_date: '2026-01-01', opening_balance: 0, balance: 100000, active: true, note: null, include_in_spendable: true, created_at: '' };
const fund = { id: 2, account_id: 1, purpose: '합성비상금', amount: 10000, is_protected: true, created_at: '' };
beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'matchMedia', { writable: true, value: (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) });
});
beforeEach(() => { vi.resetAllMocks(); m.getAccounts.mockResolvedValue([account]); m.getPurposeFunds.mockResolvedValue([fund]); });
afterEach(cleanup);
const cases = [
  { name: '계좌', Component: AccountsManager, item: account.name, field: '국민은행 입출금', read: 'getAccounts', write: 'updateAccount', destructive: '비활성화', remove: 'updateAccount', payload: { name: '수정한 이름' } },
  { name: '목적자금', Component: PurposeFundsManager, item: fund.purpose, field: '비상금', read: 'getPurposeFunds', write: 'updatePurposeFund', destructive: '삭제', remove: 'deletePurposeFund', payload: { purpose: '수정한 이름' } },
];
const row = async (name: string) => (await screen.findByText(name, { selector: 'td, td *' })).closest('tr') as HTMLElement;
async function edit(c: typeof cases[number]) {
  fireEvent.click(within(await row(c.item)).getByRole('button', { name: '편집' }));
  const dlg = await screen.findByRole('dialog');
  fireEvent.change(within(dlg).getByPlaceholderText(c.field), { target: { value: '수정한 이름' } });
  return dlg;
}
for (const c of cases) describe(`${c.name} 안전한 변경`, () => {
  it('최초 조회 실패를 표시하고 읽기만 재시도한다', async () => {
    m[c.read].mockRejectedValueOnce(new Error('read failed'));
    render(<c.Component />);
    fireEvent.click(await screen.findByRole('button', { name: /다시 불러오기|재시도/ }));
    await row(c.item);
    expect(m[c.read]).toHaveBeenCalledTimes(2);
    expect(m[c.write]).not.toHaveBeenCalled();
  });
  it('쓰기 실패 후 창과 수정 입력을 보존한다', async () => {
    m[c.write].mockRejectedValue(new Error('write failed'));
    render(<c.Component />);
    const dlg = await edit(c);
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await within(dlg).findByRole('alert');
    expect((within(dlg).getByPlaceholderText(c.field) as HTMLInputElement).value).toBe('수정한 이름');
    expect(m[c.write]).toHaveBeenCalledTimes(1);
    expect(m[c.read]).toHaveBeenCalledTimes(1);
  });
  it('쓰기 성공 후 조회 실패의 재시도가 쓰기를 반복하지 않는다', async () => {
    const onChanged = vi.fn();
    m[c.write].mockResolvedValue({});
    render(<c.Component onChanged={onChanged} />);
    const dlg = await edit(c);
    m[c.read].mockRejectedValueOnce(new Error('reload failed'));
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    fireEvent.click(await screen.findByRole('button', { name: /다시 불러오기|재시도/ }));
    await waitFor(() => expect(m[c.read]).toHaveBeenCalledTimes(3));
    expect(m[c.write]).toHaveBeenCalledTimes(1);
    expect(m[c.write].mock.calls[0][1]).toMatchObject(c.payload);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
  it('응답 대기 중 연속 저장 클릭은 한 번만 쓴다', async () => {
    let finish!: (value: object) => void;
    m[c.write].mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<c.Component />);
    const dlg = await edit(c);
    const save = within(dlg).getByRole('button', { name: '저장' });
    fireEvent.click(save); fireEvent.click(save);
    await waitFor(() => expect(m[c.write]).toHaveBeenCalledTimes(1));
    fireEvent.click(save);
    expect(m[c.write]).toHaveBeenCalledTimes(1);
    await act(async () => { finish({}); });
  });
  it('삭제 또는 비활성화는 확인 전에는 쓰지 않고 취소할 수 있다', async () => {
    m[c.remove].mockResolvedValue({});
    render(<c.Component />);
    const trigger = within(await row(c.item)).getByRole('button', { name: c.destructive });
    fireEvent.click(trigger);
    const cancel = await screen.findByRole('button', { name: '취소' });
    expect(m[c.remove]).not.toHaveBeenCalled();
    fireEvent.click(cancel);
    expect(m[c.remove]).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const buttons = await screen.findAllByRole('button', { name: c.destructive });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(m[c.remove]).toHaveBeenCalledTimes(1));
    expect(m[c.remove].mock.calls[0][0]).toBe(c.name === '계좌' ? 1 : 2);
    if (c.name === '계좌') expect(m[c.remove].mock.calls[0][1]).toEqual({ active: false });
  });
});
