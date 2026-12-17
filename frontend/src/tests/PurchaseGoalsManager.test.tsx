import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getPurchaseGoals: vi.fn(),
  createPurchaseGoal: vi.fn(),
  updatePurchaseGoal: vi.fn(),
  getBudgetPeriods: vi.fn(),
  getCategories: vi.fn(),
  getAllTransactions: vi.fn(),
}));

import * as api from '../api';
import type { ApiTransaction } from '../api/types';
import { PurchaseGoalsManager } from '../components/manage/PurchaseGoalsManager';
import { computePurchaseAllowance, type AllowanceInput } from '../logic/purchaseAllowance';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 합성 예시다. 가상 기준일 2027-01-13, 급여기간 2027-01-10~2027-02-09.
// 새 용돈 120,000 + 확정 이월 30,000 - 일상 소비 50,000(카드 승인 포함) = 예산 잔여 100,000.
const TODAY = '2027-01-13';
const CATS = [
  { id: 1, name: '용돈', kind: 'expense', active: true },
  { id: 2, name: '식비', kind: 'expense', active: true },
  { id: 9, name: '월급', kind: 'income', active: true },
];

function mv(id: number, kind: string, amount: number, transaction_id: number | null = null) {
  return { id, kind, amount, note: null, transaction_id };
}
function alloc(over: Record<string, unknown> = {}, usage: [number, number][] = [[101, 30_000], [102, 20_000]]) {
  const used = usage.reduce((s, [, a]) => s + a, 0);
  const allocated = 120_000;
  const carryIn = 30_000;
  const total = allocated + carryIn;
  return {
    id: 40, category_id: 1, allocated, carry_in: carryIn, protection_policy: 'carryover',
    total_budget: total, recognized_expense: used, remaining: Math.max(total - used, 0), overrun: Math.max(used - total, 0),
    movements: [
      mv(1, 'allocation', allocated), mv(2, 'carry_in', carryIn),
      ...usage.map(([tx, a], i) => mv(10 + i, 'usage', a, tx)),
    ],
    ...over,
  };
}
const SOURCE = {
  id: 10, start_date: '2026-12-10', end_date: '2027-01-09', status: 'closed', stored_status: 'closed', created_at: '',
  rollover_source_id: null, rollover_next_period_id: 11, rollover_eligible: false, rollover_reason: null,
  allocations: [{
    id: 30, category_id: 1, allocated: 200_000, carry_in: 0, protection_policy: 'carryover',
    total_budget: 200_000, recognized_expense: 170_000, remaining: 30_000, overrun: 0,
    movements: [mv(3, 'allocation', 200_000), mv(4, 'carry_out', 30_000)],
  }],
};
function period(over: Record<string, unknown> = {}, a = alloc()) {
  return {
    id: 11, start_date: '2027-01-10', end_date: '2027-02-09', status: 'open', stored_status: 'open', created_at: '',
    rollover_source_id: 10, rollover_next_period_id: null, rollover_eligible: false, rollover_reason: null,
    allocations: [a], ...over,
  };
}
function tx(id: number, amount: number, over: Partial<ApiTransaction> = {}): ApiTransaction {
  return {
    id, kind: 'expense', amount, occurred_on: '2027-01-11', category_id: 1, merchant: null, memo: null,
    status: 'normal', original_id: null, created_at: '', ledger_entries: [], ...over,
  };
}
const BASE_TXS = [
  tx(101, 30_000), // 카드 승인
  tx(102, 20_000),
  tx(103, 30_000, { kind: 'card_payment', category_id: null }), // 카드 납부: 사용액 아님
];
const REFUND = tx(104, 10_000, { original_id: 101, occurred_on: '2027-01-12' });
const REFUND_ALLOC = alloc({}, [[101, 30_000], [102, 20_000], [104, -10_000]]);

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
  return o;
}
function input(over: Partial<AllowanceInput> = {}): AllowanceInput {
  return deepFreeze({
    today: TODAY, periods: [SOURCE, period()], categories: CATS, transactions: BASE_TXS,
    categoryId: 1, usageOnlyConfirmed: true, actualRemaining: 90_000, price: 130_000, ...over,
  } as AllowanceInput);
}
function holdCodes(i: AllowanceInput) {
  const r = computePurchaseAllowance(i);
  return r.status === 'hold' ? r.reasons.map((x: { code: string }) => x.code) : [];
}

