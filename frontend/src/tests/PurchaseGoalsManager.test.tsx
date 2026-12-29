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
  getBudgetCorrections: vi.fn(),
}));

import * as api from '../api';
import type { ApiTransaction } from '../api/types';
import { PurchaseGoalsManager } from '../components/manage/PurchaseGoalsManager';
import { computePurchaseAllowance, computeCurrentBasis, type AllowanceInput } from '../logic/purchaseAllowance';
import { computePurchasePlan, type PlanInput, type PlanGoal } from '../logic/purchasePlan';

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
    correction_total: 0, held_correction_count: 0,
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
    correction_total: 0, held_correction_count: 0,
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
  vi.setSystemTime(new Date('2027-01-13T12:00:00+09:00'));
  Object.values(m).forEach(f => f.mockReset());
  m.getPurchaseGoals.mockResolvedValue(GOALS);
  m.getCategories.mockResolvedValue(CATS);
  m.getBudgetPeriods.mockResolvedValue([SOURCE, period()]);
  m.getAllTransactions.mockResolvedValue(BASE_TXS);
  m.getBudgetCorrections.mockResolvedValue([]);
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

// ───────── M7 복수 목표 순차 배분 (모두 가상 값) ─────────
// 현재 구매 몫 = 기준액 10만 − 추가 일상 유보 2만... 실제 남은 용돈 9만 → 기준액 9만 − 유보 2만 = 7만.
const GA: PlanGoal = { id: 1, name: '가상 키보드', price: 80_000, targetDate: '2027-02-09' };
const GB: PlanGoal = { id: 2, name: '가상 게임', price: 60_000, targetDate: '2027-03-10' };
function planInput(over: Partial<PlanInput> = {}, fut: Partial<PlanInput['future']> = {}): PlanInput {
  return deepFreeze({
    goals: [GA, GB], basis: 90_000, periodStart: '2027-01-10', periodEnd: '2027-02-09', currentReserve: 20_000,
    ...over,
    future: { assumptionConfirmed: true, income: 100_000, reserve: 60_000, contribution: 40_000, lastPayday: '2027-03-10', ...fut },
  } as PlanInput);
}
function okPlan(i: PlanInput) {
  const r = computePurchasePlan(i);
  if (r.status !== 'ok') throw new Error(`hold: ${JSON.stringify(r)}`);
  return r;
}
function okFuture(i: PlanInput) {
  const f = okPlan(i).future;
  if (f.status !== 'ok') throw new Error(`future ${f.status}: ${JSON.stringify(f)}`);
  return f;
}
function futureCodes(i: PlanInput) {
  const f = okPlan(i).future;
  return f.status === 'hold' ? f.reasons.map(x => x.code) : [`status:${f.status}`];
}

