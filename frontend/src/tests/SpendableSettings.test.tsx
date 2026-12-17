import { StrictMode } from 'react';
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
}));

import * as api from '../api';
import { ApiError } from '../api/client';
import { AccountsManager } from '../components/manage/AccountsManager';
import { CategoriesManager } from '../components/manage/CategoriesManager';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 가상 합성 예시.
const acc = (id: number, name: string, kind: string, include: boolean) => ({
  id, name, kind, opening_balance: 0, opening_date: '2026-01-01', active: true, note: null, created_at: '', balance: 100_000,
  include_in_spendable: include,
});
const cat = (id: number, name: string, essential: boolean) => ({ id, name, kind: 'expense', active: true, is_essential: essential, sort_order: id });

const INCLUDE = '자유 사용 가능액에 포함';
const ESSENTIAL = '필수예산(기타 확보 예산에 포함)';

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
  m.getAccounts.mockResolvedValue([acc(1, '급여계좌', 'checking', true), acc(2, '삼성카드', 'card', false)]);
  m.getCategories.mockResolvedValue([cat(1, '월세', true), cat(2, '취미', false)]);
});
afterEach(cleanup);

const dialog = async () => screen.findByRole('dialog');
const rowOf = async (name: string) => (await screen.findByText(name, { selector: 'td, td *' })).closest('tr') as HTMLElement;

async function pickKind(dlg: HTMLElement, label: string) {
  fireEvent.mouseDown(within(dlg).getAllByRole('combobox')[0]);
  fireEvent.click(await screen.findByText(label, { selector: '.ant-select-item-option-content' }));
}

describe('D031 StrictMode', () => {
  it('StrictMode에서 effect가 다시 돌아도 계좌·카테고리 설정 표시가 정상이다', async () => {
    render(<StrictMode><AccountsManager /><CategoriesManager /></StrictMode>);
    expect(within(await rowOf('급여계좌')).getByText('포함')).toBeTruthy();
    expect(within(await rowOf('월세')).getByText('필수예산')).toBeTruthy();
  });
});