describe('computePurchaseAllowance (고정 날짜 합성 자료)', () => {
  it('예산 10만 / 실제 9만 / 가격 13만 → 기준 9만, 4만 부족', () => {
    const r = computePurchaseAllowance(input());
    expect(r).toMatchObject({ status: 'ok', budgetRemaining: 100_000, actualRemaining: 90_000, basis: 90_000, shortfall: 40_000, leftover: 0, carryIn: 30_000 });
  });
  it('실제 용돈이 예산 잔여보다 커도 작은 값(예산 잔여)을 쓰고 둘을 더하지 않는다', () => {
    const r = computePurchaseAllowance(input({ actualRemaining: 500_000 }));
    expect(r).toMatchObject({ status: 'ok', basis: 100_000, shortfall: 30_000 });
  });
  it('환불 1만 원 연결: 예산 11만 / 실제 11만 → 13만 목표 2만 부족, 10만 목표 1만 남음', () => {
    const periods = [SOURCE, period({}, REFUND_ALLOC)];
    const txs = [...BASE_TXS, REFUND];
    expect(computePurchaseAllowance(input({ periods, transactions: txs, actualRemaining: 110_000 })))
      .toMatchObject({ status: 'ok', budgetRemaining: 110_000, basis: 110_000, shortfall: 20_000 });
    expect(computePurchaseAllowance(input({ periods, transactions: txs, actualRemaining: 110_000, price: 100_000 })))
      .toMatchObject({ status: 'ok', shortfall: 0, leftover: 10_000 });
  });
  it('연결 없는 환불은 가산하지 않고 보류한다', () => {
    expect(holdCodes(input({ transactions: [...BASE_TXS, REFUND] }))).toContain('unlinked_refund');
  });
  it('누락된 지출(예산 사용 연결 없음)은 보정하지 않고 보류한다', () => {
    expect(holdCodes(input({ transactions: [...BASE_TXS, tx(105, 7_000)] }))).toContain('unlinked_expense');
  });
  it('기간 밖 거래는 누락으로 세지 않는다', () => {
    expect(computePurchaseAllowance(input({ transactions: [...BASE_TXS, tx(106, 7_000, { occurred_on: '2027-01-05' })] })).status).toBe('ok');
  });
  it('기간 마지막 날 2027-02-09는 계산, 02-10에 새 기간 배정이 없으면 이전 잔액을 쓰지 않고 보류', () => {
    expect(computePurchaseAllowance(input({ today: '2027-02-09' })).status).toBe('ok');
    expect(holdCodes(input({ today: '2027-02-10' }))).toContain('period_none');
  });
  it('02-10에 새 기간이 있어도 그 기간에 해당 분류 배정이 없으면 보류', () => {
    const next = period({ id: 12, start_date: '2027-02-10', end_date: '2027-03-09', rollover_source_id: 11 }, alloc({ category_id: 2 }, []));
    expect(holdCodes(input({ today: '2027-02-10', periods: [SOURCE, period(), next] }))).toContain('allocation_missing');
  });
  it('기간이 겹치면 보류', () => {
    const overlap = period({ id: 12, start_date: '2027-02-01', end_date: '2027-03-01', rollover_source_id: null });
    expect(holdCodes(input({ today: '2027-02-05', periods: [SOURCE, period(), overlap] }))).toContain('period_overlap');
  });
  it('마감된 기간이거나 상태/날짜가 맞지 않으면 보류', () => {
    expect(holdCodes(input({ periods: [SOURCE, period({ status: 'closed' })] }))).toContain('period_not_open');
    expect(holdCodes(input({ periods: [SOURCE, period({ status: 'pending' })] }))).toContain('period_not_open');
  });
  it('같은 분류 배정이 중복이면 보류', () => {
    const p = period({ allocations: [alloc(), alloc({ id: 41 })] });
    expect(holdCodes(input({ periods: [SOURCE, p] }))).toContain('allocation_duplicate');
  });
  it('수입 분류·없는 분류·비활성 분류는 보류', () => {
    expect(holdCodes(input({ categoryId: 9 }))).toContain('category_invalid');
    expect(holdCodes(input({ categoryId: 77 }))).toContain('category_invalid');
    expect(holdCodes(input({ categories: [{ ...CATS[0], active: false }, CATS[1], CATS[2]] }))).toContain('category_invalid');
  });
  it('보호 배정이거나 용돈 전용 확인이 없으면 보류', () => {
    expect(holdCodes(input({ periods: [SOURCE, period({}, alloc({ protection_policy: 'protected' }))] }))).toContain('protected');
    expect(holdCodes(input({ usageOnlyConfirmed: false }))).toContain('not_confirmed_usage_only');
  });
  it('이월 근거(확정 연결·원기간 carry_out)가 없는 이월은 보류', () => {
    expect(holdCodes(input({ periods: [SOURCE, period({ rollover_source_id: null })] }))).toContain('carry_unverified');
    expect(holdCodes(input({ periods: [{ ...SOURCE, rollover_next_period_id: null }, period()] }))).toContain('carry_unverified');
    const wrong = { ...SOURCE, allocations: [{ ...SOURCE.allocations[0], movements: [mv(3, 'allocation', 200_000)] }] };
    expect(holdCodes(input({ periods: [wrong, period()] }))).toContain('carry_unverified');
    const diff = { ...SOURCE, allocations: [{ ...SOURCE.allocations[0], movements: [mv(4, 'carry_out', 20_000)] }] };
    expect(holdCodes(input({ periods: [diff, period()] }))).toContain('carry_unverified');
  });
  it('이월이 0이면 원기간 근거 없이도 계산한다', () => {
    const a = alloc({ carry_in: 0, total_budget: 120_000, remaining: 70_000 });
    const r = computePurchaseAllowance(input({ periods: [period({ rollover_source_id: null }, a)] }));
    expect(r).toMatchObject({ status: 'ok', budgetRemaining: 70_000, carryIn: 0 });
  });
  it('같은 거래가 사용액에 두 번 연결되면 보류', () => {
    const dup = alloc({}, [[101, 30_000], [101, 30_000]]);
    expect(holdCodes(input({ periods: [SOURCE, period({}, dup)] }))).toContain('usage_duplicate');
  });
  it('사용 기록의 거래가 목록에 없거나 금액이 다르면 보류', () => {
    expect(holdCodes(input({ transactions: [BASE_TXS[1], BASE_TXS[2]] }))).toContain('usage_missing_tx');
    expect(holdCodes(input({ transactions: [tx(101, 31_000), BASE_TXS[1], BASE_TXS[2]] }))).toContain('usage_mismatch');
  });
  it('순사용액과 사용 기록 합이 다르면 보류', () => {
    expect(holdCodes(input({ periods: [SOURCE, period({}, alloc({ recognized_expense: 40_000 }))] }))).toContain('usage_total_mismatch');
  });
  it('연결이 불명확한 취소 거래가 있으면 보류', () => {
    expect(holdCodes(input({ transactions: [tx(101, 30_000, { unconfirmed_cancel: true }), BASE_TXS[1]] }))).toContain('cancel_unconfirmed');
  });
  it('예산 초과면 기준액은 0이고 초과액을 따로 알린다', () => {
    const over = alloc({}, [[101, 30_000], [102, 130_000]]);
    const r = computePurchaseAllowance(input({
      periods: [SOURCE, period({}, over)], transactions: [BASE_TXS[0], tx(102, 130_000)], actualRemaining: 50_000,
    }));
    expect(r).toMatchObject({ status: 'ok', budgetRemaining: 0, overrun: 10_000, basis: 0, shortfall: 130_000 });
  });
  it('확인한 0원은 계산하고 미입력은 보류한다', () => {
    expect(computePurchaseAllowance(input({ actualRemaining: 0 }))).toMatchObject({ status: 'ok', basis: 0, shortfall: 130_000 });
    expect(holdCodes(input({ actualRemaining: null }))).toContain('actual_missing');
    expect(holdCodes(input({ actualRemaining: -1 }))).toContain('actual_invalid');
    expect(holdCodes(input({ actualRemaining: 1.5 }))).toContain('actual_invalid');
    expect(holdCodes(input({ actualRemaining: Number.NaN }))).toContain('actual_invalid');
  });
  it('가격이 잘못되면 보류', () => {
    expect(holdCodes(input({ price: 0 }))).toContain('price_invalid');
  });
});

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