describe('computePurchasePlan (고정 날짜 합성 인수)', () => {
  it('지금: 구매 몫 7만, A 8만은 1만 부족, B는 순서 대기, 잔액 7만 그대로', () => {
    const { current } = okPlan(planInput());
    expect(current).toMatchObject({ basis: 90_000, reserve: 20_000, share: 70_000, reserveShortfall: 0, leftover: 70_000 });
    expect(current.items.map(i => [i.goal.id, i.status, i.shortfall])).toEqual([[1, 'short', 10_000], [2, 'waiting', 0]]);
  });

  it('다음 급여 이후 02-10: 11만 중 A만 충당하고 3만 남으며 B는 3만 부족', () => {
    const { next } = okFuture(planInput());
    expect(next).toMatchObject({ date: '2027-02-10', startBalance: 70_000, contribution: 40_000, available: 110_000, leftover: 30_000 });
    expect(next.items.map(i => [i.goal.id, i.status, i.shortfall])).toEqual([[1, 'funded', 0], [2, 'short', 30_000]]);
    expect(next.judgments).toEqual({ 1: 'after_target', 2: 'by_target' });
  });

  it('모아서 구매: A 02-10(희망일 이후), B 03-10(희망일 당일), 전부 충당 후 1만, 기간별 잔액 보존', () => {
    const { collect } = okFuture(planInput());
    expect(collect.items.map(i => [i.goal.id, i.fundedOn, i.judgment])).toEqual([
      [1, '2027-02-10', 'after_target'], [2, '2027-03-10', 'by_target'],
    ]);
    expect(collect).toMatchObject({ allFundedOn: '2027-03-10', finalBalance: 10_000 });
    expect(collect.rows.map(r => [r.date, r.startBalance, r.contribution, r.funded.reduce((s, f) => s + f.price, 0), r.endBalance]))
      .toEqual([['2027-02-10', 70_000, 40_000, 80_000, 30_000], ['2027-03-10', 30_000, 40_000, 60_000, 10_000]]);
    for (const r of collect.rows) {
      expect(r.endBalance).toBe(r.startBalance + r.contribution - r.funded.reduce((s, f) => s + f.price, 0));
    }
    expect(collect.rows[0].waitingFor).toMatchObject({ goal: GB, shortfall: 30_000 });
    expect(collect.rows[1].waitingFor).toBeNull();
  });

  it('순서를 B→A로 바꾸면 지금은 B만 충당하고 1만 남고, 모으기는 B 02-10 / A 03-10', () => {
    const i = planInput({ goals: [GB, GA] });
    const { current } = okPlan(i);
    expect(current.items.map(x => [x.goal.id, x.status])).toEqual([[2, 'funded'], [1, 'short']]);
    expect(current.items[1].shortfall).toBe(70_000);
    expect(current.leftover).toBe(10_000);
    const { collect } = okFuture(i);
    expect(collect.items.map(x => [x.goal.id, x.fundedOn])).toEqual([[2, '2027-02-10'], [1, '2027-03-10']]);
  });

  it('앞 목표가 부족하면 더 싼 뒤 목표도 건너뛰지 않고 기다린다', () => {
    const cheap: PlanGoal = { id: 3, name: '가상 케이블', price: 5_000, targetDate: null };
    const { current } = okPlan(planInput({ goals: [GA, cheap] }));
    expect(current.items.map(x => x.status)).toEqual(['short', 'waiting']);
    expect(current.leftover).toBe(70_000);
  });

  it('마지막 급여를 02-10으로 줄이면 B는 기간 내 미충당이고 날짜를 만들지 않는다', () => {
    const { collect } = okFuture(planInput({}, { lastPayday: '2027-02-10' }));
    expect(collect.items.map(x => [x.goal.id, x.fundedOn])).toEqual([[1, '2027-02-10'], [2, null]]);
    expect(collect.allFundedOn).toBeNull();
    expect(collect.finalBalance).toBe(30_000);
  });

  it('희망일: 02-09 당일 경계는 희망일까지, 하루 늦으면 이후, 미입력은 없음, 잘못된 날짜는 판정 보류(순서·돈은 그대로)', () => {
    const j = (target: string | null) => okFuture(planInput({ goals: [{ ...GA, targetDate: target }, GB] })).next.judgments[1];
    expect(j('2027-02-10')).toBe('by_target');
    expect(j('2027-02-09')).toBe('after_target');
    expect(j(null)).toBe('none');
    expect(j('2027-13-40')).toBe('unknown');
    const f = okFuture(planInput({ goals: [{ ...GA, targetDate: '2027-13-40' }, GB] }));
    expect(f.next.items[0].status).toBe('funded');
  });

  it('희망일이 이르다고 순서를 바꾸거나 돈을 앞당기지 않는다', () => {
    const early = { ...GB, targetDate: '2027-01-20' };
    const { current } = okPlan(planInput({ goals: [GA, early] }));
    expect(current.items.map(x => x.status)).toEqual(['short', 'waiting']);
  });

  it('유보 0원은 명시 입력이고 미입력(null)은 보류한다', () => {
    const r0 = okPlan(planInput({ currentReserve: 0 }));
    expect(r0.current.share).toBe(90_000);
    const miss = computePurchasePlan(planInput({ currentReserve: null }));
    expect(miss.status).toBe('hold');
    if (miss.status === 'hold') expect(miss.reasons.map(x => x.code)).toContain('reserve_missing');
    const bad = computePurchasePlan(planInput({ currentReserve: Number.NaN }));
    expect(bad.status).toBe('hold');
    const neg = computePurchasePlan(planInput({ currentReserve: -1 }));
    expect(neg.status).toBe('hold');
  });

  it('유보가 기준액보다 크면 구매 몫 0원·유보 부족을 알리고 미래 돈으로 메우지 않아 전망을 보류한다', () => {
    const r = okPlan(planInput({ currentReserve: 100_000 }));
    expect(r.current).toMatchObject({ share: 0, reserveShortfall: 10_000 });
    expect(r.current.items.map(x => x.status)).toEqual(['short', 'waiting']);
    expect(r.future).toMatchObject({ status: 'hold' });
    expect(futureCodes(planInput({ currentReserve: 100_000 }))).toEqual(['reserve_shortfall']);
  });

  it('미래 입력 미입력은 각각 보류, 명시한 기여 0원은 허용(빈칸을 0원·전액으로 보지 않음)', () => {
    expect(futureCodes(planInput({}, { income: null }))).toContain('income_missing');
    expect(futureCodes(planInput({}, { reserve: null }))).toContain('future_reserve_missing');
    expect(futureCodes(planInput({}, { contribution: null }))).toContain('contribution_missing');
    expect(futureCodes(planInput({}, { lastPayday: null }))).toContain('last_payday_missing');
    const f = okFuture(planInput({}, { contribution: 0 }));
    expect(f.next).toMatchObject({ contribution: 0, available: 70_000 });
    expect(f.next.items[0].status).toBe('short');
    expect(f.collect.items.map(x => x.fundedOn)).toEqual([null, null]);
  });

  it('기여 상한 초과·유보가 용돈보다 큼·음수·소수는 이유와 함께 전망 보류, 현재 결과는 유지', () => {
    expect(futureCodes(planInput({}, { contribution: 40_001 }))).toContain('contribution_over');
    expect(futureCodes(planInput({}, { reserve: 100_001 }))).toContain('reserve_over_income');
    expect(futureCodes(planInput({}, { income: -1 }))).toContain('income_invalid');
    expect(futureCodes(planInput({}, { contribution: 1.5 }))).toContain('contribution_invalid');
    expect(okFuture(planInput({}, { contribution: 40_000 })).next.available).toBe(110_000);
    expect(okPlan(planInput({}, { contribution: 40_001 })).current.share).toBe(70_000);
  });

  it('입금 가정을 확인하지 않았거나 급여기간이 10일~9일이 아니면 미래만 보류', () => {
    expect(futureCodes(planInput({}, { assumptionConfirmed: false }))).toContain('assumption_unconfirmed');
    expect(futureCodes(planInput({ periodStart: '2027-01-11', periodEnd: '2027-02-10' }))).toContain('period_pattern');
    expect(futureCodes(planInput({ periodEnd: '2027-02-08' }))).toContain('period_pattern');
    expect(okPlan(planInput({ periodStart: '2027-01-11', periodEnd: '2027-02-10' })).current.share).toBe(70_000);
  });

  it('마지막 급여일: 형식·10일 아님·다음 급여 이전은 보류, 연말 경계 계산', () => {
    expect(futureCodes(planInput({}, { lastPayday: '2027-02-30' }))).toContain('last_payday_invalid');
    expect(futureCodes(planInput({}, { lastPayday: '2027-03-11' }))).toContain('last_payday_not_10');
    expect(futureCodes(planInput({}, { lastPayday: '2027-01-10' }))).toContain('last_payday_early');
    const dec = okFuture(planInput({ periodStart: '2026-12-10', periodEnd: '2027-01-09' }, { lastPayday: '2027-02-10' })).collect;
    expect(dec.rows.map(r => r.date)).toEqual(['2027-01-10', '2027-02-10']);
  });

  it('D025: 사용자가 정한 마지막 급여일이 24회를 넘어도 임의 상한 없이 그 날짜까지 계산한다(가상 값)', () => {
    // 시작 70,000 + 매 급여 40,000. 가상 큰 목표 150만원은 36회째(2030-01-10)에 충당, 뒤 목표 6만원은 38회째.
    const big: PlanGoal = { id: 1, name: '가상 노트북', price: 1_500_000, targetDate: null };
    const small: PlanGoal = { id: 2, name: '가상 게임', price: 60_000, targetDate: null };
    const early = okFuture(planInput({ goals: [big, small] }, { lastPayday: '2032-01-10' })).collect; // 60회째 종료일
    expect(early.lastPayday).toBe('2032-01-10');
    expect(early.rows).toHaveLength(38); // 전부 충당되면 이전처럼 조기 종료
    expect(early.rows[23].date).toBe('2029-01-10');
    expect(early.rows[23].funded).toHaveLength(0);
    expect(early.rows[35]).toMatchObject({ date: '2030-01-10', startBalance: 1_470_000, endBalance: 10_000 });
    expect(early.rows[35].funded.map(f => f.goal.id)).toEqual([1]);
    expect(early.rows[37]).toMatchObject({ date: '2030-03-10', endBalance: 30_000 });
    expect(early.items.map(i => i.fundedOn)).toEqual(['2030-01-10', '2030-03-10']);
    expect(early).toMatchObject({ allFundedOn: '2030-03-10', finalBalance: 30_000 });
    for (const r of early.rows) {
      expect(r.endBalance).toBe(r.startBalance + r.contribution - r.funded.reduce((s, f) => s + f.price, 0));
    }
    early.rows.slice(1).forEach((r, i) => expect(r.startBalance).toBe(early.rows[i].endBalance));
    // 충당되지 않는 경우: 사용자가 고른 종료일(30회째)까지 모든 행을 만들고 날짜를 만들어내지 않는다.
    const none = okFuture(planInput({ goals: [big, small] }, { lastPayday: '2029-07-10' })).collect;
    expect(none.rows).toHaveLength(30);
    expect(none.rows[29].date).toBe('2029-07-10');
    expect(none.rows[29].endBalance).toBe(70_000 + 30 * 40_000);
    expect(none.items.map(i => i.fundedOn)).toEqual([null, null]);
    expect(none.allFundedOn).toBeNull();
  });

  it('선택 2개 미만·중복 목표·잘못된 가격은 결과 없이 보류', () => {
    const codes = (i: PlanInput) => { const r = computePurchasePlan(i); return r.status === 'hold' ? r.reasons.map(x => x.code) : ['ok']; };
    expect(codes(planInput({ goals: [GA] }))).toContain('selection_small');
    expect(codes(planInput({ goals: [GA, GA] }))).toContain('goal_duplicate');
    expect(codes(planInput({ goals: [GA, { ...GB, price: 0 }] }))).toContain('price_invalid');
    expect(codes(planInput({ goals: [GA, { ...GB, price: Number.NaN }] }))).toContain('price_invalid');
    expect(codes(planInput({ basis: -1 }))).toContain('basis_invalid');
  });

  it('현재 구매 몫과 미래 기여가 모두 0원이면 계획에 쓸 재원 0원이고 날짜를 만들지 않는다', () => {
    const i = planInput({ currentReserve: 90_000 }, { contribution: 0 });
    const r = okPlan(i);
    expect(r.current.share).toBe(0);
    expect(r.future).toEqual({ status: 'zero' });
  });

  it('구매 몫이 0이어도 미래 기여가 있으면 미래 날짜를 계산한다', () => {
    const f = okFuture(planInput({ currentReserve: 90_000 }, { contribution: 90_000, income: 100_000, reserve: 10_000 }));
    expect(f.next).toMatchObject({ startBalance: 0, available: 90_000 });
    expect(f.collect.items.map(x => x.fundedOn)).toEqual(['2027-02-10', '2027-03-10']);
  });

  it('대안끼리 잔액을 섞지 않는다: 지금 결과는 미래 입력이 바뀌어도 같고, 다음 급여는 지금 구매를 가정하지 않는다', () => {
    const a = okPlan(planInput({}, { contribution: 0 })).current;
    const b = okPlan(planInput({}, { contribution: 40_000 })).current;
    expect(a).toEqual(b);
    const { next } = okFuture(planInput());
    expect(next.startBalance).toBe(70_000); // 지금 사지 않은 미사용 구매 몫 전체
  });

  it('입력을 변경하지 않는다(deepFreeze 입력)', () => {
    expect(() => computePurchasePlan(planInput())).not.toThrow();
  });
});