describe('D031 계좌: "자유 사용 가능액에 포함" 체크박스', () => {
  it('목록에 저장된 포함 여부를 보여준다', async () => {
    render(<AccountsManager />);
    expect(within(await rowOf('급여계좌')).getByText('포함')).toBeTruthy();
    expect(within(await rowOf('삼성카드')).queryByText('포함')).toBeNull();
  });

  it('새 계좌는 기본 해제, 저장 요청에 include_in_spendable: false가 실린다', async () => {
    m.createAccount.mockResolvedValue(acc(3, '용돈계좌', 'checking', false));
    const onChanged = vi.fn();
    render(<AccountsManager onChanged={onChanged} />);
    fireEvent.click(await screen.findByText('계좌 추가'));
    const dlg = await dialog();
    expect((within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement).checked).toBe(false);
    fireEvent.change(within(dlg).getByPlaceholderText('국민은행 입출금'), { target: { value: '용돈계좌' } });
    await pickKind(dlg, '입출금');
    fireEvent.change(within(dlg).getByPlaceholderText('2026-01-01'), { target: { value: '2026-03-01' } });
    fireEvent.click(within(dlg).getByText('추가'));
    await waitFor(() => expect(m.createAccount).toHaveBeenCalledTimes(1));
    expect(m.createAccount.mock.calls[0][0]).toMatchObject({ name: '용돈계좌', kind: 'checking', include_in_spendable: false });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('체크하고 저장하면 include_in_spendable: true가 서버로 간다', async () => {
    m.createAccount.mockResolvedValue(acc(3, '용돈계좌', 'checking', true));
    render(<AccountsManager />);
    fireEvent.click(await screen.findByText('계좌 추가'));
    const dlg = await dialog();
    fireEvent.change(within(dlg).getByPlaceholderText('국민은행 입출금'), { target: { value: '용돈계좌' } });
    await pickKind(dlg, '입출금');
    fireEvent.change(within(dlg).getByPlaceholderText('2026-01-01'), { target: { value: '2026-03-01' } });
    fireEvent.click(within(dlg).getByRole('checkbox', { name: INCLUDE }));
    fireEvent.click(within(dlg).getByText('추가'));
    await waitFor(() => expect(m.createAccount).toHaveBeenCalledTimes(1));
    expect(m.createAccount.mock.calls[0][0]).toMatchObject({ include_in_spendable: true });
  });

  it('카드 종류를 고르면 체크박스가 비활성이 되고 이유를 안내하며, 이미 체크했어도 false로 보낸다', async () => {
    m.createAccount.mockResolvedValue(acc(3, '새카드', 'card', false));
    render(<AccountsManager />);
    fireEvent.click(await screen.findByText('계좌 추가'));
    const dlg = await dialog();
    fireEvent.change(within(dlg).getByPlaceholderText('국민은행 입출금'), { target: { value: '새카드' } });
    await pickKind(dlg, '입출금');
    fireEvent.click(within(dlg).getByRole('checkbox', { name: INCLUDE }));       // 먼저 체크
    await pickKind(dlg, '카드');                                                  // 그다음 카드로 변경
    await waitFor(() => expect((within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement).disabled).toBe(true));
    const box = within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(within(dlg).getByText(/카드 계좌는 .*포함할 수 없/)).toBeTruthy();
    fireEvent.change(within(dlg).getByPlaceholderText('2026-01-01'), { target: { value: '2026-03-01' } });
    fireEvent.click(within(dlg).getByText('추가'));
    await waitFor(() => expect(m.createAccount).toHaveBeenCalledTimes(1));
    expect(m.createAccount.mock.calls[0][0]).toMatchObject({ kind: 'card', include_in_spendable: false });
  });

  it('편집 창은 저장된 값(체크됨)을 보여주고, 해제하면 PATCH에 include_in_spendable: false를 보낸다', async () => {
    m.updateAccount.mockResolvedValue(acc(1, '급여계좌', 'checking', false));
    render(<AccountsManager />);
    fireEvent.click(within(await rowOf('급여계좌')).getByText('편집'));
    const dlg = await dialog();
    const box = within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(within(dlg).getByText('저장'));
    await waitFor(() => expect(m.updateAccount).toHaveBeenCalledTimes(1));
    expect(m.updateAccount.mock.calls[0][0]).toBe(1);
    expect(m.updateAccount.mock.calls[0][1]).toMatchObject({ name: '급여계좌', include_in_spendable: false });
  });

  it('카드 계좌 편집은 체크박스가 비활성이며 PATCH 본문에 포함 여부를 싣지 않는다(서버 값 유지)', async () => {
    m.updateAccount.mockResolvedValue(acc(2, '삼성카드', 'card', false));
    render(<AccountsManager />);
    fireEvent.click(within(await rowOf('삼성카드')).getByText('편집'));
    const dlg = await dialog();
    expect((within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement).disabled).toBe(true);
    expect(within(dlg).getByText(/카드 계좌는 .*포함할 수 없/)).toBeTruthy();
    fireEvent.click(within(dlg).getByText('저장'));
    await waitFor(() => expect(m.updateAccount).toHaveBeenCalledTimes(1));
    expect(Object.keys(m.updateAccount.mock.calls[0][1])).not.toContain('include_in_spendable');
  });

  it('저장이 서버에서 거절되면(422) 이유를 알리고 창과 입력값을 그대로 둔다', async () => {
    m.updateAccount.mockRejectedValue(new ApiError(422, JSON.stringify({ detail: '카드 계좌는 자유 사용 가능액에 포함할 수 없습니다' })));
    const onChanged = vi.fn();
    render(<AccountsManager onChanged={onChanged} />);
    fireEvent.click(within(await rowOf('급여계좌')).getByText('편집'));
    const dlg = await dialog();
    fireEvent.change(within(dlg).getByPlaceholderText('국민은행 입출금'), { target: { value: '급여계좌(수정)' } });
    fireEvent.click(within(dlg).getByRole('checkbox', { name: INCLUDE }));
    fireEvent.click(within(dlg).getByText('저장'));
    expect(await within(dlg).findByText(/카드 계좌는 자유 사용 가능액에 포함할 수 없습니다/)).toBeTruthy();
    expect((within(dlg).getByPlaceholderText('국민은행 입출금') as HTMLInputElement).value).toBe('급여계좌(수정)');
    expect((within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('dialog')).not.toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('서버 오류(500) 때도 저장하지 못했음을 알리고 입력을 유지한다', async () => {
    m.createAccount.mockRejectedValue(new ApiError(500, 'boom'));
    render(<AccountsManager />);
    fireEvent.click(await screen.findByText('계좌 추가'));
    const dlg = await dialog();
    fireEvent.change(within(dlg).getByPlaceholderText('국민은행 입출금'), { target: { value: '용돈계좌' } });
    await pickKind(dlg, '입출금');
    fireEvent.change(within(dlg).getByPlaceholderText('2026-01-01'), { target: { value: '2026-03-01' } });
    fireEvent.click(within(dlg).getByRole('checkbox', { name: INCLUDE }));
    fireEvent.click(within(dlg).getByText('추가'));
    expect(await within(dlg).findByText(/저장하지 못했습니다/)).toBeTruthy();
    expect((within(dlg).getByPlaceholderText('국민은행 입출금') as HTMLInputElement).value).toBe('용돈계좌');
    expect((within(dlg).getByRole('checkbox', { name: INCLUDE }) as HTMLInputElement).checked).toBe(true);
  });
});

describe('D031 카테고리: "필수예산(기타 확보 예산에 포함)" 체크박스', () => {
  it('목록에 저장된 필수 여부를 보여준다', async () => {
    render(<CategoriesManager />);
    expect(within(await rowOf('월세')).getByText('필수예산')).toBeTruthy();
    expect(within(await rowOf('취미')).queryByText('필수예산')).toBeNull();
  });

  it('새 카테고리는 기본 해제, 저장 요청에 is_essential: false가 실린다', async () => {
    m.createCategory.mockResolvedValue(cat(3, '교통', false));
    const onChanged = vi.fn();
    render(<CategoriesManager onChanged={onChanged} />);
    fireEvent.click(await screen.findByText('카테고리 추가'));
    const dlg = await dialog();
    expect((within(dlg).getByRole('checkbox', { name: ESSENTIAL }) as HTMLInputElement).checked).toBe(false);
    fireEvent.change(within(dlg).getByPlaceholderText('식비'), { target: { value: '교통' } });
    fireEvent.change(within(dlg).getByRole('combobox'), { target: { value: 'expense' } });
    fireEvent.click(within(dlg).getByText('추가'));
    await waitFor(() => expect(m.createCategory).toHaveBeenCalledTimes(1));
    expect(m.createCategory.mock.calls[0][0]).toMatchObject({ name: '교통', kind: 'expense', is_essential: false });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('체크하고 저장하면 is_essential: true가 서버로 간다', async () => {
    m.createCategory.mockResolvedValue(cat(3, '교통', true));
    render(<CategoriesManager />);
    fireEvent.click(await screen.findByText('카테고리 추가'));
    const dlg = await dialog();
    fireEvent.change(within(dlg).getByPlaceholderText('식비'), { target: { value: '교통' } });
    fireEvent.change(within(dlg).getByRole('combobox'), { target: { value: 'expense' } });
    fireEvent.click(within(dlg).getByRole('checkbox', { name: ESSENTIAL }));
    fireEvent.click(within(dlg).getByText('추가'));
    await waitFor(() => expect(m.createCategory).toHaveBeenCalledTimes(1));
    expect(m.createCategory.mock.calls[0][0]).toMatchObject({ is_essential: true });
  });

  it('편집 창은 저장된 값(체크됨)을 보여주고, 해제하면 PATCH에 is_essential: false를 보낸다', async () => {
    m.updateCategory.mockResolvedValue(cat(1, '월세', false));
    render(<CategoriesManager />);
    fireEvent.click(within(await rowOf('월세')).getByText('편집'));
    const dlg = await dialog();
    const box = within(dlg).getByRole('checkbox', { name: ESSENTIAL }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    fireEvent.click(within(dlg).getByText('저장'));
    await waitFor(() => expect(m.updateCategory).toHaveBeenCalledTimes(1));
    expect(m.updateCategory.mock.calls[0][0]).toBe(1);
    expect(m.updateCategory.mock.calls[0][1]).toMatchObject({ name: '월세', kind: 'expense', is_essential: false });
  });

  it('저장이 실패하면 이유를 알리고 창과 입력값(이름·체크 상태)을 그대로 둔다', async () => {
    m.updateCategory.mockRejectedValue(new ApiError(422, JSON.stringify({ detail: '이미 있는 이름입니다' })));
    render(<CategoriesManager />);
    fireEvent.click(within(await rowOf('취미')).getByText('편집'));
    const dlg = await dialog();
    fireEvent.change(within(dlg).getByPlaceholderText('식비'), { target: { value: '월세' } });
    fireEvent.click(within(dlg).getByRole('checkbox', { name: ESSENTIAL }));
    fireEvent.click(within(dlg).getByText('저장'));
    expect(await within(dlg).findByText(/이미 있는 이름입니다/)).toBeTruthy();
    expect((within(dlg).getByPlaceholderText('식비') as HTMLInputElement).value).toBe('월세');
    expect((within(dlg).getByRole('checkbox', { name: ESSENTIAL }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeNull();
  });
});
