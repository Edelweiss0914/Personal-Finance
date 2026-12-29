const testEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getBudgetPeriods: vi.fn(),
  getCategories: vi.fn(),
  createBudgetPeriod: vi.fn(),
  deleteBudgetPeriod: vi.fn(),
  closeBudgetPeriod: vi.fn(),
  addAllocation: vi.fn(),
  updateAllocation: vi.fn(),
  deleteAllocation: vi.fn(),
  rolloverBudgetPeriod: vi.fn(),
  getBudgetCorrections: vi.fn(),
  recheckBudgetCorrections: vi.fn(),
  getUsageRecovery: vi.fn(),
  applyUsageRecovery: vi.fn(),
}));

import * as api from '../api';
import { ApiError } from '../api/client';
import { BudgetPeriodsManager } from '../components/manage/BudgetPeriodsManager';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 합성 예시다. 2026-12-10~2027-01-09 예산에 용돈 200,000원, 순사용 70,000원.
const CATS = [
  { id: 1, name: '용돈', kind: 'expense' },
  { id: 2, name: '식비', kind: 'expense' },
  { id: 3, name: '적금', kind: 'expense' },
];
function alloc(id: number, cat: number, allocated: number, policy: string, used: number, carryIn = 0) {
  const total = allocated + carryIn;
  return {
    id, category_id: cat, allocated, carry_in: carryIn, protection_policy: policy,
    total_budget: total, recognized_expense: used, remaining: Math.max(total - used, 0), overrun: Math.max(used - total, 0),
  };
}
const SOURCE = {
  id: 10, start_date: '2026-12-10', end_date: '2027-01-09', status: 'closed', stored_status: 'open', created_at: '',
  rollover_source_id: null, rollover_next_period_id: null, rollover_eligible: true, rollover_reason: null,
  allocations: [
    alloc(1, 1, 200_000, 'carryover', 70_000),
    alloc(2, 2, 100_000, 'spendable', 30_000),
    alloc(3, 3, 50_000, 'protected', 0),
  ],
};
const NEXT = {
  id: 11, start_date: '2027-01-10', end_date: '2027-02-09', status: 'open', stored_status: 'open', created_at: '',
  rollover_source_id: 10, rollover_next_period_id: null, rollover_eligible: false, rollover_reason: null,
  allocations: [
    alloc(4, 1, 200_000, 'carryover', 0, 130_000),
    alloc(5, 2, 100_000, 'spendable', 0),
    alloc(6, 3, 50_000, 'protected', 0),
  ],
};
const LINKED_SOURCE = { ...SOURCE, stored_status: 'closed', rollover_eligible: false, rollover_next_period_id: 11 };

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
  Object.values(m).forEach(f => f.mockReset());
  m.getCategories.mockResolvedValue(CATS);
  m.getBudgetPeriods.mockResolvedValue([SOURCE]);
  m.getBudgetCorrections.mockResolvedValue([]);
});
afterEach(cleanup);

async function openRolloverModal() {
  render(<BudgetPeriodsManager onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: /마감하고 다음 급여 예산 만들기/ }));
  return await screen.findByRole('dialog');
}
const onChanged = vi.fn();
// 블록 본문: mockReset()이 돌려주는 목 함수를 vitest가 정리 훅으로 다시 호출하지 않게 한다(던지는 목 시험용).
beforeEach(() => { onChanged.mockReset(); });