describe('computeCurrentBasis (현재 재원 검증 분리)', () => {
  const base = { today: TODAY, periods: [SOURCE, period()], categories: CATS, transactions: BASE_TXS, categoryId: 1, usageOnlyConfirmed: true, actualRemaining: 90_000 };
  it('가격 없이 M6와 같은 기준액을 내고 단일 비교 함수와 값이 일치한다', () => {
    const b = computeCurrentBasis(deepFreeze({ ...base }));
    expect(b).toMatchObject({ status: 'ok', basis: 90_000, budgetRemaining: 100_000, carryIn: 30_000, netUsed: 50_000 });
    const s = computePurchaseAllowance(input());
    expect(s).toMatchObject({ status: 'ok', basis: 90_000, budgetRemaining: 100_000 });
  });
  it('M6와 같은 보류 사유(이월 근거 없음, 누락 지출, 미입력)를 낸다', () => {
    const codes = (o: object) => { const r = computeCurrentBasis(deepFreeze({ ...base, ...o })); return r.status === 'hold' ? r.reasons.map(x => x.code) : ['ok']; };
    expect(codes({ periods: [SOURCE, period({ rollover_source_id: null })] })).toContain('carry_unverified');
    expect(codes({ transactions: [...BASE_TXS, tx(105, 7_000)] })).toContain('unlinked_expense');
    expect(codes({ actualRemaining: null })).toContain('actual_missing');
    expect(codes({ actualRemaining: 0 })).toEqual(['ok']);
  });
  it('보호 배정이나 다른 분류(M5·보호자금) 금액을 늘려도 기준액은 변하지 않는다', () => {
    const other = alloc({ id: 99, category_id: 2, allocated: 5_000_000, carry_in: 0, protection_policy: 'protected', total_budget: 5_000_000 }, []);
    const p = period({ allocations: [alloc(), other] });
    const r = computeCurrentBasis(deepFreeze({ ...base, periods: [SOURCE, p] }));
    expect(r).toMatchObject({ status: 'ok', basis: 90_000 });
  });
  it('가격이 잘못된 경우의 단일 비교 보류 동작은 유지된다', () => {
    expect(holdCodes(input({ price: 0 }))).toContain('price_invalid');
    expect(holdCodes(input({ price: 0, today: 'x' }))).toEqual(['price_invalid']);
  });
});

// ───────── 여러 목표 비교 화면 ─────────
const MGOALS = [
  { id: 1, name: '가상 키보드', price: 80_000, priority: 0, target_date: '2027-02-09', note: null, status: 'planned', purchased_transaction_id: null, created_at: '' },
  { id: 2, name: '가상 게임', price: 60_000, priority: 1, target_date: '2027-03-10', note: null, status: 'wishlist', purchased_transaction_id: null, created_at: '' },
  { id: 3, name: '가상 모니터', price: 300_000, priority: 2, target_date: null, note: null, status: 'purchased', purchased_transaction_id: null, created_at: '' },
  { id: 4, name: '가상 의자', price: 50_000, priority: 3, target_date: null, note: null, status: 'cancelled', purchased_transaction_id: null, created_at: '' },
];