const GOALS = [
  { id: 1, name: '가상 키보드', price: 130_000, priority: 0, target_date: '2027-02-05', note: null, status: 'planned', purchased_transaction_id: null, created_at: '' },
  { id: 2, name: '가상 마우스', price: 100_000, priority: 1, target_date: null, note: null, status: 'wishlist', purchased_transaction_id: null, created_at: '' },
  { id: 3, name: '가상 모니터', price: 300_000, priority: 2, target_date: null, note: null, status: 'purchased', purchased_transaction_id: null, created_at: '' },
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 13, 12, 0, 0));
  Object.values(m).forEach(f => f.mockReset());
  m.getPurchaseGoals.mockResolvedValue(GOALS);
  m.getCategories.mockResolvedValue(CATS);
  m.getBudgetPeriods.mockResolvedValue([SOURCE, period()]);
  m.getAllTransactions.mockResolvedValue(BASE_TXS);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function openCompare(goalName: string) {
  render(<PurchaseGoalsManager />);
  const row = (await screen.findByText(goalName)).closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: '용돈으로 비교' }));
  const dlg = await screen.findByRole('dialog');
  await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
  return dlg;
}
function choose(dlg: HTMLElement, { cat = '용돈', ack = true, actual }: { cat?: string; ack?: boolean; actual?: string }) {
  fireEvent.click(within(dlg).getByRole('radio', { name: cat }));
  if (ack) fireEvent.click(within(dlg).getByRole('checkbox'));
  if (actual !== undefined) fireEvent.change(within(dlg).getByLabelText(/실제 남은 용돈/), { target: { value: actual } });
}
const compareBtn = (dlg: HTMLElement) => within(dlg).getByRole('button', { name: '비교하기' });

