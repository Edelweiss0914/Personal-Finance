import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within, act } from '@testing-library/react';
import { Modal } from 'antd';
vi.mock('../api', () => ({ getObligations: vi.fn(), getAccounts: vi.fn(), createObligation: vi.fn(), updateObligation: vi.fn(), deleteObligation: vi.fn(), createTransaction: vi.fn(), updateTransaction: vi.fn() }));
import * as api from '../api';
import { ObligationsManager } from '../components/manage/ObligationsManager';
const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const account = { id: 1, name: '합성계좌', kind: 'checking', active: true, balance: 100000, opening_balance: 0, opening_date: '2026-01-01', include_in_spendable: true, note: null, created_at: '' };
const manual = { id: 10, account_id: 1, description: '합성 수동의무', remaining_amount: 12300, due_date: '2027-01-15', category_id: null, transaction_id: null, settled: false, created_at: '' };
const automatic = { ...manual, id: 11, description: '합성 자동의무', transaction_id: 42 };
const completed = { ...manual, id: 12, description: '합성 완료의무', settled: true };
beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'matchMedia', { writable: true, value: (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) });
});
beforeEach(() => {
  vi.resetAllMocks();
  m.getAccounts.mockResolvedValue([account]);
  m.getObligations.mockImplementation(async (settled: boolean) => settled ? [completed] : [manual, automatic]);
});
afterEach(() => { vi.restoreAllMocks(); cleanup(); });
const row = async (name: string) => (await screen.findByText(name, { selector: 'td, td *' })).closest('tr') as HTMLElement;
async function edit() {
  fireEvent.click(within(await row(manual.description)).getByRole('button', { name: '수정' }));
  return screen.findByRole('dialog');
}
describe('수동 의무 관리', () => {
  it('조회 실패를 재시도하고 미완료/완료를 조회하며 자동 의무에는 변경 버튼이 없다', async () => {
    m.getObligations.mockRejectedValueOnce(new Error('read failed'));
    render(<ObligationsManager />);
    fireEvent.click(await screen.findByRole('button', { name: '재시도' }));
    await row(manual.description);
    expect(within(await row(automatic.description)).queryAllByRole('button')).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox', { name: '완료된 항목 보기' }));
    expect(within(await row(completed.description)).getByRole('button', { name: '재개' })).toBeTruthy();
    expect(screen.queryByText(manual.description)).toBeNull();
    expect(m.getObligations).toHaveBeenLastCalledWith(true);
    expect(m.updateObligation).not.toHaveBeenCalled();
    expect(m.deleteObligation).not.toHaveBeenCalled();
  });
  it('수동 생성에 선택한 계좌·설명·금액·날짜만 보내고 거래를 만들지 않는다', async () => {
    m.createObligation.mockResolvedValue(manual);
    render(<ObligationsManager />);
    await row(manual.description);
    fireEvent.click(screen.getByRole('button', { name: '추가' }));
    const dlg = await screen.findByRole('dialog');
    fireEvent.mouseDown(within(dlg).getByRole('combobox'));
    fireEvent.click(await screen.findByText(account.name, { selector: '.ant-select-item-option-content' }));
    fireEvent.change(within(dlg).getByRole('textbox', { name: '설명' }), { target: { value: '새 수동의무' } });
    fireEvent.change(within(dlg).getByRole('spinbutton', { name: '잔여금액' }), { target: { value: '15000' } });
    fireEvent.change(within(dlg).getByPlaceholderText('YYYY-MM-DD (선택)'), { target: { value: '2027-02-15' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.createObligation).toHaveBeenCalledExactlyOnceWith({ account_id: 1, description: '새 수동의무', remaining_amount: 15000, due_date: '2027-02-15' }));
    expect(m.createTransaction).not.toHaveBeenCalled();
  });
  it('수정에서 날짜를 지우면 null을 명시해 보낸다', async () => {
    m.updateObligation.mockResolvedValue(manual);
    render(<ObligationsManager />);
    const dlg = await edit();
    fireEvent.change(within(dlg).getByPlaceholderText('YYYY-MM-DD (선택)'), { target: { value: '' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updateObligation).toHaveBeenCalledExactlyOnceWith(10, { description: manual.description, remaining_amount: 12300, due_date: null }));
  });
  it('완료는 확인 후 상태만 바꾸고 거래 쓰기를 호출하지 않는다', async () => {
    m.updateObligation.mockResolvedValue({ ...manual, settled: true });
    // Static AntD confirmations render outside RTL's managed root; capture its callback.
    const confirm = vi.spyOn(Modal, 'confirm').mockReturnValue({ destroy: vi.fn(), update: vi.fn() });
    render(<ObligationsManager />);
    fireEvent.click(within(await row(manual.description)).getByRole('button', { name: '완료' }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(m.updateObligation).not.toHaveBeenCalled();
    await act(async () => { await confirm.mock.calls[0][0].onOk?.(); });
    await waitFor(() => expect(m.updateObligation).toHaveBeenCalledExactlyOnceWith(10, { settled: true }));
    expect(m.createTransaction).not.toHaveBeenCalled();
    expect(m.updateTransaction).not.toHaveBeenCalled();

  });
  it('쓰기 실패 시 수정한 설명·금액·날짜를 유지한다', async () => {
    m.updateObligation.mockRejectedValue(new Error('write failed'));
    render(<ObligationsManager />);
    const dlg = await edit();
    fireEvent.change(within(dlg).getByRole('textbox', { name: '설명' }), { target: { value: '수정한 의무' } });
    fireEvent.change(within(dlg).getByRole('spinbutton', { name: '잔여금액' }), { target: { value: '999' } });
    fireEvent.change(within(dlg).getByPlaceholderText('YYYY-MM-DD (선택)'), { target: { value: '' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await within(dlg).findByRole('alert');
    expect((within(dlg).getByRole('textbox', { name: '설명' }) as HTMLInputElement).value).toBe('수정한 의무');
    expect((within(dlg).getByRole('spinbutton', { name: '잔여금액' }) as HTMLInputElement).value).toBe('999');
    expect((within(dlg).getByPlaceholderText('YYYY-MM-DD (선택)') as HTMLInputElement).value).toBe('');
    expect(m.getObligations).toHaveBeenCalledTimes(1);
  });
  it('저장 후 조회 실패에서는 목록 재시도만 수행하고 쓰기를 반복하지 않는다', async () => {
    const onChanged = vi.fn();
    m.updateObligation.mockResolvedValue(manual);
    render(<ObligationsManager onChanged={onChanged} />);
    const dlg = await edit();
    m.getObligations.mockRejectedValueOnce(new Error('reload failed'));
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    fireEvent.click(await screen.findByRole('button', { name: '다시 불러오기' }));
    await waitFor(() => expect(m.getObligations).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.updateObligation).toHaveBeenCalledTimes(1);
    expect(m.createObligation).not.toHaveBeenCalled();
    expect(m.deleteObligation).not.toHaveBeenCalled();
  });
});