describe('PurchaseGoalsManager 여러 목표 비교 화면', () => {
  beforeEach(() => { m.getPurchaseGoals.mockResolvedValue(MGOALS); });

  async function openMulti() {
    render(<PurchaseGoalsManager />);
    await screen.findByText('가상 키보드');
    fireEvent.click(screen.getByRole('button', { name: '여러 목표 비교' }));
    const dlg = await screen.findByRole('dialog', { name: /여러 목표 비교/ });
    await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    return dlg;
  }
  const setTxt = (dlg: HTMLElement, label: RegExp, value: string) =>
    fireEvent.change(within(dlg).getByLabelText(label), { target: { value } });
  function fillAll(dlg: HTMLElement, o: { selectBoth?: boolean; reserve?: string; income?: string; fres?: string; contrib?: string; last?: string; confirm?: boolean } = {}) {
    if (o.selectBoth !== false) {
      fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 키보드' }));
      fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 게임' }));
    }
    fireEvent.click(within(dlg).getByRole('radio', { name: '용돈' }));
    fireEvent.click(within(dlg).getByRole('checkbox', { name: /용돈 전용/ }));
    setTxt(dlg, /실제 남은 용돈/, '90000');
    setTxt(dlg, /이번 기간 앞으로 일상 소비로 남길/, o.reserve ?? '20000');
    if (o.confirm !== false) fireEvent.click(within(dlg).getByRole('checkbox', { name: /다음 10일 입금 가정/ }));
    setTxt(dlg, /예상 새 용돈/, o.income ?? '100000');
    setTxt(dlg, /그 기간 일상 소비 유보/, o.fres ?? '60000');
    setTxt(dlg, /구매에 보탤 금액/, o.contrib ?? '40000');
    setTxt(dlg, /마지막 가상 급여일/, o.last ?? '2027-03-10');
  }
  const run = (dlg: HTMLElement) => fireEvent.click(within(dlg).getByRole('button', { name: '비교하기' }));
  const sec = (dlg: HTMLElement, id: string) => within(dlg).getByTestId(id).textContent ?? '';
  const orderText = (dlg: HTMLElement) => within(dlg).getByTestId('plan-order').textContent ?? '';

  it('버튼으로 열면 위시리스트·계획중만 고를 수 있고 구매완료·취소는 없으며 조회만 한다', async () => {
    const dlg = await openMulti();
    expect(within(dlg).getByRole('checkbox', { name: '가상 키보드' })).toBeTruthy();
    expect(within(dlg).getByRole('checkbox', { name: '가상 게임' })).toBeTruthy();
    expect(within(dlg).queryByRole('checkbox', { name: '가상 모니터' })).toBeNull();
    expect(within(dlg).queryByRole('checkbox', { name: '가상 의자' })).toBeNull();
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('고정 합성 인수: 지금·다음 급여 이후·모아서 구매 세 결과가 계획서 값과 같다', async () => {
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-now')).toMatch(/구매 몫 70,000원/);
    expect(sec(dlg, 'plan-now')).toMatch(/가상 키보드.*10,000원 부족/);
    expect(sec(dlg, 'plan-now')).toMatch(/가상 게임.*순서 대기/);
    expect(sec(dlg, 'plan-now')).toMatch(/남는 구매 몫 70,000원/);
    expect(sec(dlg, 'plan-next')).toMatch(/2027-02-10/);
    expect(sec(dlg, 'plan-next')).toMatch(/가상 키보드.*충당/);
    expect(sec(dlg, 'plan-next')).toMatch(/가상 게임.*30,000원 부족/);
    expect(sec(dlg, 'plan-next')).toMatch(/남는 금액 30,000원/);
    expect(sec(dlg, 'plan-collect')).toMatch(/가상 키보드.*2027-02-10.*희망일 이후/);
    expect(sec(dlg, 'plan-collect')).toMatch(/가상 게임.*2027-03-10.*가정상 희망일까지/);
    expect(sec(dlg, 'plan-collect')).toMatch(/전부 충당 2027-03-10.*남는 금액 10,000원/);
    expect(sec(dlg, 'plan-collect')).toMatch(/2027-02-10.*70,000원.*40,000원.*80,000원.*30,000원/);
    expect(within(dlg).getByText(/현재 확인 기준/)).toBeTruthy();
    expect(within(dlg).getAllByText(/계획 조건부|가상 전망/).length).toBeGreaterThan(0);
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('선택 범위를 결과에 표시한다(전체 2개 중 2개)', async () => {
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(within(dlg).getByText(/비교 범위.*2개/)).toBeTruthy();
  });

  it('위·아래 버튼으로 순서를 바꾸면 같은 확인 자료로 세 대안이 다시 계산되고 저장 우선순위는 바뀌지 않는다', async () => {
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(orderText(dlg)).toMatch(/가상 키보드.*가상 게임/);
    const callsBefore = m.getAllTransactions.mock.calls.length;
    fireEvent.click(within(dlg).getByRole('button', { name: '가상 게임 위로' }));
    expect(orderText(dlg)).toMatch(/가상 게임.*가상 키보드/);
    expect(sec(dlg, 'plan-now')).toMatch(/가상 게임.*충당/);
    expect(sec(dlg, 'plan-now')).toMatch(/남는 구매 몫 10,000원/);
    expect(sec(dlg, 'plan-collect')).toMatch(/가상 게임.*2027-02-10/);
    expect(sec(dlg, 'plan-collect')).toMatch(/가상 키보드.*2027-03-10/);
    expect(m.getAllTransactions.mock.calls.length).toBe(callsBefore);
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
  });

  it('미래 기여 0원은 계산하고 빈칸은 보류한다(결과를 만들지 않음)', async () => {
    const dlg = await openMulti();
    fillAll(dlg, { contrib: '0' });
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-collect')).toMatch(/기간 내 미충당/);
    setTxt(dlg, /구매에 보탤 금액/, '');
    expect(within(dlg).getByText(/구매에 보탤 금액을\(를\) 입력/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-collect')).toBeNull();
    expect(within(dlg).queryByTestId('plan-next')).toBeNull();
    expect(within(dlg).getByTestId('plan-now')).toBeTruthy(); // 현재 결과는 유지
  });

  it('현재 추가 유보를 비우면 모든 결과를 보류하고, 0을 넣으면 계산한다', async () => {
    const dlg = await openMulti();
    fillAll(dlg, { reserve: '' });
    run(dlg);
    expect(await within(dlg).findByText(/일상 소비로 남길 금액을 입력/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
    setTxt(dlg, /이번 기간 앞으로 일상 소비로 남길/, '0');
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-now')).toMatch(/구매 몫 90,000원/);
  });

  it('유보가 기준액보다 크면 유보 부족을 알리고 전망은 보류한다', async () => {
    const dlg = await openMulti();
    fillAll(dlg, { reserve: '100000' });
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-now')).toMatch(/구매 몫 0원/);
    expect(within(dlg).getByText(/유보 부족 10,000원/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-next')).toBeNull();
    expect(within(dlg).queryByTestId('plan-collect')).toBeNull();
  });

  it('기여 상한 초과와 입금 가정 미확인은 이유를 보여 주고 전망만 보류한다', async () => {
    const dlg = await openMulti();
    fillAll(dlg, { contrib: '40001' });
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(within(dlg).getByText(/보탤 금액은 예상 새 용돈 − 일상 유보/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-collect')).toBeNull();
    setTxt(dlg, /구매에 보탤 금액/, '40000');
    expect(within(dlg).queryByText(/보탤 금액은 예상 새 용돈 − 일상 유보/)).toBeNull();
    fireEvent.click(within(dlg).getByRole('checkbox', { name: /다음 10일 입금 가정/ }));
    expect(within(dlg).getByText(/입금 가정.*확인해 주세요/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-collect')).toBeNull();
  });

  it('마지막 급여일을 02-10으로 바꾸면 B는 기간 내 미충당이며 날짜가 없다', async () => {
    const dlg = await openMulti();
    fillAll(dlg, { last: '2027-02-10' });
    run(dlg);
    await within(dlg).findByTestId('plan-collect');
    expect(sec(dlg, 'plan-collect')).toMatch(/가상 게임.*기간 내 미충당/);
    expect(sec(dlg, 'plan-collect')).not.toMatch(/전부 충당/);
  });

  it('선택이 2개 미만이면 결과 없이 안내한다', async () => {
    const dlg = await openMulti();
    fillAll(dlg, { selectBoth: false });
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 키보드' }));
    run(dlg);
    expect(await within(dlg).findByText(/2개 이상/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
  });

  it('현재 확인 누락(분류·확인·실제 남은 용돈)은 이유를 보여 주고 결과를 내지 않는다', async () => {
    const dlg = await openMulti();
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 키보드' }));
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 게임' }));
    setTxt(dlg, /이번 기간 앞으로 일상 소비로 남길/, '20000');
    run(dlg);
    expect(await within(dlg).findByText(/계산 보류/)).toBeTruthy();
    expect(within(dlg).getByText(/활성 지출 분류를 직접 골라야/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
  });

  it('M6 현재 재원 검증이 보류(누락 지출)면 이유와 함께 결과가 없다', async () => {
    m.getAllTransactions.mockResolvedValue([...BASE_TXS, tx(105, 7_000)]);
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    expect(await within(dlg).findByText(/예산 사용에 연결되지 않은 지출/)).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
  });

  it('보호자금·다른 분류 금액을 늘려도 용돈 계산 결과는 같다', async () => {
    const other = alloc({ id: 99, category_id: 2, allocated: 5_000_000, carry_in: 0, protection_policy: 'protected', total_budget: 5_000_000 }, []);
    m.getBudgetPeriods.mockResolvedValue([SOURCE, period({ allocations: [alloc(), other] })]);
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-now')).toMatch(/구매 몫 70,000원/);
  });

  it('카드 납부·연결 환불로 이월이 이중 반영되지 않는다(환불 1만 → 기준 11만 → 구매 몫 9만)', async () => {
    m.getBudgetPeriods.mockResolvedValue([SOURCE, period({}, REFUND_ALLOC)]);
    m.getAllTransactions.mockResolvedValue([...BASE_TXS, REFUND]);
    const dlg = await openMulti();
    fillAll(dlg);
    setTxt(dlg, /실제 남은 용돈/, '110000');
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-now')).toMatch(/구매 몫 90,000원/);
    expect(sec(dlg, 'plan-now')).toMatch(/가상 키보드.*충당/);
    expect(sec(dlg, 'plan-now')).toMatch(/남는 구매 몫 10,000원/);
  });

  it('분류·확인·실제 남은 용돈을 바꾸면 이전 결과가 지워지고, 다시 확인하면 자료를 다시 읽는다', async () => {
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    setTxt(dlg, /실제 남은 용돈/, '95000');
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(sec(dlg, 'plan-now')).toMatch(/구매 몫 75,000원/);
    fireEvent.click(within(dlg).getByRole('button', { name: '다시 확인' }));
    await waitFor(() => expect(m.getAllTransactions).toHaveBeenCalledTimes(2));
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
  });

  it('조회 실패 시 결과 없이 안내하고 다시 확인하면 새 자료로 계산한다. 쓰기 요청 없음', async () => {
    m.getAllTransactions.mockRejectedValueOnce(new Error('SECRET-x'));
    render(<PurchaseGoalsManager />);
    await screen.findByText('가상 키보드');
    fireEvent.click(screen.getByRole('button', { name: '여러 목표 비교' }));
    const dlg = await screen.findByRole('dialog', { name: /여러 목표 비교/ });
    expect(await within(dlg).findByText(/조회하지 못해/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('SECRET-x');
    expect(within(dlg).queryByRole('button', { name: '비교하기' })).toBeNull();
    fireEvent.click(within(dlg).getByRole('button', { name: '다시 확인' }));
    await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(m.updatePurchaseGoal).not.toHaveBeenCalled();
  });

  it('닫았다 다시 열면 이전 선택·결과가 남지 않는다', async () => {
    const dlg = await openMulti();
    fillAll(dlg);
    run(dlg);
    await within(dlg).findByTestId('plan-now');
    fireEvent.click(within(dlg).getByRole('button', { name: /닫기|Close/i }));
    await waitFor(() => expect(m.getAllTransactions).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '여러 목표 비교' }));
    await waitFor(() => expect(m.getAllTransactions).toHaveBeenCalledTimes(2));
    const dlg2 = (await screen.findAllByRole('dialog', { name: /여러 목표 비교/ })).pop() as HTMLElement;
    await waitFor(() => expect((within(dlg2).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    expect(within(dlg2).queryByTestId('plan-now')).toBeNull();
    expect((within(dlg2).getByRole('checkbox', { name: '가상 키보드' }) as HTMLInputElement).checked).toBe(false);
  });

  it('기존 단일 비교와 StrictMode 조회는 그대로 동작한다', async () => {
    render(<StrictMode><PurchaseGoalsManager /></StrictMode>);
    const row = (await screen.findByText('가상 키보드')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '용돈으로 비교' }));
    const dlg = await screen.findByRole('dialog', { name: /용돈으로 비교/ });
    await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    choose(dlg, { actual: '90000' });
    fireEvent.click(compareBtn(dlg));
    expect(await within(dlg).findByText(/비교 기준 90,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/희망일\(참고만\)/)).toBeTruthy();
  });
});

// ───────── D028: 마감 뒤 정정(J)이 현재 재원에 반영되는 방식 (가상 합성 예시) ─────────
// 새 배정 120,000 + 원본 이월 30,000 + 과거 정정 −20,000 = 유효 예산 130,000, 사용 50,000 → 유효 잔여 80,000.
function ev(over: Record<string, unknown> = {}) {
  return {
    id: 1, operation_id: 1, operation: 'update', request_key: null, transaction_id: 7, period_id: 10, allocation_id: 30,
    category_id: 1, usage_before: 170_000, usage_after: 190_000, delta_usage: 20_000, status: 'applied', hold_reason: null,
    message: null, balance_at_close: 30_000, carry_out_at_close: 30_000, corrected_balance: 10_000, corrected_carry_out: 10_000,
    target_period_id: 11, target_allocation_id: 40, applied_amount: -20_000, resolved_at: null, resolved_by_event_id: null,
    created_at: '2027-01-12T00:00:00Z', ...over,
  };
}
const EVIDENCE = { events: [ev()], complete: true };
function jAlloc(j: number, over: Record<string, unknown> = {}, usage?: [number, number][]) {
  const used = (usage ?? [[101, 30_000], [102, 20_000]]).reduce((s, [, a]) => s + a, 0);
  const total = 120_000 + 30_000 + j;
  return alloc({
    correction_total: j, effective_carry_in: 30_000 + j, total_budget: total, balance: total - used,
    remaining: Math.max(total - used, 0), overrun: Math.max(used - total, 0), ...over,
  }, usage);
}
const jInput = (over: Partial<AllowanceInput> = {}, a = jAlloc(-20_000)) =>
  input({ periods: [SOURCE, period({}, a)], corrections: EVIDENCE, ...over } as Partial<AllowanceInput>);

describe('D028 현재 재원: 정정 반영 유효 예산 (M6)', () => {
  it('정정 −2만: 유효 잔여 8만, 실제 9만 중 작은 값 8만, 원본 이월·정정·유효 이월을 따로 낸다', () => {
    const r = computePurchaseAllowance(jInput());
    expect(r).toMatchObject({
      status: 'ok', allocated: 120_000, carryIn: 30_000, correctionTotal: -20_000, effectiveCarryIn: 10_000,
      budgetRemaining: 80_000, overrun: 0, basis: 80_000, shortfall: 50_000,
    });
  });

  it('정정이 +5천(양수)이면 부호를 지켜 유효 잔여가 10만5천', () => {
    const a = jAlloc(5_000);
    const ok = { events: [ev({ applied_amount: 5_000 })], complete: true };
    const r = computePurchaseAllowance(jInput({ corrections: ok, actualRemaining: 500_000 } as Partial<AllowanceInput>, a));
    expect(r).toMatchObject({ status: 'ok', correctionTotal: 5_000, budgetRemaining: 105_000, basis: 105_000 });
  });

  it('정정이 없으면(0) 기존 결과 그대로이고 이력 조회 없이도 계산한다', () => {
    const r = computePurchaseAllowance(input({ corrections: null } as Partial<AllowanceInput>));
    expect(r).toMatchObject({ status: 'ok', budgetRemaining: 100_000, basis: 90_000, correctionTotal: 0 });
  });

  it('부족: 정정 때문에 예산이 사용액보다 작아지면 잔여 0원과 부족액을 따로 낸다', () => {
    const usage: [number, number][] = [[101, 30_000], [102, 110_000]];
    const a = jAlloc(-20_000, {}, usage);                  // 유효 130,000 − 사용 140,000
    const ok = { events: [ev()], complete: true };
    const r = computePurchaseAllowance(jInput({ transactions: [tx(101, 30_000), tx(102, 110_000)], corrections: ok, actualRemaining: 50_000 } as Partial<AllowanceInput>, a));
    expect(r).toMatchObject({ status: 'ok', budgetRemaining: 0, overrun: 10_000, basis: 0 });
  });

  it('환불 1만(연결): 정정 반영 뒤 유효 잔여 9만, 환불은 한 번만 반영', () => {
    const a = jAlloc(-20_000, {}, [[101, 30_000], [102, 20_000], [104, -10_000]]);
    const r = computePurchaseAllowance(jInput({ transactions: [...BASE_TXS, REFUND], actualRemaining: 500_000 } as Partial<AllowanceInput>, a));
    expect(r).toMatchObject({ status: 'ok', netUsed: 40_000, budgetRemaining: 90_000, basis: 90_000 });
  });

  it('정정 반영액이 있는데 이력 근거가 없거나(null) 일부만 읽었으면(complete=false) 보류', () => {
    const codes = (c: unknown) => holdCodes(jInput({ corrections: c } as Partial<AllowanceInput>));
    expect(codes(null)).toContain('correction_unverified');
    expect(codes(undefined)).toContain('correction_unverified');
    expect(codes({ events: [ev()], complete: false })).toContain('correction_unverified');
  });

  it('이력 합계가 정정 반영액과 다르면 설명 불가로 보류(누락을 0으로 만들지 않음)', () => {
    const codes = (events: unknown[]) => holdCodes(jInput({ corrections: { events, complete: true } } as Partial<AllowanceInput>));
    expect(codes([])).toContain('correction_unexplained');
    expect(codes([ev({ applied_amount: -15_000 })])).toContain('correction_unexplained');
    expect(codes([ev(), ev({ id: 2 })])).toContain('correction_unexplained');                 // 같은 건 두 번 = −40,000
    expect(codes([ev({ target_allocation_id: 99 })])).toContain('correction_unexplained');   // 다른 배정에 반영된 이력
  });

  it('정정 반영액(correction_total)을 받지 못했으면 0으로 보지 않고 보류', () => {
    const a = { ...alloc() } as Record<string, unknown>;
    delete a.correction_total;
    expect(holdCodes(input({ periods: [SOURCE, period({}, a as ReturnType<typeof alloc>)] }))).toContain('correction_unavailable');
  });

  it('서버의 유효 예산·유효 이월·잔액이 배정+이월+정정과 맞지 않으면 보류', () => {
    const bad = (o: Record<string, unknown>) => holdCodes(jInput({}, jAlloc(-20_000, o)));
    expect(bad({ total_budget: 150_000 })).toContain('effective_mismatch');
    expect(bad({ effective_carry_in: 30_000 })).toContain('effective_mismatch');
    expect(bad({ balance: 100_000 })).toContain('effective_mismatch');
  });

  it('이월 경로의 마감 배정에 미반영 정정이 있으면 보류, 다른 분류·무관한 옛 기간의 보류는 막지 않는다', () => {
    const heldSrc = { ...SOURCE, allocations: [{ ...SOURCE.allocations[0], held_correction_count: 2 }] };
    expect(holdCodes(jInput({ periods: [heldSrc, period({}, jAlloc(-20_000))] }))).toContain('correction_held');
    const otherCat = { ...SOURCE, allocations: [...SOURCE.allocations, { ...SOURCE.allocations[0], id: 31, category_id: 2, held_correction_count: 5 }] };
    expect(computePurchaseAllowance(jInput({ periods: [otherCat, period({}, jAlloc(-20_000))] })).status).toBe('ok');
    const unrelated = { ...SOURCE, id: 5, start_date: '2026-10-10', end_date: '2026-11-09', rollover_next_period_id: null,
      allocations: [{ ...SOURCE.allocations[0], id: 20, held_correction_count: 4 }] };
    expect(computePurchaseAllowance(jInput({ periods: [unrelated, SOURCE, period({}, jAlloc(-20_000))] })).status).toBe('ok');
  });

  it('보호 배정은 정정이 있어도 재원으로 쓰지 않는다', () => {
    expect(holdCodes(jInput({}, jAlloc(-20_000, { protection_policy: 'protected' })))).toContain('protected');
  });

  it('단일 계산과 현재 재원 계산(M7 공유)이 같은 값을 낸다', () => {
    const i = jInput();
    const { price: _price, ...rest } = i;
    void _price;
    const single = computePurchaseAllowance(i);
    const basis = computeCurrentBasis(rest);
    expect(single.status).toBe('ok');
    expect(basis).toMatchObject({ status: 'ok', basis: 80_000, budgetRemaining: 80_000, correctionTotal: -20_000, effectiveCarryIn: 10_000 });
  });
});

describe('D028 화면: 단일·복수 비교가 같은 현재 재원과 정정 근거를 보여준다', () => {
  const J_PERIOD = () => period({}, jAlloc(-20_000));
  beforeEach(() => {
    m.getPurchaseGoals.mockResolvedValue(MGOALS);
    m.getBudgetPeriods.mockResolvedValue([SOURCE, J_PERIOD()]);
    m.getBudgetCorrections.mockResolvedValue([ev()]);
  });
  async function openSingle() {
    render(<PurchaseGoalsManager />);
    const row = (await screen.findByText('가상 키보드')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: '용돈으로 비교' }));
    const dlg = await screen.findByRole('dialog');
    await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    return dlg;
  }
  async function openMultiDlg() {
    render(<PurchaseGoalsManager />);
    await screen.findByText('가상 키보드');
    fireEvent.click(screen.getByRole('button', { name: '여러 목표 비교' }));
    const dlg = await screen.findByRole('dialog', { name: /여러 목표 비교/ });
    await waitFor(() => expect((within(dlg).getByRole('radio', { name: '용돈' }) as HTMLInputElement).disabled).toBe(false));
    return dlg;
  }
  const fillMulti = (dlg: HTMLElement, actual: string) => {
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 키보드' }));
    fireEvent.click(within(dlg).getByRole('checkbox', { name: '가상 게임' }));
    fireEvent.click(within(dlg).getByRole('radio', { name: '용돈' }));
    fireEvent.click(within(dlg).getByRole('checkbox', { name: /용돈 전용/ }));
    const t = (re: RegExp, v: string) => fireEvent.change(within(dlg).getByLabelText(re), { target: { value: v } });
    t(/실제 남은 용돈/, actual); t(/이번 기간 앞으로 일상 소비로 남길/, '20000');
    fireEvent.click(within(dlg).getByRole('checkbox', { name: /다음 10일 입금 가정/ }));
    t(/예상 새 용돈/, '100000'); t(/그 기간 일상 소비 유보/, '60000'); t(/구매에 보탤 금액/, '40000'); t(/마지막 가상 급여일/, '2027-03-10');
    fireEvent.click(within(dlg).getByRole('button', { name: '비교하기' }));
  };

  it('단일 비교: 새 배정·원본 이월·정정 반영·유효 이월·유효 잔여를 따로 보이고 이력은 한 번만 읽는다', async () => {
    const dlg = await openSingle();
    fireEvent.click(within(dlg).getByRole('radio', { name: '용돈' }));
    fireEvent.click(within(dlg).getByRole('checkbox'));
    fireEvent.change(within(dlg).getByLabelText(/실제 남은 용돈/), { target: { value: '90000' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '비교하기' }));
    expect(await within(dlg).findByText(/비교 기준 80,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/새 배정 120,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/받은 이월 30,000원/)).toBeTruthy();       // 원본 이월은 정정으로 덮어쓰지 않는다
    expect(within(dlg).getByText(/과거 정정 반영 -20,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/이월에서 남은 유효 재원 10,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/예산 잔여 80,000원/)).toBeTruthy();
    expect(m.getBudgetCorrections).toHaveBeenCalledTimes(1);
  });

  it('이력 조회가 실패하면 정정 반영액이 있는 경우에만 보류(0으로 가정하지 않음)', async () => {
    m.getBudgetCorrections.mockRejectedValue(new Error('down'));
    const dlg = await openSingle();
    fireEvent.click(within(dlg).getByRole('radio', { name: '용돈' }));
    fireEvent.click(within(dlg).getByRole('checkbox'));
    fireEvent.change(within(dlg).getByLabelText(/실제 남은 용돈/), { target: { value: '90000' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '비교하기' }));
    expect(await within(dlg).findByText('계산 보류')).toBeTruthy();
    expect(within(dlg).getByText(/정정 이력을 전부 확인하지 못/)).toBeTruthy();
    expect(within(dlg).queryByText(/비교 기준/)).toBeNull();
  });

  it('정정이 없는 배정은 이력 조회가 실패해도 기존처럼 계산한다', async () => {
    m.getBudgetPeriods.mockResolvedValue([SOURCE, period()]);
    m.getBudgetCorrections.mockRejectedValue(new Error('down'));
    const dlg = await openSingle();
    fireEvent.click(within(dlg).getByRole('radio', { name: '용돈' }));
    fireEvent.click(within(dlg).getByRole('checkbox'));
    fireEvent.change(within(dlg).getByLabelText(/실제 남은 용돈/), { target: { value: '90000' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '비교하기' }));
    expect(await within(dlg).findByText(/비교 기준 90,000원/)).toBeTruthy();
  });

  it('복수 비교: 같은 현재 재원 8만을 쓰고, 정정을 미래 기여·세 대안에 다시 더하지 않는다', async () => {
    const dlg = await openMultiDlg();
    fillMulti(dlg, '90000');
    await within(dlg).findByTestId('plan-now');
    const withJ = ['plan-now', 'plan-next', 'plan-collect'].map(id => within(dlg).getByTestId(id).textContent);
    expect(withJ[0]).toMatch(/구매 몫 60,000원 \(확인 기준액 80,000원/);
    expect(within(dlg).getByTestId('plan-basis').textContent).toMatch(/과거 정정 반영 -20,000원.*유효 예산 잔여 80,000원/);
    cleanup();
    // 같은 현재 재원(8만)을 정정 없이 만든 경우: 세 대안 문구가 글자 그대로 같아야 한다.
    m.getBudgetPeriods.mockResolvedValue([SOURCE, period({}, alloc({ allocated: 120_000, carry_in: 30_000 }, [[101, 30_000], [102, 20_000]]))]);
    const dlg2 = await openMultiDlg();
    fillMulti(dlg2, '80000');
    await within(dlg2).findByTestId('plan-now');
    const base = ['plan-now', 'plan-next', 'plan-collect'].map(id => within(dlg2).getByTestId(id).textContent);
    expect(withJ).toEqual(base);
  });

  it('복수 비교도 이력 근거가 없으면 보류하고 계획 결과를 만들지 않는다', async () => {
    m.getBudgetCorrections.mockResolvedValue([ev({ applied_amount: -1 })]);
    const dlg = await openMultiDlg();
    fillMulti(dlg, '90000');
    expect(await within(dlg).findByText('계산 보류')).toBeTruthy();
    expect(within(dlg).queryByTestId('plan-now')).toBeNull();
  });
});

// ── 이월 경로 전체 검증: 끊김·순환·중복 ID·미확인 근거는 보류, 무관한 경로는 막지 않는다 (합성 예시) ──
describe('구매 재원 이월 경로 검증', () => {
  const OLDER = {
    ...SOURCE, id: 9, start_date: '2026-11-10', end_date: '2026-12-09', rollover_source_id: null, rollover_next_period_id: 10,
    allocations: [{ ...SOURCE.allocations[0], id: 20, allocated: 100_000, recognized_expense: 80_000, remaining: 20_000,
      total_budget: 100_000, movements: [mv(5, 'allocation', 100_000), mv(6, 'carry_out', 20_000)] }],
  };
  // SOURCE 가 OLDER 로부터 20,000원을 받은 2단계 경로
  const SOURCE2 = {
    ...SOURCE, rollover_source_id: 9,
    allocations: [{ ...SOURCE.allocations[0], carry_in: 20_000, total_budget: 220_000, movements: [mv(3, 'allocation', 200_000), mv(7, 'carry_in', 20_000), mv(4, 'carry_out', 30_000)] }],
  };

  it('끝까지 확정된 2단계 이월은 계산한다', () => {
    expect(computePurchaseAllowance(input({ periods: [OLDER, SOURCE2, period()] })).status).toBe('ok');
  });
  it('중간 기간의 이월 출처 연결이 끊기면 보류한다', () => {
    expect(holdCodes(input({ periods: [{ ...SOURCE2, rollover_source_id: null }, period()] }))).toContain('carry_path_broken');
    expect(holdCodes(input({ periods: [SOURCE2, period()] }))).toContain('carry_path_broken');      // 이전 기간 자체가 목록에 없음
  });
  it('순환 경로는 보류한다', () => {
    const loopOlder = { ...OLDER, rollover_source_id: 11 };
    const a = { ...SOURCE2 };
    expect(holdCodes(input({ periods: [{ ...loopOlder, allocations: [{ ...OLDER.allocations[0], carry_in: 20_000 }] }, a, period()] }))).toContain('carry_path_cycle');
  });
  it('중복 ID 기간이 경로에 있으면 보류한다', () => {
    expect(holdCodes(input({ periods: [OLDER, { ...OLDER }, SOURCE2, period()] }))).toContain('carry_path_duplicate');
  });
  it('이전 단계의 carry_out 이 맞지 않으면 보류한다', () => {
    const bad = { ...OLDER, allocations: [{ ...OLDER.allocations[0], movements: [mv(5, 'allocation', 100_000), mv(6, 'carry_out', 10_000)] }] };
    expect(holdCodes(input({ periods: [bad, SOURCE2, period()] }))).toContain('carry_path_unverified');
  });
  it('다른 분류의 옛 이월 경로가 깨져 있어도 현재 분류 재원은 막지 않는다(D029)', () => {
    const otherCat = { ...OLDER, id: 8, allocations: [{ ...OLDER.allocations[0], id: 21, category_id: 2, carry_in: 5_000 }], rollover_source_id: 99 };
    expect(computePurchaseAllowance(input({ periods: [otherCat, SOURCE, period()] })).status).toBe('ok');
  });
  it('단일 목표와 복수 계획 공통 계산은 같은 보류 결과를 준다', () => {
    const i = input({ periods: [{ ...SOURCE2, rollover_source_id: null }, period()] });
    const { price: _p, ...rest } = i;
    void _p;
    expect(computeCurrentBasis(rest)).toEqual(computePurchaseAllowance(i));
  });
});

// ── 검수 수정: 원본 이월 0원 + 양수 정정으로 생긴 재원도 이월 경로 전체를 확인한다 (합성 예시) ───────────
describe('양수 정정 재원의 출처 경로 검증', () => {
  // 현재 기간: 새 배정 120,000 + 원본 이월 0 + 검증 대상 정정 +15,000, 순사용 50,000
  const a0 = alloc({ carry_in: 0, correction_total: 15_000, total_budget: 135_000, effective_carry_in: 15_000,
    remaining: 85_000, balance: 85_000, movements: [mv(1, 'allocation', 120_000), mv(10, 'usage', 30_000, 101), mv(11, 'usage', 20_000, 102)] });
  const evidence = { events: [ev({ applied_amount: 15_000, target_allocation_id: 40 })], complete: true };
  const run = (periods: unknown[]) => holdCodes(input({ periods, corrections: evidence } as Partial<AllowanceInput>));
  const SRC0 = { ...SOURCE, allocations: [{ ...SOURCE.allocations[0], movements: [mv(3, 'allocation', 200_000)] }] };   // 0원 마감

  it('0원 이월로 마감한 확정 원기간에서 온 검증된 양수 정정은 재원에 쓴다', () => {
    expect(run([SRC0, period({}, a0)])).toEqual([]);
  });
  it('출처 불명 수동 이월을 받은 원기간이면 정정 합계가 맞아도 재원으로 확정하지 않는다', () => {
    const manualCarry = { ...SRC0, rollover_source_id: null,
      allocations: [{ ...SRC0.allocations[0], carry_in: 20_000, total_budget: 220_000, movements: [mv(3, 'allocation', 200_000), mv(7, 'carry_in', 20_000)] }] };
    expect(run([manualCarry, period({}, a0)])).toContain('carry_path_broken');
  });
  it('원기간이 목록에 없거나 연결이 끊기면 보류한다', () => {
    expect(run([period({}, a0)])).toContain('correction_path_unverified');
    expect(run([{ ...SRC0, rollover_next_period_id: null }, period({}, a0)])).toContain('correction_path_unverified');
  });
  it('음수 정정이나 정정 없는 정상 0원 이월은 이 경로 확인에 걸리지 않는다', () => {
    const neg = alloc({ carry_in: 0, correction_total: -5_000, total_budget: 115_000, effective_carry_in: -5_000,
      remaining: 65_000, balance: 65_000, movements: [mv(1, 'allocation', 120_000), mv(10, 'usage', 30_000, 101), mv(11, 'usage', 20_000, 102)] });
    const negEvidence = { events: [ev({ applied_amount: -5_000, target_allocation_id: 40 })], complete: true };
    expect(holdCodes(input({ periods: [period({ rollover_source_id: null }, neg)], corrections: negEvidence } as Partial<AllowanceInput>))).not.toContain('correction_path_unverified');
    const zero = alloc({ carry_in: 0, correction_total: 0, total_budget: 120_000, effective_carry_in: 0,
      remaining: 70_000, balance: 70_000, movements: [mv(1, 'allocation', 120_000), mv(10, 'usage', 30_000, 101), mv(11, 'usage', 20_000, 102)] });
    expect(holdCodes(input({ periods: [period({ rollover_source_id: null }, zero)] }))).toEqual([]);
  });
});

describe('구매 목표 날짜 비우기 PATCH 계약', () => {
  async function openGoalDateEdit() {
    render(<PurchaseGoalsManager />);
    const goalRow = (await screen.findByText(GOALS[0].name)).closest('tr') as HTMLElement;
    fireEvent.click(within(goalRow).getByRole('button', { name: '편집' }));
    return screen.findByRole('dialog');
  }

  it('빈 목표일을 null로 보내고 재조회한 목록에서도 날짜가 비워진다', async () => {
    const cleared = { ...GOALS[0], target_date: null };
    m.getPurchaseGoals.mockResolvedValueOnce(GOALS).mockResolvedValue([cleared, ...GOALS.slice(1)]);
    m.updatePurchaseGoal.mockResolvedValue(cleared);
    const dlg = await openGoalDateEdit();
    fireEvent.change(within(dlg).getByLabelText('목표 구매일 (YYYY-MM-DD)'), { target: { value: '' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updatePurchaseGoal).toHaveBeenCalledWith(1, expect.objectContaining({
      target_date: null, name: GOALS[0].name, price: GOALS[0].price, status: GOALS[0].status,
    })));
    // Match the existing jsdom/Ant Design modal-closure assertion.
    await waitFor(() => {
      const current = screen.queryByRole('dialog');
      expect(current === null || current.className.includes('ant-zoom-leave')).toBe(true);
    });
    const goalRow = screen.getByText(GOALS[0].name).closest('tr') as HTMLElement;
    expect(within(goalRow).queryByText('2027-02-05')).toBeNull();
    expect(within(goalRow).getByText('-')).toBeTruthy();
    expect(m.getPurchaseGoals).toHaveBeenCalledTimes(2);
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
  });

  it('설정한 목표일은 문자열로 보내고 비우기와 구분한다', async () => {
    m.updatePurchaseGoal.mockResolvedValue({ ...GOALS[0], target_date: '2027-04-05' });
    const dlg = await openGoalDateEdit();
    fireEvent.change(within(dlg).getByLabelText('목표 구매일 (YYYY-MM-DD)'), { target: { value: '2027-04-05' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updatePurchaseGoal).toHaveBeenCalledWith(1, expect.objectContaining({ target_date: '2027-04-05' })));
  });

  it('날짜 삭제 요청이 실패하면 빈 입력과 모달을 유지하고 재조회하지 않는다', async () => {
    m.updatePurchaseGoal.mockRejectedValue(new Error('SECRET backend detail'));
    const dlg = await openGoalDateEdit();
    const input = within(dlg).getByLabelText('목표 구매일 (YYYY-MM-DD)') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    expect(await within(dlg).findByText(/저장하지 못했습니다/)).toBeTruthy();
    expect(input.value).toBe('');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(m.updatePurchaseGoal).toHaveBeenCalledWith(1, expect.objectContaining({ target_date: null }));
    expect(m.getPurchaseGoals).toHaveBeenCalledTimes(1);
    expect(m.createPurchaseGoal).not.toHaveBeenCalled();
    expect(screen.queryByText(/SECRET/)).toBeNull();
  });
});