describe('PurchaseGoalsManager 용돈 비교 화면', () => {
  it('위시리스트·계획중 목표에만 비교 버튼이 있고 구매완료에는 없다', async () => {
    render(<PurchaseGoalsManager />);
    await screen.findByText('가상 모니터');
    expect(screen.getAllByRole('button', { name: '용돈으로 비교' })).toHaveLength(2);
  });

  it('예산 10만 / 실제 9만 / 가격 13만 → 기준 9만 원, 4만 원 부족, 희망일은 참고만', async () => {
    const dlg = await openCompare('가상 키보드');
    expect(within(dlg).getByText(/2027-02-05/)).toBeTruthy();
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/비교 기준 90,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/40,000원 부족/)).toBeTruthy();
    expect(within(dlg).getByText(/예산 잔여 100,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/새 배정 120,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/받은 이월 30,000원/)).toBeTruthy();
    expect(within(dlg).queryByText(/구매 승인|구매 가능/)).toBeNull();
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('환불 연결 후 실제 11만 원을 다시 확인하면 13만 목표는 2만 부족, 10만 목표는 1만 원 남음', async () => {
    m.getBudgetPeriods.mockResolvedValue([SOURCE, period({}, REFUND_ALLOC)]);
    m.getAllTransactions.mockResolvedValue([...BASE_TXS, REFUND]);
    let dlg = await openCompare('가상 키보드');
    choose(dlg, { actual: '110000' });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/20,000원 부족/)).toBeTruthy();
    cleanup();
    dlg = await openCompare('가상 마우스');
    choose(dlg, { actual: '110000' });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/구매 가정 후 10,000원 남음/)).toBeTruthy();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('미입력은 계산 보류, 확인한 0원은 계산한다', async () => {
    const dlg = await openCompare('가상 키보드');
    choose(dlg, {});
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/계산 보류/)).toBeTruthy();
    expect(within(dlg).getByText(/실제로 남은 용돈을 입력/)).toBeTruthy();
    fireEvent.change(within(dlg).getByLabelText(/실제 남은 용돈/), { target: { value: '0' } });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/비교 기준 0원/)).toBeTruthy();
    expect(within(dlg).getByText(/130,000원 부족/)).toBeTruthy();
  });

  it('입력이나 분류를 바꾸면 이전 결과는 지워진다', async () => {
    const dlg = await openCompare('가상 키보드');
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    await within(dlg).findByText(/40,000원 부족/);
    fireEvent.change(within(dlg).getByLabelText(/실제 남은 용돈/), { target: { value: '95000' } });
    expect(within(dlg).queryByText(/40,000원 부족/)).toBeNull();
    fireEvent.click(compareBtn(dlg));
    await within(dlg).findByText(/35,000원 부족/);
    fireEvent.click(within(dlg).getByRole('radio', { name: '식비' }));
    expect(within(dlg).queryByText(/35,000원 부족/)).toBeNull();
  });

  it('누락된 지출이 있으면 이유와 함께 계산 보류', async () => {
    m.getAllTransactions.mockResolvedValue([...BASE_TXS, tx(105, 7_000)]);
    const dlg = await openCompare('가상 키보드');
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/계산 보류/)).toBeTruthy();
    expect(within(dlg).getByText(/예산 사용에 연결되지 않은 지출/)).toBeTruthy();
    expect(within(dlg).queryByText(/부족/)).toBeNull();
  });

  it('조회 실패 시 결과 없이 실패를 알리고, 다시 확인하면 새 자료로 계산한다', async () => {
    m.getAllTransactions.mockRejectedValueOnce(new Error('boom'));
    render(<PurchaseGoalsManager />);
    const row = (await screen.findByText('가상 키보드')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '용돈으로 비교' }));
    const dlg = await screen.findByRole('dialog');
    expect(await within(dlg).findByText(/조회하지 못해/)).toBeTruthy();
    expect(within(dlg).queryByRole('button', { name: '비교하기' })).toBeNull();
    fireEvent.click(within(dlg).getByRole('button', { name: '다시 확인' }));
    await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/40,000원 부족/)).toBeTruthy();
    expect(m.getAllTransactions).toHaveBeenCalledTimes(2);
  });

  it('결과를 본 뒤 다시 확인하면 자료를 다시 읽고 이전 결과를 지운다', async () => {
    const dlg = await openCompare('가상 키보드');
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    await within(dlg).findByText(/40,000원 부족/);
    m.getAllTransactions.mockResolvedValue([...BASE_TXS, tx(105, 7_000)]);
    fireEvent.click(within(dlg).getByRole('button', { name: '다시 확인' }));
    await waitFor(() => expect(m.getAllTransactions).toHaveBeenCalledTimes(2));
    expect(within(dlg).queryByText(/40,000원 부족/)).toBeNull();
  });

  it('비교 중에는 조회만 하고 쓰기 요청은 없다', async () => {
    const dlg = await openCompare('가상 마우스');
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    await within(dlg).findByText(/10,000원 부족/);
    expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1);
    expect(m.getCategories).toHaveBeenCalledTimes(1);
    expect(m.getAllTransactions).toHaveBeenCalledTimes(1);
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('우선순위 문구는 실제 정렬(숫자가 작을수록 먼저)과 맞는다', async () => {
    render(<PurchaseGoalsManager />);
    fireEvent.click(await screen.findByRole('button', { name: /목표 추가/ }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText(/숫자가 작을수록 먼저/)).toBeTruthy();
    expect(within(dlg).queryByText(/높을수록 우선/)).toBeNull();
  });

  it('기존 목표 등록은 목표 생성 요청만 보낸다', async () => {
    m.createPurchaseGoal.mockResolvedValue({ ...GOALS[0], id: 9 });
    const onChanged = vi.fn();
    render(<PurchaseGoalsManager onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: /목표 추가/ }));
    const dlg = await screen.findByRole('dialog');
    fireEvent.change(within(dlg).getByLabelText('항목명'), { target: { value: '가상 의자' } });
    fireEvent.change(within(dlg).getByLabelText(/예상 가격/), { target: { value: '55000' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '추가' }));
    await waitFor(() => expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1));
    expect(m.createPurchaseGoal.mock.calls[0][0]).toMatchObject({ name: '가상 의자', price: 55000, priority: 0 });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
    expect(m.getBudgetPeriods).not.toHaveBeenCalled();
  });

  it('StrictMode에서도 목표를 한 번 정상 조회해 보여 주고 오류 안내는 없다', async () => {
    render(<StrictMode><PurchaseGoalsManager /></StrictMode>);
    expect(await screen.findByText('가상 키보드')).toBeTruthy();
    expect(screen.queryByText(/불러오지 못/)).toBeNull();
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('기존 목표 편집(상태 변경)은 목표 수정 요청만 보낸다', async () => {
    m.updatePurchaseGoal.mockResolvedValue({ ...GOALS[1], status: 'planned' });
    render(<PurchaseGoalsManager />);
    const row = (await screen.findByText('가상 마우스')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '편집' }));
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updatePurchaseGoal).toHaveBeenCalledTimes(1));
    expect(m.updatePurchaseGoal.mock.calls[0][0]).toBe(2);
    expect(m.updatePurchaseGoal.mock.calls[0][1]).toMatchObject({ name: '가상 마우스', price: 100_000, status: 'wishlist' });
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.getAllTransactions).not.toHaveBeenCalled();
  });
});