describe('BudgetPeriodsManager rollover (M3-1, synthetic)', () => {
  it('offers the rollover only for an eligible ended period and explains why not otherwise', async () => {
    m.getBudgetPeriods.mockResolvedValue([
      SOURCE,
      { ...SOURCE, id: 20, start_date: '2026-10-10', end_date: '2026-11-09', rollover_eligible: false, rollover_reason: '이미 마감 기록이 있어 새 연결을 만들 수 없습니다.' },
    ]);
    render(<BudgetPeriodsManager />);
    expect(await screen.findAllByRole('button', { name: /마감하고 다음 급여 예산 만들기/ })).toHaveLength(1);
    expect(screen.getByText(/이미 마감 기록이 있어 새 연결을 만들 수 없습니다/)).toBeTruthy();
  });

  it('prefills dates and shows new allocation and received carry-over separately before saving', async () => {
    const dlg = await openRolloverModal();
    expect(within(dlg).getByText(/2027-01-10 ~ 2027-02-09/)).toBeTruthy();
    const row = within(dlg).getByText('용돈').closest('[data-rollover-row]') as HTMLElement;
    expect(row.textContent).toContain('새 배정');
    expect(row.textContent).toContain('받은 이월 130,000원');
    expect(row.textContent).toContain('합계 330,000원');
    // 일반·보호 분류는 양수 잔액이 있어도 이월 0원
    const food = within(dlg).getByText('식비').closest('[data-rollover-row]') as HTMLElement;
    expect(food.textContent).toContain('받은 이월 0원');
    // 이월 대상 분류는 빼거나 정책을 바꿀 수 없다
    expect((within(row).getByRole('button', { name: '제거' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(food).getByRole('button', { name: '제거' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('sends one confirm with the expected carry and refreshes once on success', async () => {
    m.rolloverBudgetPeriod.mockResolvedValue({ source_period: LINKED_SOURCE, next_period: NEXT, replayed: false });
    m.getBudgetPeriods.mockResolvedValueOnce([SOURCE]).mockResolvedValue([LINKED_SOURCE, NEXT]);
    const dlg = await openRolloverModal();
    fireEvent.click(within(dlg).getByRole('button', { name: /확정/ }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.rolloverBudgetPeriod).toHaveBeenCalledTimes(1);
    const [id, body] = m.rolloverBudgetPeriod.mock.calls[0];
    expect(id).toBe(10);
    expect(body.start_date).toBe('2027-01-10');
    expect(body.end_date).toBe('2027-02-09');
    const pocket = body.allocations.find((a: { category_id: number }) => a.category_id === 1);
    expect(pocket).toMatchObject({ allocated: 200_000, protection_policy: 'carryover', expected_carry_in: 130_000 });
    expect(await screen.findByText(/다음 기간 연결됨/)).toBeTruthy();
  });

  it('keeps the modal and shows the server reason when saving fails; nothing is refreshed', async () => {
    m.rolloverBudgetPeriod.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '이미 다음 기간이 등록되어 있어 연결할 수 없습니다.' })));
    const dlg = await openRolloverModal();
    fireEvent.click(within(dlg).getByRole('button', { name: /확정/ }));
    expect(await screen.findByText(/이미 다음 기간이 등록되어 있어 연결할 수 없습니다/)).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getBudgetPeriods).toHaveBeenCalledTimes(1);
  });

  it('reports a refresh failure separately without sending the confirm again', async () => {
    m.rolloverBudgetPeriod.mockResolvedValue({ source_period: LINKED_SOURCE, next_period: NEXT, replayed: false });
    m.getBudgetPeriods.mockResolvedValueOnce([SOURCE]).mockRejectedValue(new Error('network'));
    const dlg = await openRolloverModal();
    fireEvent.click(within(dlg).getByRole('button', { name: /확정/ }));
    expect(await screen.findByText(/저장은 완료되었지만 목록을 새로 읽지 못했습니다/)).toBeTruthy();
    expect(m.rolloverBudgetPeriod).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('detail view splits 새 배정 from 받은 이월 and locks deletion of a confirmed link', async () => {
    m.getBudgetPeriods.mockResolvedValue([LINKED_SOURCE, NEXT]);
    render(<BudgetPeriodsManager />);
    expect(await screen.findByText(/이월 받음/)).toBeTruthy();
    const rows = await screen.findAllByRole('row');
    const nextRow = rows.find(r => r.textContent?.includes('2027-01-10')) as HTMLElement;
    expect((within(nextRow).getByRole('button', { name: '삭제' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(nextRow).getByRole('button', { name: /상세/ }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getAllByText('새 배정').length).toBeGreaterThan(0);
    expect(within(dlg).getAllByText('받은 이월').length).toBeGreaterThan(0);
    expect(within(dlg).getByText('130,000원')).toBeTruthy();
    expect(within(dlg).getAllByText('330,000원').length).toBeGreaterThan(0);
  });
});

// ───────── D028: 원본/정정/유효액·부족·이력·다시 확인 (가상 합성 예시) ─────────
// 12/10~1/9 용돈: 마감 당시 순사용 0원·보낸 이월 100,000원 → 정정 후 순사용 20,000원.
// 1/10~2/9 용돈: 새 배정 100,000 + 받은 이월(원본) 100,000 + 과거 정정 −20,000 = 유효 180,000.
function snap(over: Record<string, unknown> = {}) {
  return {
    source: 'close', allocated: 100_000, carry_in: 0, correction_total: 0, usage: 0, balance: 100_000,
    protection_policy: 'carryover', carry_out: 100_000, created_at: '2027-01-10T00:00:00Z', ...over,
  };
}
function calloc(id: number, cat: number, allocated: number, carryIn: number, j: number, used: number, extra: Record<string, unknown> = {}) {
  const total = allocated + carryIn + j;
  return {
    id, category_id: cat, allocated, carry_in: carryIn, protection_policy: 'carryover',
    correction_total: j, effective_carry_in: carryIn + j, total_budget: total, balance: total - used,
    recognized_expense: used, remaining: Math.max(total - used, 0), overrun: Math.max(used - total, 0),
    close_snapshot: null, held_correction_count: 0, movements: [], ...extra,
  };
}
const CLOSED_P = {
  id: 10, start_date: '2026-12-10', end_date: '2027-01-09', status: 'closed', stored_status: 'closed', created_at: '',
  rollover_source_id: null, rollover_next_period_id: 11, rollover_eligible: false, rollover_reason: null,
  allocations: [calloc(1, 1, 100_000, 0, 0, 20_000, { close_snapshot: snap() })],
};
const OPEN_P = {
  id: 11, start_date: '2027-01-10', end_date: '2027-02-09', status: 'open', stored_status: 'open', created_at: '',
  rollover_source_id: 10, rollover_next_period_id: null, rollover_eligible: false, rollover_reason: null,
  allocations: [calloc(4, 1, 100_000, 100_000, -20_000, 0)],
};
function cev(over: Record<string, unknown> = {}) {
  return {
    id: 1, operation_id: 1, operation: 'update', request_key: 'k-1', transaction_id: 7, period_id: 10, allocation_id: 1, category_id: 1,
    usage_before: 0, usage_after: 20_000, delta_usage: 20_000, status: 'applied', hold_reason: null, message: null,
    balance_at_close: 100_000, carry_out_at_close: 100_000, corrected_balance: 80_000, corrected_carry_out: 80_000,
    target_period_id: 11, target_allocation_id: 4, applied_amount: -20_000, resolved_at: null, resolved_by_event_id: null,
    created_at: '2027-01-12T03:00:00Z', ...over,
  };
}
const HELD = cev({
  id: 2, status: 'held', hold_reason: 'no_current_period', applied_amount: 0, target_period_id: null, target_allocation_id: null,
  message: '오늘 날짜가 속한 예산 기간이 없어 현재 기간에 반영하지 못했습니다. 거래는 저장되었습니다.',
});
const fmtN = (n: number) => `${n.toLocaleString('ko-KR')}원`;
void fmtN;

async function openDetail(startDate: string) {
  render(<BudgetPeriodsManager onChanged={onChanged} />);
  await waitFor(() => expect(screen.getAllByRole('row').some(r => r.textContent?.includes(startDate))).toBe(true));
  const row = screen.getAllByRole('row').find(r => r.textContent?.includes(startDate)) as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: /상세/ }));
  return await screen.findByRole('dialog');
}
const detailText = async (dlg: HTMLElement, id: number) => (await within(dlg).findByTestId(`alloc-detail-${id}`)).textContent ?? '';

describe('D028 예산 상세: 원본·정정·유효액·부족', () => {
  beforeEach(() => { m.getBudgetPeriods.mockResolvedValue([CLOSED_P, OPEN_P]); });

  it('받은 기간: 원본 이월 10만 / 과거 정정 −2만 / 유효 이월 8만 / 유효 예산 18만 / 남은 18만을 따로 보인다', async () => {
    const dlg = await openDetail('2027-01-10');
    const t = await detailText(dlg, 4);
    expect(t).toMatch(/받은 확정 이월\(원본\) 100,000원/);
    expect(t).toMatch(/과거 정정 반영 -20,000원/);
    expect(t).toMatch(/이월에서 남은 유효 재원 80,000원/);
    expect(t).toMatch(/유효 예산 180,000원/);
    expect(within(dlg).getAllByText('-20,000원').length).toBeGreaterThan(0);   // 정정 반영 열(부호 유지)
    expect(within(dlg).getAllByText('180,000원').length).toBeGreaterThan(0);
  });

  it('보낸 기간: 마감 당시(순사용 0원/보낸 이월 10만)와 정정 후(순사용 2만)를 함께 보인다', async () => {
    const dlg = await openDetail('2026-12-10');
    const t = await detailText(dlg, 1);
    expect(t).toMatch(/마감 당시 순사용 0원 \/ 보낸 이월 100,000원/);
    expect(t).toMatch(/정정 후 순사용 20,000원/);
  });

  it('baseline(정정 개시 기준)은 실제 마감 당시 자료라고 표시하지 않는다', async () => {
    const p = { ...CLOSED_P, allocations: [calloc(1, 1, 100_000, 0, 0, 20_000, { close_snapshot: snap({ source: 'baseline' }) })] };
    m.getBudgetPeriods.mockResolvedValue([p, OPEN_P]);
    const dlg = await openDetail('2026-12-10');
    const t = await detailText(dlg, 1);
    expect(t).toMatch(/정정 개시 기준/);
    expect(t).toMatch(/실제 마감 당시 자료가 아닙니다/);
    expect(t).not.toMatch(/마감 당시 순사용/);
  });

  it('부족은 남은 예산 0원과 분리해 보인다(초과 1만)', async () => {
    const over = { ...OPEN_P, allocations: [calloc(4, 1, 100_000, 100_000, -20_000, 190_000)] };
    m.getBudgetPeriods.mockResolvedValue([CLOSED_P, over]);
    const dlg = await openDetail('2027-01-10');
    const t = await detailText(dlg, 4);
    expect(t).toMatch(/부족 10,000원/);
    expect(t).toMatch(/남은 예산 0원/);
  });

  it('정정이 없는 배정은 정정 줄을 만들지 않고 기존 값 그대로', async () => {
    m.getBudgetPeriods.mockResolvedValue([{ ...OPEN_P, allocations: [calloc(4, 1, 100_000, 30_000, 0, 50_000)] }]);
    const dlg = await openDetail('2027-01-10');
    const t = await detailText(dlg, 4);
    expect(t).not.toMatch(/과거 정정 반영/);
    expect(t).toMatch(/유효 예산 130,000원/);
  });
});

describe('D028 예산 상세: 정정 이력 읽기', () => {
  beforeEach(() => { m.getBudgetPeriods.mockResolvedValue([CLOSED_P, OPEN_P]); });

  it('열면 이 기간의 이력을 한 번 읽어 원기간·분류·사유·반영 기간·전후 사용액을 보인다', async () => {
    m.getBudgetCorrections.mockResolvedValue([cev(), HELD]);
    const dlg = await openDetail('2026-12-10');
    const h = (await within(dlg).findByTestId('corr-history')).textContent ?? '';
    expect(m.getBudgetCorrections).toHaveBeenCalledTimes(1);
    expect(m.getBudgetCorrections).toHaveBeenCalledWith({ period_id: 10, limit: 200 });
    expect(h).toMatch(/거래 #7/);
    expect(h).toMatch(/2026-12-10 ~ 2027-01-09/);
    expect(h).toMatch(/용돈/);
    expect(h).toMatch(/순사용 0원 → 20,000원/);
    expect(h).toMatch(/2027-01-10 ~ 2027-02-09 기간에 -20,000원 반영/);
    expect(h).toMatch(/보류/);
    expect(h).toMatch(/오늘 날짜가 속한 예산 기간이 없어/);
  });

  it('이력이 정말 비어 있을 때만 이력 없음, 읽기 실패는 없음이 아니라 읽지 못함', async () => {
    m.getBudgetCorrections.mockResolvedValue([]);
    let dlg = await openDetail('2026-12-10');
    expect(await within(dlg).findByText(/정정 이력이 없습니다/)).toBeTruthy();
    cleanup();
    m.getBudgetCorrections.mockRejectedValue(new Error('down'));
    dlg = await openDetail('2026-12-10');
    expect(await within(dlg).findByText(/정정 이력을 읽지 못했습니다/)).toBeTruthy();
    expect(within(dlg).queryByText(/정정 이력이 없습니다/)).toBeNull();
  });

  it('한도(200건)만큼 받았으면 전체 이력이라고 하지 않고 일부만 표시라고 알린다', async () => {
    m.getBudgetCorrections.mockResolvedValue(Array.from({ length: 200 }, (_, i) => cev({ id: 1000 - i, transaction_id: 100 + i })));
    const dlg = await openDetail('2026-12-10');
    expect(await within(dlg).findByText(/최근 200건만 표시/)).toBeTruthy();
  });

  it('늦게 온 이전 기간의 이력은 지금 열린 기간에 섞이지 않는다', async () => {
    let release: (v: unknown) => void = () => {};
    m.getBudgetCorrections.mockImplementationOnce(() => new Promise(r => { release = r; }));
    let dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /Close|닫기/ }));   // 첫 기간의 이력이 아직 도착하기 전에 닫는다
    m.getBudgetCorrections.mockResolvedValue([cev({ id: 9, transaction_id: 99 })]);
    const rows = await screen.findAllByRole('row');
    fireEvent.click(within(rows.find(r => r.textContent?.includes('2027-01-10')) as HTMLElement).getByRole('button', { name: /상세/ }));
    expect(await screen.findByText(/거래 #99/)).toBeTruthy();
    release([cev({ id: 5, transaction_id: 55 })]);                              // 늦게 도착한 첫 기간의 이력
    await new Promise(r => setTimeout(r, 30));
    expect(screen.queryByText(/거래 #55/)).toBeNull();
    expect(screen.getByText(/거래 #99/)).toBeTruthy();
  });
});

describe('D028 예산 상세: 미반영 차액 다시 확인', () => {
  const heldPeriod = { ...CLOSED_P, allocations: [calloc(1, 1, 100_000, 0, 0, 20_000, { close_snapshot: snap(), held_correction_count: 1 })] };
  beforeEach(() => {
    m.getBudgetPeriods.mockResolvedValue([heldPeriod, OPEN_P]);
    m.getBudgetCorrections.mockResolvedValue([HELD]);
  });
  const recheckBtn = (dlg: HTMLElement) => within(dlg).getByRole('button', { name: /미반영 차액 다시 확인/ });

  it('보류가 없으면 버튼이 없고, 보류 건수가 있으면 안내와 함께 보인다', async () => {
    m.getBudgetPeriods.mockResolvedValue([CLOSED_P, OPEN_P]);
    m.getBudgetCorrections.mockResolvedValue([cev()]);
    let dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    expect(within(dlg).queryByRole('button', { name: /미반영 차액 다시 확인/ })).toBeNull();
    cleanup();
    m.getBudgetPeriods.mockResolvedValue([heldPeriod, OPEN_P]);
    m.getBudgetCorrections.mockResolvedValue([HELD]);
    dlg = await openDetail('2026-12-10');
    expect(await detailText(dlg, 1)).toMatch(/미반영 정정 1건/);
    expect(recheckBtn(dlg)).toBeTruthy();
  });

  it('한 번 누르면 요청 한 번, 결과(확인·반영·보류)를 보이고 목록을 다시 읽고 부모에 한 번 알린다', async () => {
    m.recheckBudgetCorrections.mockResolvedValue({ checked: 1, applied: 1, still_held: 0, events: [{ ...HELD, status: 'applied', applied_amount: -20_000, target_period_id: 11, target_allocation_id: 4, hold_reason: null, message: null }] });
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    const before = m.getBudgetPeriods.mock.calls.length;
    fireEvent.click(recheckBtn(dlg));
    const res = await within(dlg).findByTestId('recheck-result');
    expect(res.textContent).toMatch(/1건 확인 · 1건 반영 · 0건 보류/);
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
    expect(m.recheckBudgetCorrections).toHaveBeenCalledWith(null);
    await waitFor(() => expect(m.getBudgetPeriods.mock.calls.length).toBe(before + 1));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('처리 중 다시 눌러도 요청은 한 번뿐', async () => {
    let release: (v: unknown) => void = () => {};
    m.recheckBudgetCorrections.mockImplementation(() => new Promise(r => { release = r; }));
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    fireEvent.click(recheckBtn(dlg));
    fireEvent.click(recheckBtn(dlg));
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
    release({ checked: 1, applied: 0, still_held: 1, events: [HELD] });
    expect((await within(dlg).findByTestId('recheck-result')).textContent).toMatch(/1건 확인 · 0건 반영 · 1건 보류/);
  });

  it('여전히 보류면 사유를 보이고, 반복해서 누르면 새 요청이 다시 한 번 간다(서버가 한 번만 반영)', async () => {
    m.recheckBudgetCorrections.mockResolvedValue({ checked: 1, applied: 0, still_held: 1, events: [HELD] });
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    fireEvent.click(recheckBtn(dlg));
    expect((await within(dlg).findByTestId('recheck-result')).textContent).toMatch(/오늘 날짜가 속한 예산 기간이 없어/);
    // Result appears before reload releases the in-flight guard. Wait for readiness.
    await waitFor(() => expect(recheckBtn(dlg).classList.contains('ant-btn-loading')).toBe(false));
    fireEvent.click(recheckBtn(dlg));
    await waitFor(() => expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(2));
  });

  it('다시 확인이 실패하면 실패만 알리고 부모 알림·목록 갱신은 하지 않으며 다시 시도할 수 있다', async () => {
    m.recheckBudgetCorrections.mockRejectedValueOnce(new ApiError(500, 'boom')).mockResolvedValue({ checked: 0, applied: 0, still_held: 0, events: [] });
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    const before = m.getBudgetPeriods.mock.calls.length;
    fireEvent.click(recheckBtn(dlg));
    expect(await within(dlg).findByText(/다시 확인하지 못했습니다/)).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    expect(m.getBudgetPeriods.mock.calls.length).toBe(before);
    fireEvent.click(recheckBtn(dlg));
    await waitFor(() => expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(2));
  });

  it('다시 확인은 성공했는데 목록 재조회가 실패하면 성공 결과는 유지하고 재조회 실패만 따로 알린다', async () => {
    m.recheckBudgetCorrections.mockResolvedValue({ checked: 1, applied: 1, still_held: 0, events: [] });
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    m.getBudgetPeriods.mockRejectedValue(new Error('down'));
    fireEvent.click(recheckBtn(dlg));
    expect(await within(dlg).findByTestId('recheck-result')).toBeTruthy();
    expect(await screen.findByText(/처리됐으나 목록을 새로 읽지 못했습니다/)).toBeTruthy();
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  // ── D029: 응답 유실·후속 실패는 서버 상태에 대해 단정하지 않고, 서로 구분해 알린다 ──
  const OK_RESULT = { checked: 1, applied: 1, still_held: 0, events: [] as unknown[] };

  it('D029 응답을 받지 못하면 서버 처리 결과 미확인으로 안내하고 "반영 상태는 바뀌지 않았다"고 단정하지 않는다', async () => {
    m.recheckBudgetCorrections.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    fireEvent.click(recheckBtn(dlg));
    const msg = (await within(dlg).findByText(/다시 확인하지 못했습니다/)).textContent ?? '';
    expect(msg).toMatch(/서버가 이미 처리했을 수 있|처리 결과를 확인하지 못/);
    expect(msg).not.toMatch(/바뀌지 않았|변경되지 않았|반영되지 않았/);
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);          // 자동 재요청 없음
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('D029 서버가 오류 응답을 준 경우에도 서버 상태를 단정하지 않는다(서버가 준 사유는 그대로 보임)', async () => {
    m.recheckBudgetCorrections.mockRejectedValueOnce(new ApiError(500, JSON.stringify({ detail: '일시적인 서버 오류' })));
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    fireEvent.click(recheckBtn(dlg));
    const msg = (await within(dlg).findByText(/다시 확인하지 못했습니다/)).textContent ?? '';
    expect(msg).toMatch(/일시적인 서버 오류/);
    expect(msg).not.toMatch(/바뀌지 않았|변경되지 않았|반영되지 않았/);
  });

  it('D029 확인이 처리된 뒤 부모 알림이 동기로 실패해도 확정 결과를 유지하고 알림 실패만 따로 알린다(재요청 없음)', async () => {
    m.recheckBudgetCorrections.mockResolvedValue(OK_RESULT);
    onChanged.mockImplementation(() => { throw new Error('parent boom'); });
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    fireEvent.click(recheckBtn(dlg));
    expect((await within(dlg).findByTestId('recheck-result')).textContent).toMatch(/1건 확인 · 1건 반영 · 0건 보류/);
    expect(await screen.findByText(/다른 화면에 변경을 알리지 못했습니다/)).toBeTruthy();
    expect(screen.queryByText(/다시 확인하지 못했습니다/)).toBeNull();      // 저장·처리 실패로 바꾸지 않는다
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
    expect(within(dlg).getByTestId('recheck-result')).toBeTruthy();         // 현재 확정 결과 보존
  });

  it('D029 부모 알림이 비동기로 거절돼도 같은 방식으로 따로 알리고 재요청하지 않는다', async () => {
    m.recheckBudgetCorrections.mockResolvedValue(OK_RESULT);
    onChanged.mockImplementation(() => Promise.reject(new Error('parent async boom')));
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    fireEvent.click(recheckBtn(dlg));
    expect(await screen.findByText(/다른 화면에 변경을 알리지 못했습니다/)).toBeTruthy();
    expect(within(dlg).getByTestId('recheck-result').textContent).toMatch(/1건 반영/);
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
  });

  it('D029 확인 성공 뒤 목록 조회 실패와 알림 실패가 함께 나도 둘 다 알리고 확정 결과는 유지한다', async () => {
    m.recheckBudgetCorrections.mockResolvedValue(OK_RESULT);
    onChanged.mockImplementation(() => { throw new Error('parent boom'); });
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    m.getBudgetPeriods.mockRejectedValue(new Error('down'));
    fireEvent.click(recheckBtn(dlg));
    expect(await screen.findByText(/처리됐으나 목록을 새로 읽지 못했습니다/)).toBeTruthy();
    expect(await screen.findByText(/다른 화면에 변경을 알리지 못했습니다/)).toBeTruthy();
    expect(within(dlg).getByTestId('recheck-result')).toBeTruthy();
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
  });

  it('D029 확인 성공 뒤 이력 조회만 실패하면 이력 오류만 따로 보이고 결과·재요청 수는 그대로', async () => {
    m.recheckBudgetCorrections.mockResolvedValue(OK_RESULT);
    const dlg = await openDetail('2026-12-10');
    await within(dlg).findByTestId('corr-history');
    m.getBudgetCorrections.mockRejectedValue(new Error('down'));
    fireEvent.click(recheckBtn(dlg));
    expect(await within(dlg).findByText(/정정 이력을 읽지 못했습니다/)).toBeTruthy();
    expect(within(dlg).getByTestId('recheck-result').textContent).toMatch(/1건 반영/);
    expect(screen.queryByText(/다시 확인하지 못했습니다/)).toBeNull();
    expect(m.recheckBudgetCorrections).toHaveBeenCalledTimes(1);
  });
});

describe('D028 마감 미리 보기: 유효 잔여로 같은 산식', () => {
  it('정정 반영 후 유효 잔여를 받은 이월 미리 보기로 쓰고, 미반영 정정이 있으면 알린다', async () => {
    const src = { ...SOURCE, allocations: [{ ...calloc(1, 1, 200_000, 0, 5_000, 70_000), held_correction_count: 1 }] };
    m.getBudgetPeriods.mockResolvedValue([src]);
    const dlg = await openRolloverModal();
    const row = within(dlg).getByText('용돈').closest('[data-rollover-row]') as HTMLElement;
    expect(row.textContent).toContain('받은 이월 135,000원');
    expect(row.textContent).toMatch(/미반영 정정 1건/);
  });
});

// ───────── D028: 실제 api 모듈의 요청 계약(경로·쿼리·본문·204). fetch만 가짜 ─────────
describe('D028 API 요청 계약 (실제 api 모듈, fetch 가짜)', () => {
  type Api = typeof import('../api');
  let real: Api;
  let client: typeof import('../api/client');
  const fetchMock = vi.fn();
  beforeEach(async () => {
    real = await vi.importActual<Api>('../api');
    client = await vi.importActual<typeof import('../api/client')>('../api/client');
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const call = (i = 0) => ({ url: String(fetchMock.mock.calls[i][0]), init: fetchMock.mock.calls[i][1] as RequestInit });

  it('거래 추가·수정: request_key(와 expected_category_id)는 본문 필드', async () => {
    fetchMock.mockImplementation(async () => json({ id: 1 }, 201));
    await real.createTransaction({ kind: 'expense', amount: 100, occurred_on: '2027-01-11', account_id: 1, request_key: 'k1' });
    expect(call().url).toBe('/api/v1/transactions');
    expect(call().init.method).toBe('POST');
    expect(JSON.parse(call().init.body as string)).toMatchObject({ request_key: 'k1', amount: 100 });
    fetchMock.mockClear();
    await real.updateTransaction(5, { memo: 'x', category_id: 2, request_key: 'k2', expected_category_id: 3 });
    expect(call().url).toBe('/api/v1/transactions/5');
    expect(call().init.method).toBe('PATCH');
    expect(JSON.parse(call().init.body as string)).toEqual({ memo: 'x', category_id: 2, request_key: 'k2', expected_category_id: 3 });
  });

  it('거래 삭제: request_key는 쿼리, 204는 본문 없이 성공, 키가 없으면 쿼리도 없다', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
    await expect(real.deleteTransaction(5, 'k 3')).resolves.toBeUndefined();
    expect(call().url).toBe('/api/v1/transactions/5?request_key=k%203');
    expect(call().init.method).toBe('DELETE');
    fetchMock.mockClear();
    await real.deleteTransaction(6);
    expect(call().url).toBe('/api/v1/transactions/6');
  });

  it('usage 연결: 값과 request_key 모두 쿼리, 본문은 비어 있는 객체', async () => {
    fetchMock.mockImplementation(async () => json({ id: 1, budget_correction: null }, 201));
    await real.linkBudgetUsage(3, { allocation_id: 9, transaction_id: 7, amount: 20_000, request_key: 'k4' });
    const u = new URL(call().url, 'http://x');
    expect(u.pathname).toBe('/api/v1/budget-periods/3/usage');
    expect(Object.fromEntries(u.searchParams)).toEqual({ allocation_id: '9', transaction_id: '7', amount: '20000', request_key: 'k4' });
    expect(call().init.method).toBe('POST');
  });

  it('이력·영수증·다시 확인 요청 모양', async () => {
    fetchMock.mockImplementation(async () => json([]));
    await real.getBudgetCorrections({ period_id: 10, status: 'held', limit: 200 });
    expect(call().url).toBe('/api/v1/budget-periods/corrections?period_id=10&status=held&limit=200');
    fetchMock.mockClear();
    await real.getBudgetCorrections();
    expect(call().url).toBe('/api/v1/budget-periods/corrections');
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ operation_id: 1, events: [] }));
    await real.getBudgetCorrectionOperation('a b/c');
    expect(call().url).toBe('/api/v1/budget-periods/corrections/operations/a%20b%2Fc');
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => json({ checked: 0, applied: 0, still_held: 0, events: [] }));
    await real.recheckBudgetCorrections(null);
    expect(call().init.method).toBe('POST');
    expect(JSON.parse(call().init.body as string)).toEqual({ event_ids: null });
    fetchMock.mockClear();
    await real.recheckBudgetCorrections([4, 5]);
    expect(JSON.parse(call().init.body as string)).toEqual({ event_ids: [4, 5] });
  });

  it('D029 현재 기간 선택은 그대로(진행 중 정확히 1개), 기간 목록은 같은 한 번의 조회에서 함께 받는다', async () => {
    const open = (id: number) => ({ id, status: 'open', allocations: [] });
    const closed = (id: number) => ({ id, status: 'closed', allocations: [] });
    fetchMock.mockImplementation(async () => json([closed(1), open(2)]));
    await expect(real.getCurrentBudgetPeriod()).resolves.toMatchObject({ id: 2 });
    fetchMock.mockClear();
    const ctx = await real.getBudgetPeriodContext();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(call().url).toBe('/api/v1/budget-periods');
    expect(ctx.period).toMatchObject({ id: 2 });
    expect(ctx.periods.map(p => p.id)).toEqual([1, 2]);
    fetchMock.mockImplementation(async () => json([open(1), open(2)]));     // 진행 중이 둘이면 현재 기간 없음
    await expect(real.getCurrentBudgetPeriod()).resolves.toBeNull();
    expect((await real.getBudgetPeriodContext()).period).toBeNull();
    fetchMock.mockImplementation(async () => json([closed(1)]));
    expect((await real.getBudgetPeriodContext()).period).toBeNull();
  });

  it('날짜상 진행 중이어도 실제로 마감한 기간(stored_status closed)은 열린 현재 예산으로 쓰지 않는다', async () => {
    const closedByUser = { id: 1, status: 'open', stored_status: 'closed', allocations: [] };
    fetchMock.mockImplementation(async () => json([closedByUser]));
    await expect(real.getCurrentBudgetPeriod()).resolves.toBeNull();
    expect((await real.getBudgetPeriodContext()).period).toBeNull();
    fetchMock.mockImplementation(async () => json([closedByUser, { id: 2, status: 'open', stored_status: 'open', allocations: [] }]));
    await expect(real.getCurrentBudgetPeriod()).resolves.toMatchObject({ id: 2 });
  });

  it('새 요청 키는 1~100자 문자열이고 매번 다르다', () => {
    const a = client.newRequestKey(); const b = client.newRequestKey();
    expect(typeof a).toBe('string');
    expect(a.length).toBeGreaterThan(0); expect(a.length).toBeLessThanOrEqual(100);
    expect(a).not.toBe(b);
  });
});

// ── 미연결 거래 확인 → 예산에 연결 (합성 예시) ─────────────────────────────────────────────
describe('미연결 거래 확인 → 예산에 연결', () => {
  const CAND = {
    period_id: 10, period_note: null, has_close_evidence: false, limit: 100, offset: 0, next_offset: null,
    items: [
      { transaction_id: 501, occurred_on: '2026-12-15', amount: 12_000, category_id: 2, merchant: '가상식당', allocation_id: 2, state: 'linkable', reason: null },
      { transaction_id: 502, occurred_on: '2026-12-16', amount: 3_000, category_id: 2, merchant: null, allocation_id: 2, state: 'held', reason: '환불·취소가 연결된 거래라 환불 묶음을 확인하기 전에는 연결하지 않습니다.' },
    ],
  };

  it('lists linkable and held candidates with the reason, then links only the checked one and refreshes', async () => {
    m.getUsageRecovery.mockResolvedValue(CAND);
    m.applyUsageRecovery.mockResolvedValue({ period_id: 10, linked: [501], already_linked: [], corrections: [] });
    m.getBudgetPeriods.mockResolvedValueOnce([SOURCE]).mockResolvedValue([
      { ...SOURCE, allocations: [SOURCE.allocations[0], alloc(2, 2, 100_000, 'spendable', 42_000), SOURCE.allocations[2]] }]);
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    expect(await within(dlg).findByText(/가상식당/)).toBeTruthy();
    expect(within(dlg).getByText(/환불 묶음을 확인하기 전에는 연결하지 않습니다/)).toBeTruthy();
    expect(m.getUsageRecovery).toHaveBeenCalledWith(10, 0, 100);
    const boxes = within(dlg).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(boxes[1].disabled).toBe(true);               // 보류 거래는 선택 불가
    fireEvent.click(boxes[0]);
    fireEvent.click(within(dlg).getByRole('button', { name: /예산에 연결/ }));
    await waitFor(() => expect(m.applyUsageRecovery).toHaveBeenCalledTimes(1));
    expect(m.applyUsageRecovery.mock.calls[0][0]).toBe(10);
    expect(m.applyUsageRecovery.mock.calls[0][1]).toEqual([{ transaction_id: 501, amount: 12_000 }]);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(await within(dlg).findByText(/순사용 42,000원/)).toBeTruthy();   // 상세 화면 값 갱신
  });

  it('shows the server reason and does not refresh when the link is rejected', async () => {
    m.getUsageRecovery.mockResolvedValue(CAND);
    m.applyUsageRecovery.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '선택한 거래가 바뀌었거나 이 기간의 후보가 아닙니다. 목록을 새로 확인하세요.' })));
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    await within(dlg).findByText(/가상식당/);
    fireEvent.click((within(dlg).getAllByRole('checkbox') as HTMLInputElement[])[0]);
    fireEvent.click(within(dlg).getByRole('button', { name: /예산에 연결/ }));
    expect(await within(dlg).findByText(/목록을 새로 확인하세요/)).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

// ── 원지출·환불 묶음 복구 표시 (합성 예시) ───────────────────────────────────────────────
describe('원지출·환불 묶음 복구 화면', () => {
  const BUNDLE = {
    period_id: 10, period_note: null, has_close_evidence: false, limit: 100, offset: 0, next_offset: null,
    items: [
      { transaction_id: 601, occurred_on: '2026-12-12', amount: 12_000, category_id: 2, merchant: '가상식당', allocation_id: 2, state: 'linkable', reason: null, kind: 'expense', original_id: null, requires_transaction_id: null },
      { transaction_id: 602, occurred_on: '2026-12-20', amount: 5_000, category_id: 2, merchant: '가상식당', allocation_id: 2, state: 'linkable', reason: null, kind: 'refund', original_id: 601, requires_transaction_id: 601 },
      { transaction_id: 603, occurred_on: '2026-12-21', amount: 2_000, category_id: 2, merchant: '가상카페', allocation_id: 2, state: 'held', reason: '원거래 사용액이 이미 환불만큼 줄어 있어(옛 방식) 환불을 다시 빼지 않습니다.', kind: 'refund', original_id: 600, requires_transaction_id: null },
    ],
  };

  it('환불은 -금액과 원지출 동반 안내로 보이고, 환불을 고르면 원지출도 함께 선택돼 한 번에 전송된다. 보류 사유가 표시된다', async () => {
    m.getUsageRecovery.mockResolvedValue(BUNDLE);
    m.applyUsageRecovery.mockResolvedValue({ period_id: 10, linked: [601, 602], already_linked: [], corrections: [] });
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    expect(await within(dlg).findByText(/환불 · .*-5,000원/)).toBeTruthy();
    expect(within(dlg).getByText(/원지출 #601과 함께 연결됩니다/)).toBeTruthy();
    expect(within(dlg).getByText(/이미 환불만큼 줄어 있어/)).toBeTruthy();
    const boxes = within(dlg).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes[2].disabled).toBe(true);
    fireEvent.click(boxes[1]);                                  // 환불만 클릭
    expect((within(dlg).getAllByRole('checkbox') as HTMLInputElement[])[0].checked).toBe(true);
    fireEvent.click(within(dlg).getByRole('button', { name: /예산에 연결/ }));
    await waitFor(() => expect(m.applyUsageRecovery).toHaveBeenCalledTimes(1));
    expect(m.applyUsageRecovery.mock.calls[0][1]).toEqual([
      { transaction_id: 601, amount: 12_000 }, { transaction_id: 602, amount: 5_000 }]);
    // 원지출을 해제하면 딸린 환불도 해제된다
    fireEvent.click((within(dlg).getAllByRole('checkbox') as HTMLInputElement[])[0]);
    expect((within(dlg).getAllByRole('checkbox') as HTMLInputElement[])[1].checked).toBe(false);
  });
});

describe('복구 후보 목록: 다음 페이지·조회 실패 (합성 예시)', () => {
  it('후보가 한도를 넘으면 일부만 표시한다고 알리고, 조회 실패는 후보 없음이 아니라 읽지 못함으로 알린다', async () => {
    m.getUsageRecovery.mockResolvedValueOnce({
      period_id: 10, period_note: null, has_close_evidence: false, limit: 100, offset: 0, next_offset: 100,
      items: [{ transaction_id: 701, occurred_on: '2026-12-12', amount: 1_000, category_id: 2, merchant: '가상', allocation_id: 2, state: 'linkable', reason: null, kind: 'expense' }],
    });
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    expect(await within(dlg).findByText(/후보가 100건을 넘어 지금까지 1건만 표시했습니다/)).toBeTruthy();
    expect(within(dlg).getByRole('button', { name: /다음 후보 더 보기/ })).toBeTruthy();
    m.getUsageRecovery.mockRejectedValueOnce(new ApiError(500, 'down'));
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    expect(await within(dlg).findByText(/후보를 읽지 못했습니다. 후보가 없다는 뜻이 아닙니다/)).toBeTruthy();
    expect(within(dlg).queryByText(/연결이 필요한 거래가 없습니다/)).toBeNull();
  });
});

// ── 검수 수정: 복구 화면 페이지 이동·페이지 밖 묶음·50건 한도·정정 영수증 (합성 예시) ──────────────
describe('복구 화면 도달성과 저장 영수증', () => {
  const row = (id: number, over: Record<string, unknown> = {}) => ({
    transaction_id: id, occurred_on: '2026-12-12', amount: 1_000, category_id: 2, merchant: `가상${id}`,
    allocation_id: 2, state: 'linkable', reason: null, kind: 'expense', original_id: null, requires_transaction_id: null, ...over,
  });
  const page = (items: unknown[], next: number | null, offset = 0) => ({
    period_id: 10, period_note: null, has_close_evidence: false, limit: 100, offset, next_offset: next, items,
  });

  it('첫 100건 뒤 후보는 "다음 후보 더 보기"로 서버 next_offset을 따라가 이어 붙여 보이고 선택할 수 있다', async () => {
    m.getUsageRecovery.mockResolvedValueOnce(page([row(901)], 100)).mockResolvedValueOnce(page([row(902)], null, 100)).mockResolvedValue(page([row(902)], null));
    m.applyUsageRecovery.mockResolvedValue({ period_id: 10, linked: [902], already_linked: [], corrections: [] });
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    await within(dlg).findByText(/가상901/);
    fireEvent.click(within(dlg).getByRole('button', { name: /다음 후보 더 보기/ }));
    expect(await within(dlg).findByText(/가상902/)).toBeTruthy();
    expect(m.getUsageRecovery).toHaveBeenLastCalledWith(10, 100, 100);
    expect(within(dlg).getByText(/가상901/)).toBeTruthy();               // 앞 페이지도 그대로
    expect(within(dlg).queryByRole('button', { name: /다음 후보 더 보기/ })).toBeNull();
    const boxes = within(dlg).getAllByRole('checkbox') as HTMLInputElement[];
    fireEvent.click(boxes[1]);
    fireEvent.click(within(dlg).getByRole('button', { name: /예산에 연결/ }));
    await waitFor(() => expect(m.applyUsageRecovery).toHaveBeenCalledTimes(1));
    expect(m.applyUsageRecovery.mock.calls[0][1]).toEqual([{ transaction_id: 902, amount: 1_000 }]);
  });

  it('페이지 밖 원지출이 필요한 환불은 서버가 알려준 묶음(requires_items)을 같은 한 요청에 담는다', async () => {
    m.getUsageRecovery.mockResolvedValue(page([
      row(802, { kind: 'refund', amount: 5_000, original_id: 801, requires_transaction_id: 801,
        requires_items: [{ transaction_id: 801, amount: 12_000 }] })], null));
    m.applyUsageRecovery.mockResolvedValue({ period_id: 10, linked: [801, 802], already_linked: [], corrections: [] });
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    await within(dlg).findByText(/가상802/);
    fireEvent.click(within(dlg).getAllByRole('checkbox')[0]);
    fireEvent.click(within(dlg).getByRole('button', { name: /예산에 연결/ }));
    await waitFor(() => expect(m.applyUsageRecovery).toHaveBeenCalledTimes(1));
    expect(m.applyUsageRecovery.mock.calls[0][1]).toEqual([
      { transaction_id: 801, amount: 12_000 }, { transaction_id: 802, amount: 5_000 }]);   // 묶음 전체가 한 요청(순서 무관: 숫자 키 정렬)
  });

  it('한 묶음이 50건을 넘으면 쪼개 저장하지 않고 선택을 막고 이유를 알린다', async () => {
    const need = Array.from({ length: 50 }, (_, k) => ({ transaction_id: 2000 + k, amount: 1_000 }));
    m.getUsageRecovery.mockResolvedValue(page([row(990, { requires_items: need })], null));
    const dlg = await openDetail('2026-12-10');
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    await within(dlg).findByText(/가상990/);
    fireEvent.click(within(dlg).getAllByRole('checkbox')[0]);
    expect(await within(dlg).findByText(/한 번에 연결할 수 있는 건수는 50건입니다/)).toBeTruthy();
    expect((within(dlg).getByRole('button', { name: /예산에 연결/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(m.applyUsageRecovery).not.toHaveBeenCalled();
  });

  it('마감 기간 저장 뒤 정정 영수증의 보류를 "연결 완료"와 따로 알리고 정정 이력을 다시 읽는다', async () => {
    m.getUsageRecovery.mockResolvedValue(page([row(911)], null));
    m.applyUsageRecovery.mockResolvedValue({
      period_id: 10, linked: [911], already_linked: [], replayed: false,
      corrections: [{ events: [{ status: 'held', message: '보류' }] }] });
    const dlg = await openDetail('2026-12-10');
    const histCalls = () => m.getBudgetCorrections.mock.calls.length;
    fireEvent.click(within(dlg).getByRole('button', { name: /미연결 거래 확인/ }));
    await within(dlg).findByText(/가상911/);
    const before = histCalls();
    fireEvent.click(within(dlg).getAllByRole('checkbox')[0]);
    fireEvent.click(within(dlg).getByRole('button', { name: /예산에 연결/ }));
    expect(await within(dlg).findByText(/1건을 예산에 연결했습니다.*차액 1건은 현재 기간에 아직 반영되지 않고 보류/)).toBeTruthy();
    await waitFor(() => expect(histCalls()).toBeGreaterThan(before));
  });

  it('이월을 받은 기간도 자신이 끝났다면 다음 이월 버튼을 보여 준다(연속 이월)', async () => {
    const received = { ...NEXT, id: 11, start_date: '2026-12-10', end_date: '2027-01-09', status: 'closed', stored_status: 'open',
      rollover_source_id: 9, rollover_next_period_id: null, rollover_eligible: true, rollover_reason: null };
    m.getBudgetPeriods.mockResolvedValue([received]);
    render(<BudgetPeriodsManager />);
    expect(await screen.findByRole('button', { name: /마감하고 다음 급여 예산 만들기/ })).toBeTruthy();
  });

  it('다른 탭의 변경 신호(refreshSignal)로 이미 열린 예산 탭이 다시 읽고, 실패하면 저장 성공과 구분해 알린다', async () => {
    const { rerender } = render(<BudgetPeriodsManager refreshSignal={0} />);
    await screen.findByText(/2026-12-10/);
    const before = m.getBudgetPeriods.mock.calls.length;
    rerender(<BudgetPeriodsManager refreshSignal={1} />);
    await waitFor(() => expect(m.getBudgetPeriods.mock.calls.length).toBeGreaterThan(before));
    m.getBudgetPeriods.mockRejectedValue(new ApiError(500, 'down'));
    rerender(<BudgetPeriodsManager refreshSignal={2} />);
    expect(await screen.findByText(/다른 화면의 변경은 저장되었지만 예산 목록을 새로 읽지 못했습니다/)).toBeTruthy();
  });
});

describe('salary period follows Korea midnight', () => {
  const previousTz = testEnv.TZ;
  afterEach(() => {
    vi.useRealTimers();
    if (previousTz === undefined) delete testEnv.TZ; else testEnv.TZ = previousTz;
  });
  it.each([
    ['2027-01-09T14:59:59Z', '2026-12-10', '2027-01-09'],
    ['2027-01-09T15:00:00Z', '2027-01-10', '2027-02-09'],
  ])('%s selects %s through %s', async (instant, start, end) => {
    testEnv.TZ = 'America/Los_Angeles';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(instant));
    render(<BudgetPeriodsManager />);
    fireEvent.click(await screen.findByRole('button', { name: /이번 급여 기간 자동/ }));
    const dialog = await screen.findByRole('dialog');
    const inputs = within(dialog).getAllByPlaceholderText('YYYY-MM-DD') as HTMLInputElement[];
    expect(inputs.map(input => input.value)).toEqual([start, end]);
  });
});