// 목표 조회·저장 실패 안내. 오류 문구에는 서버 원문(SECRET)이 보이면 안 된다.
describe('PurchaseGoalsManager 조회·저장 실패 안내', () => {
  const SECRET = 'SECRET-raw-server-error-detail';
  const NO_RAW = () => expect(document.body.textContent).not.toContain(SECRET);
  // jsdom에서는 antd 닫힘 애니메이션이 끝나지 않아 DOM에 남으므로 '닫히는 중' 클래스로 닫힘을 판단한다.
  const modalClosed = () => {
    const d = screen.queryByRole('dialog');
    expect(d === null || d.className.includes('ant-zoom-leave')).toBe(true);
  };

  async function fillCreate(name = '가상 의자', price = '55000') {
    fireEvent.click(await screen.findByRole('button', { name: /목표 추가/ }));
    const dlg = await screen.findByRole('dialog');
    fireEvent.change(within(dlg).getByLabelText('항목명'), { target: { value: name } });
    fireEvent.change(within(dlg).getByLabelText(/예상 가격/), { target: { value: price } });
    return dlg;
  }

  it('처음 조회가 실패하면 빈 목록처럼 보이지 않고, 다시 불러오기는 조회만 다시 한다', async () => {
    m.getPurchaseGoals.mockRejectedValueOnce(new Error(SECRET));
    render(<PurchaseGoalsManager />);
    expect(await screen.findByText(/구매 목표를 불러오지 못했습니다/)).toBeTruthy();
    expect(screen.queryByText(/No data|데이터 없음|등록된 목표가 없/)).toBeNull();
    NO_RAW();
    fireEvent.click(screen.getByRole('button', { name: '다시 불러오기' }));
    expect(await screen.findByText('가상 키보드')).toBeTruthy();
    expect(screen.queryByText(/불러오지 못/)).toBeNull();
    expect(m.getPurchaseGoals).toHaveBeenCalledTimes(2);
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('정상적으로 조회된 빈 목록은 실패가 아니라 빈 목록으로 보인다', async () => {
    m.getPurchaseGoals.mockResolvedValue([]);
    render(<PurchaseGoalsManager />);
    await waitFor(() => expect(m.getPurchaseGoals).toHaveBeenCalledTimes(1));
    await screen.findByRole('button', { name: /목표 추가/ });
    expect((await screen.findAllByText(/No data|데이터 없음/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/불러오지 못/)).toBeNull();
  });

  it('등록 저장이 실패하면 입력을 유지하고 안전한 안내만 보이며 목록·부모 알림은 건드리지 않는다', async () => {
    m.createPurchaseGoal.mockRejectedValueOnce(new Error(SECRET));
    const onChanged = vi.fn();
    render(<PurchaseGoalsManager onChanged={onChanged} />);
    const dlg = await fillCreate();
    fireEvent.click(within(dlg).getByRole('button', { name: '추가' }));
    expect(await within(dlg).findByText(/저장하지 못했습니다/)).toBeTruthy();
    NO_RAW();
    expect((within(dlg).getByLabelText('항목명') as HTMLInputElement).value).toBe('가상 의자');
    expect((within(dlg).getByLabelText(/예상 가격/) as HTMLInputElement).value).toBe('55000');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getPurchaseGoals).toHaveBeenCalledTimes(1);
    expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1);
    // 사용자가 직접 다시 누르면 같은 입력으로 다시 저장을 시도한다.
    m.createPurchaseGoal.mockResolvedValueOnce({ ...GOALS[0], id: 9 });
    fireEvent.click(within(dlg).getByRole('button', { name: '추가' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createPurchaseGoal).toHaveBeenCalledTimes(2);
  });

  it('편집 저장이 실패하면 입력을 유지하고 안내하며 원문은 숨긴다', async () => {
    m.updatePurchaseGoal.mockRejectedValueOnce(new Error(SECRET));
    const onChanged = vi.fn();
    render(<PurchaseGoalsManager onChanged={onChanged} />);
    const row = (await screen.findByText('가상 마우스')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '편집' }));
    const dlg = await screen.findByRole('dialog');
    fireEvent.change(within(dlg).getByLabelText('항목명'), { target: { value: '수정한 이름' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    expect(await within(dlg).findByText(/저장하지 못했습니다/)).toBeTruthy();
    NO_RAW();
    expect((within(dlg).getByLabelText('항목명') as HTMLInputElement).value).toBe('수정한 이름');
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).toHaveBeenCalledTimes(1);
    expect(m.getPurchaseGoals).toHaveBeenCalledTimes(1);
  });

  it('저장은 성공했는데 목록 갱신이 실패하면 저장 완료를 알리고, 다시 불러오기는 조회만 한다', async () => {
    m.createPurchaseGoal.mockResolvedValue({ ...GOALS[0], id: 9 });
    const onChanged = vi.fn();
    render(<PurchaseGoalsManager onChanged={onChanged} />);
    const dlg0 = await fillCreate();
    m.getPurchaseGoals.mockRejectedValueOnce(new Error(SECRET));
    fireEvent.click(within(dlg0).getByRole('button', { name: '추가' }));
    expect(await screen.findByText(/저장은 완료됐지만 목록을 새로 불러오지 못했습니다/)).toBeTruthy();
    NO_RAW();
    expect(screen.queryByText(/저장하지 못했습니다/)).toBeNull();
    await waitFor(modalClosed);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '다시 불러오기' }));
    await waitFor(() => expect(screen.queryByText(/저장은 완료됐지만/)).toBeNull());
    expect(m.getPurchaseGoals).toHaveBeenCalledTimes(3);
    expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1);
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['동기 예외', () => { throw new Error(SECRET); }],
    ['비동기 거부', () => Promise.reject(new Error(SECRET))],
  ])('부모 알림이 %s로 실패해도 저장 실패로 보이지 않고 쓰기는 한 번만 보낸다', async (_n, impl) => {
    m.createPurchaseGoal.mockResolvedValue({ ...GOALS[0], id: 9 });
    const onChanged = vi.fn(impl as () => void);
    render(<PurchaseGoalsManager onChanged={onChanged} />);
    const dlg = await fillCreate();
    fireEvent.click(within(dlg).getByRole('button', { name: '추가' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(modalClosed);
    expect(screen.queryByText(/저장하지 못했습니다/)).toBeNull();
    expect(await screen.findByText(/저장은 완료/)).toBeTruthy();
    NO_RAW();
    expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1);
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('저장이 진행되는 동안에는 취소·닫기로 모달을 닫을 수 없다', async () => {
    let release: (v: unknown) => void = () => {};
    m.createPurchaseGoal.mockReturnValue(new Promise(r => { release = r; }));
    render(<PurchaseGoalsManager />);
    const dlg = await fillCreate();
    fireEvent.click(within(dlg).getByRole('button', { name: '추가' }));
    await waitFor(() => expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1));
    expect((within(dlg).getByRole('button', { name: '취소' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dlg).queryByRole('button', { name: /close|닫기/i })).toBeNull();
    fireEvent.click(within(dlg).getByRole('button', { name: '취소' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    release({ ...GOALS[0], id: 9 });
    await waitFor(modalClosed);
    expect(m.createPurchaseGoal).toHaveBeenCalledTimes(1);
  });
});
