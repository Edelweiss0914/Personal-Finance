import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within, renderHook, act } from '@testing-library/react';

vi.mock('../api', () => ({
  getAccounts: vi.fn(),
  getCategories: vi.fn(),
  getAllTransactions: vi.fn(),
  getCurrentBudgetPeriod: vi.fn(),
  getBudgetPeriodContext: vi.fn(),
  getBudgetCorrections: vi.fn(),
  getPurposeFunds: vi.fn(),
  getObligations: vi.fn(),
  getCards: vi.fn(),
  getCardStatements: vi.fn(),
  getPaymentPlans: vi.fn(),
  getSubscriptions: vi.fn(),
  createSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  createPaymentPlan: vi.fn(),
  updatePaymentPlan: vi.fn(),
  deletePaymentPlan: vi.fn(),
  linkPaymentPlan: vi.fn(),
  unlinkPaymentPlan: vi.fn(),
}));

import * as api from '../api';
import { Dashboard } from '../components/Dashboard';
import { SubscriptionsManager } from '../components/manage/SubscriptionsManager';
import { useFinancialData } from '../hooks/useFinancialData';
import type { Account, Budget, CardSummary, FinancialState, PaymentPlanItem } from '../types/finance';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 가상 합성 예시. 기준일 2027-01-13, 급여 기간 2027-01-10 ~ 2027-02-09.
const PERIOD = {
  id: 1, start_date: '2027-01-10', end_date: '2027-02-09', status: 'open', created_at: '', allocations: [],
};

// D031: 포함 여부는 계좌 설정(include_in_spendable)에 저장된 값이다. 카드 계좌는 기본 제외.
function acct(id: string, name: string, balance: number | null, kind: Account['kind'] = 'checking', include: boolean = kind !== 'card'): Account {
  return { id, name, kind, balance, balanceAt: new Date('2027-01-13'), status: 'known', includeInSpendable: include };
}
// 필수 여부는 카테고리 설정(is_essential)에서 온 값이다.
const RENT_BUDGET: Budget = {
  id: 'b1', category: '필수 생활비', periodStart: new Date('2027-01-10'), periodEnd: new Date('2027-02-09'),
  targetAmount: 300_000, recognizedExpense: 100_000, remaining: 200_000, usageTransactionIds: ['t-card'], isEssential: true,
};
const CARD: CardSummary = {
  cardId: 'c1', name: '가상카드', settlementAccountId: 'a1', liabilityAccountId: 'a2', outstanding: 40_000,
  nextDueDate: '2027-01-25', unverifiedCount: 0, recheckCount: 0,
};
function plan(id: string, name: string, amount: number, dueDate: string | null, over: Partial<PaymentPlanItem> = {}): PaymentPlanItem {
  return { id, name, expectedAmount: amount, dueDate, state: dueDate ? 'upcoming' : 'undated', transactionId: null, refundCheckNeeded: false, ...over };
}
function stateOf(over: Partial<FinancialState> = {}): FinancialState {
  return {
    accounts: [acct('a1', '급여계좌', 1_000_000), acct('a2', '가상카드채무', -100_000, 'card')],
    purposeFunds: [{ id: 'f1', accountId: 'a1', purpose: '비상금', isProtected: true, amount: 200_000, status: 'known' }],
    transactions: [],
    budgets: [RENT_BUDGET],
    obligations: [],
    referenceDate: new Date('2027-01-13'),
    cards: [CARD],
    paymentPlans: [],
    coreLoad: 'ok',
    ...over,
  };
}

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
  m.getBudgetCorrections.mockResolvedValue([]);
  // 기본: 기간 목록은 현재 기간 하나(실제 api는 한 번의 기간 조회에서 둘을 함께 돌려준다). 이월 경로 시험은 이를 덮어쓴다.
  m.getBudgetPeriodContext.mockImplementation(async () => {
    const period = await (m.getCurrentBudgetPeriod as () => Promise<{ id: number } | null>)();
    return { period, periods: period ? [period] : [] };
  });
});
afterEach(cleanup);

function renderDash(s: FinancialState, period: typeof PERIOD | null = PERIOD) {
  const onReload = vi.fn();
  const view = render(<Dashboard state={s} currentPeriod={period as never} onReload={onReload} />);
  return { ...view, onReload, rerenderWith: (n: FinancialState) => view.rerender(<Dashboard state={n} currentPeriod={period as never} onReload={onReload} />) };
}
function check(label: string) { fireEvent.click(screen.getByLabelText(label)); }
function pick(label: string, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }
const headline = () => screen.getByTestId('spendable-headline');

describe('대시보드 자유 사용 가능액 (저장된 계좌·카테고리 설정 기준)', () => {
  it('포함 계좌 설정이 하나도 없으면 0원이 아니라 숫자 없이 이유와 할 일을 보여준다', () => {
    renderDash(stateOf({ accounts: [acct('a1', '급여계좌', 1_000_000, 'checking', false), acct('a2', '가상카드채무', -100_000, 'card')] }));
    expect(within(headline()).getByText('계산할 수 없음')).toBeTruthy();
    expect(within(headline()).getByText(/자유 사용 가능액에 포함/)).toBeTruthy();
    expect(within(headline()).queryByText(/\d원/)).toBeNull();
    expect(within(headline()).queryByText('잠정')).toBeNull();
  });

  it('매번 고르던 확인 범위 카드와 계좌·예산 선택 체크박스가 없다 (설정에서 저장한 값만 사용)', () => {
    renderDash(stateOf());
    expect(screen.queryByText('자유소비 가능액 확인 범위')).toBeNull();
    expect(screen.queryByLabelText('포함 계좌 급여계좌')).toBeNull();
    expect(screen.queryByLabelText('필수 예산 필수 생활비')).toBeNull();
  });

  it('저장된 설정만으로 50만 원 확정(잠정 표시 없음), 청구 미납은 추가 공제 0으로 표시', () => {
    renderDash(stateOf());
    // 보호자금(비상금 20만)이 등록돼 있고 필수예산도 지정돼 있으며 카드 연결도 맞으므로 모든 사유가 해소 → 확정
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    expect(within(headline()).queryByText('잠정')).toBeNull();
    const detail = screen.getByTestId('spendable-detail');
    expect(within(detail).getByText('카드 채무').closest('tr')?.textContent).toContain('100,000원');
    expect(within(detail).getByText(/남은 필수예산/).closest('tr')?.textContent).toContain('200,000원');
    expect(screen.getByText(/추가 공제 0원/)).toBeTruthy();
  });

  it('급여계좌(100만)+용돈계좌(15만)를 계좌명별 잔액과 합계로 보여주고 용돈계좌는 따로 공제하지 않는다', () => {
    renderDash(stateOf({ accounts: [acct('a1', '급여계좌', 1_000_000), acct('a3', '용돈계좌', 150_000, 'checking', true), acct('a2', '가상카드채무', -100_000, 'card')] }));
    const detail = screen.getByTestId('spendable-detail');
    expect(within(detail).getByText('포함 계좌 · 급여계좌').closest('tr')?.textContent).toContain('1,000,000원');
    expect(within(detail).getByText('포함 계좌 · 용돈계좌').closest('tr')?.textContent).toContain('150,000원');
    expect(within(detail).getByText('포함 계좌 잔액 합계').closest('tr')?.textContent).toContain('1,150,000원');
    expect(within(headline()).getByText('650,000원')).toBeTruthy();       // 115 − 20(보호) − 10(카드) − 20(필수예산 남은 몫)
    expect(within(detail).queryByText(/용돈.*공제/)).toBeNull();
  });

  it('카드 4만 원 납부 후(현금96·채무6)에도 50만 원이 그대로다', () => {
    const v = renderDash(stateOf());
    v.rerenderWith(stateOf({ accounts: [acct('a1', '급여계좌', 960_000), acct('a2', '가상카드채무', -60_000, 'card')] }));
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
  });

  it('월세 8만 = 수동 의무 = 납부 예정: 확인 전에는 잠정(안전 쪽 공제), 같은 건으로 확인하면 공제 8만 + 추가 예산 12만만', () => {
    renderDash(stateOf({
      obligations: [{ id: 'o1', description: '월세 의무', remainingAmount: 80_000, dueDate: null, accountId: 'a1', status: 'known' }],
      paymentPlans: [plan('p1', '월세 예정', 80_000, '2027-01-25')],
    }));
    expect(within(headline()).getByText('잠정')).toBeTruthy();             // 예정 확인 전
    expect(within(headline()).getByText('340,000원')).toBeTruthy();        // 의무 8만·예정 8만을 둘 다 임시 공제한 값
    pick('예정 확인 월세 예정', 'include');
    pick('같은 수동 의무 월세 예정', 'o1');
    pick('필수예산 안 월세 의무', 'b1');
    expect(within(headline()).getByText('500,000원')).toBeTruthy();        // 100 - 20 - 10 - 8(의무) - 12(예산 추가분)
    expect(within(headline()).queryByText('잠정')).toBeNull();
    const detail = screen.getByTestId('spendable-detail');
    expect(within(detail).getByText('수동 의무').closest('tr')?.textContent).toContain('80,000원');
    expect(within(detail).getByText(/남은 필수예산/).closest('tr')?.textContent).toContain('120,000원');
    expect(within(detail).getByText('납부 예정(M4)').closest('tr')?.textContent).toContain('0원');
  });

  it('조회 실패 뒤 이전 자료는 확정값처럼 보이지 않고 숫자 없이 이유', () => {
    const v = renderDash(stateOf());
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    v.rerenderWith(stateOf({ coreLoad: 'failed' }));
    expect(within(headline()).getByText('계산할 수 없음')).toBeTruthy();
    expect(within(headline()).getByText(/조회/)).toBeTruthy();
    expect(within(headline()).queryByText('500,000원')).toBeNull();
  });

  it('결과가 음수면 부족액으로 표시한다', () => {
    renderDash(stateOf({ accounts: [acct('a1', '급여계좌', 300_000), acct('a2', '가상카드채무', -100_000, 'card')] }));
    expect(within(headline()).getByText('부족액')).toBeTruthy();
    expect(within(headline()).getByText('200,000원')).toBeTruthy();
  });

  it('급여 기간이 없으면(없음·겹침) 숫자 없이 이유', () => {
    renderDash(stateOf(), null);
    expect(within(headline()).getByText('계산할 수 없음')).toBeTruthy();
    expect(within(headline()).getByText(/기간/)).toBeTruthy();
  });

  it('납부 예정이 새로 거래에 연결되면(M4 변경 후 갱신) 이중 공제 없이 결과가 바뀐다', () => {
    const before = stateOf({ paymentPlans: [plan('p1', '보험료 예정', 80_000, '2027-01-25')] });
    const v = renderDash(before);
    pick('예정 확인 보험료 예정', 'include');
    expect(within(headline()).getByText('420,000원')).toBeTruthy();
    expect(within(headline()).queryByText('잠정')).toBeNull();
    v.rerenderWith(stateOf({ paymentPlans: [plan('p1', '보험료 예정', 80_000, '2027-01-25', { state: 'linked', transactionId: 't-new' })] }));
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    expect(screen.queryByLabelText('예정 확인 보험료 예정')).toBeNull();
  });

  it('보호자금이 없으면 잠정 700,000원 + 미확인 1건과 사유, "없음 확인" 뒤에는 잠정 표시가 사라진다', () => {
    renderDash(stateOf({ purposeFunds: [] }));
    expect(within(headline()).getByText('잠정')).toBeTruthy();
    expect(within(headline()).getByText('700,000원')).toBeTruthy();
    expect(within(headline()).getByText(/미확인 항목 1건/)).toBeTruthy();
    expect(within(headline()).getByText(/보호자금 미등록/)).toBeTruthy();
    check('보호자금 없음 확인');
    expect(within(headline()).getByText('700,000원')).toBeTruthy();
    expect(within(headline()).queryByText('잠정')).toBeNull();
  });

  it('필수예산으로 지정한 카테고리가 없으면 잠정(필수예산 미지정), 카테고리 설정을 바꾸면 다시 계산되어 확정', () => {
    const v = renderDash(stateOf({ budgets: [{ ...RENT_BUDGET, isEssential: false }] }));
    expect(within(headline()).getByText('잠정')).toBeTruthy();
    expect(within(headline()).getByText('700,000원')).toBeTruthy();
    expect(within(headline()).getByText(/필수예산 미지정/)).toBeTruthy();
    v.rerenderWith(stateOf());   // 카테고리 설정에서 '필수예산'을 체크한 뒤 다시 불러온 상태
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    expect(within(headline()).queryByText('잠정')).toBeNull();
  });

  it('계좌 설정을 바꾸면(용돈계좌 포함 해제) 같은 화면의 결과가 다시 계산된다', () => {
    const both = [acct('a1', '급여계좌', 1_000_000), acct('a3', '용돈계좌', 150_000, 'checking', true), acct('a2', '가상카드채무', -100_000, 'card')];
    const v = renderDash(stateOf({ accounts: both }));
    expect(within(headline()).getByText('650,000원')).toBeTruthy();
    v.rerenderWith(stateOf({ accounts: [both[0], acct('a3', '용돈계좌', 150_000, 'checking', false), both[2]] }));
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    expect(screen.queryByText('포함 계좌 · 용돈계좌')).toBeNull();
  });

  it('StrictMode(고정 기준일)에서도 같은 결과와 항목 결정 동작', () => {
    const s = stateOf({ paymentPlans: [plan('p1', '보험료 예정', 80_000, '2027-01-25')] });
    render(<StrictMode><Dashboard state={s} currentPeriod={PERIOD as never} onReload={vi.fn()} /></StrictMode>);
    expect(within(headline()).getByText('잠정')).toBeTruthy();
    pick('예정 확인 보험료 예정', 'include');
    expect(within(headline()).getByText('420,000원')).toBeTruthy();
    expect(within(headline()).queryByText('잠정')).toBeNull();
  });

  it('카드 자료를 읽지 못하면 잠정(카드 채무는 계좌 잔액으로 계속 공제, 0원 확정 아님)', () => {
    renderDash(stateOf({ cards: null }));
    expect(within(headline()).getByText('잠정')).toBeTruthy();
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    expect(within(headline()).getByText(/카드 자료를 읽지 못/)).toBeTruthy();
  });
});

describe('조회 상태(useFinancialData)', () => {
  const ACC = [
    { id: 1, name: '급여계좌', kind: 'checking', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: 1_000_000, include_in_spendable: true },
  ];
  const PERIOD_API = {
    ...PERIOD,
    allocations: [{
      id: 7, category_id: 3, allocated: 300_000, carry_in: 0, protection_policy: 'spendable', total_budget: 300_000,
      recognized_expense: 100_000, remaining: 200_000, overrun: 0,
      movements: [
        { id: 1, kind: 'usage', amount: 100_000, note: null, transaction_id: 55 },
        { id: 2, kind: 'allocation', amount: 300_000, note: null, transaction_id: null },
      ],
    }],
  };
  const PLANS = { as_of: '2027-01-13', items: [{
    id: 9, name: '월세', expected_amount: 80_000, due_date: '2027-01-25', subscription_id: null, transaction_id: null,
    state: 'upcoming', refund_check_needed: false, transaction_date: null, transaction_amount: null,
    transaction_merchant: null, transaction_refunded_amount: null, created_at: '',
  }] };

  function happy() {
    m.getAccounts.mockResolvedValue(ACC);
    m.getCategories.mockResolvedValue([{ id: 3, name: '필수 생활비', kind: 'expense', active: true, is_essential: true }]);
    m.getAllTransactions.mockResolvedValue([]);
    m.getCurrentBudgetPeriod.mockResolvedValue(PERIOD_API);
    m.getPurposeFunds.mockResolvedValue([]);
    m.getObligations.mockResolvedValue([]);
    m.getCards.mockResolvedValue([{ id: 2, name: '카드', liability_account_id: 5, settlement_account_id: 1, payment_day: 25, active: true, created_at: '' }]);
    m.getCardStatements.mockResolvedValue([]);
    m.getPaymentPlans.mockResolvedValue(PLANS);
  }

  it('예산 사용 근거 거래 ID·남은 예산·카드 채무계좌·납부 예정을 화면 상태로 옮기고 coreLoad는 ok', async () => {
    happy();
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    const s = result.current.state;
    expect(s.coreLoad).toBe('ok');
    expect(s.budgets[0]).toMatchObject({ remaining: 200_000, usageTransactionIds: ['55'] });
    expect(s.cards?.[0].liabilityAccountId).toBe('5');
    expect(s.paymentPlans).toEqual([expect.objectContaining({ id: '9', expectedAmount: 80_000, dueDate: '2027-01-25', transactionId: null, state: 'upcoming' })]);
  });

  it('분류 이력: 이력 조회는 비활성 포함 opt-in이고, 비활성 분류의 ID·이름·필수 속성이 거래·예산에 남는다(미분류로 바뀌지 않는다)', async () => {
    happy();
    m.getCategories.mockResolvedValue([{ id: 3, name: '옛 필수 생활비', kind: 'expense', active: false, is_essential: true }]);
    m.getAllTransactions.mockResolvedValue([{
      id: 55, kind: 'expense', amount: 10_000, occurred_on: '2027-01-12', category_id: 3, merchant: '가상마트', memo: null,
      status: 'normal', original_id: null, created_at: '', ledger_entries: [{ account_id: 1, signed_amount: -10_000 }],
    }]);
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(m.getCategories).toHaveBeenCalledWith(undefined, { includeInactive: true });
    const s = result.current.state;
    expect(s.transactions[0]).toMatchObject({ category: '옛 필수 생활비', categoryId: 3 });
    expect(s.budgets[0]).toMatchObject({ category: '옛 필수 생활비', categoryId: 3, isEssential: true });
  });

  it('D031: 계좌의 include_in_spendable과 카테고리의 is_essential(예산 배정은 카테고리 기준)을 화면 상태로 옮긴다', async () => {
    happy();
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.state.accounts[0].includeInSpendable).toBe(true);
    expect(result.current.state.budgets[0]).toMatchObject({ categoryId: 3, isEssential: true });
  });

  it('D031: 설정 값이 false이거나(체크 안 함) 카테고리가 없으면 포함·필수로 보지 않는다', async () => {
    happy();
    m.getAccounts.mockResolvedValue([{ ...ACC[0], include_in_spendable: false }]);
    m.getCategories.mockResolvedValue([{ id: 3, name: '필수 생활비', kind: 'expense', active: true, is_essential: false }]);
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.state.accounts[0].includeInSpendable).toBe(false);
    expect(result.current.state.budgets[0].isEssential).toBe(false);
    cleanup();
    m.getCategories.mockResolvedValue([]);
    const again = renderHook(() => useFinancialData());
    await waitFor(() => expect(again.result.current.loading).toBe(false));
    expect(again.result.current.state.budgets[0].isEssential).toBe(false);
  });

  it('납부 예정 조회만 실패하면 빈 목록이 아니라 null(읽지 못함)', async () => {
    happy();
    m.getPaymentPlans.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.state.paymentPlans).toBeNull();
    expect(result.current.state.coreLoad).toBe('ok');
  });

  it('새로고침이 실패하면 이전 자료를 유지하되 coreLoad=failed로 표시하고, 성공하면 ok로 돌아온다', async () => {
    happy();
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    m.getAccounts.mockRejectedValueOnce(new Error('down'));
    await act(async () => { await result.current.reload(); });
    expect(result.current.error).toBeTruthy();
    expect(result.current.state.accounts).toHaveLength(1);
    expect(result.current.state.coreLoad).toBe('failed');
    await act(async () => { await result.current.reload(); });
    expect(result.current.state.coreLoad).toBe('ok');
  });

  it('늦게 끝난 이전 요청이 최신 결과를 덮어쓰지 않는다', async () => {
    happy();
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    let releaseOld: (v: unknown) => void = () => {};
    m.getAccounts.mockReturnValueOnce(new Promise(r => { releaseOld = r; }));
    let first: Promise<void> | void;
    act(() => { first = result.current.reload(); });
    m.getAccounts.mockResolvedValue([{ ...ACC[0], balance: 777 }]);
    await act(async () => { await result.current.reload(); });
    expect(result.current.state.accounts[0].balance).toBe(777);
    await act(async () => { releaseOld([{ ...ACC[0], balance: 1 }]); await first; });
    expect(result.current.state.accounts[0].balance).toBe(777);
  });
});

describe('M4 변경 후 대시보드 갱신(합성 통합)', () => {
  it('납부 예정을 거래에 연결하면 같은 화면의 자유소비 가능액이 다시 계산된다', async () => {
    let linked = false;
    m.getAccounts.mockResolvedValue([
      { id: 1, name: '급여계좌', kind: 'checking', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: 1_000_000, include_in_spendable: true },
      { id: 2, name: '카드채무', kind: 'card', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: -100_000, include_in_spendable: false },
    ]);
    m.getCategories.mockResolvedValue([{ id: 3, name: '필수 생활비', kind: 'expense', active: true, is_essential: true }]);
    m.getAllTransactions.mockResolvedValue([{
      id: 70, kind: 'expense', amount: 80_000, occurred_on: '2027-01-20', category_id: null, merchant: '보험사', memo: null,
      status: 'normal', original_id: null, created_at: '', ledger_entries: [{ account_id: 1, signed_amount: -80_000 }],
    }]);
    m.getCurrentBudgetPeriod.mockResolvedValue({
      ...PERIOD,
      allocations: [{ id: 7, category_id: 3, allocated: 300_000, carry_in: 0, protection_policy: 'spendable', total_budget: 300_000, recognized_expense: 100_000, remaining: 200_000, overrun: 0, movements: [] }],
    });
    m.getPurposeFunds.mockResolvedValue([{ id: 1, account_id: 1, purpose: '비상금', is_protected: true, amount: 200_000, active: true, created_at: '' }]);
    m.getObligations.mockResolvedValue([]);
    m.getCards.mockResolvedValue([{ id: 2, name: '카드', liability_account_id: 2, settlement_account_id: 1, payment_day: 25, active: true, created_at: '' }]);
    m.getCardStatements.mockResolvedValue([]);
    m.getSubscriptions.mockResolvedValue([]);
    const item = () => ({
      id: 9, name: '보험료 예정', expected_amount: 80_000, due_date: '2027-01-25', subscription_id: null,
      transaction_id: linked ? 70 : null, state: linked ? 'linked' : 'upcoming', refund_check_needed: false,
      transaction_date: linked ? '2027-01-20' : null, transaction_amount: linked ? 80_000 : null,
      transaction_merchant: linked ? '보험사' : null, transaction_refunded_amount: null, created_at: '',
    });
    m.getPaymentPlans.mockImplementation(async () => ({ as_of: '2027-01-13', items: [item()] }));
    m.linkPaymentPlan.mockImplementation(async () => { linked = true; return item(); });

    function Harness() {
      const { state, reload, currentPeriod } = useFinancialData();
      return (
        <>
          <Dashboard state={state} currentPeriod={currentPeriod} onReload={reload} />
          <SubscriptionsManager onChanged={reload} />
        </>
      );
    }
    render(<Harness />);
    // D031: 포함 계좌·필수예산은 서버에 저장된 설정(include_in_spendable / is_essential)에서 온다 — 화면에서 고르지 않는다.
    await screen.findByLabelText('예정 확인 보험료 예정');
    pick('예정 확인 보험료 예정', 'include');
    expect(within(headline()).getByText('420,000원')).toBeTruthy();

    const managerRow = (await screen.findAllByText('보험료 예정')).map(e => e.closest('tr')).find(r => r && within(r).queryByText('거래 연결'))!;
    fireEvent.click(within(managerRow as HTMLElement).getByText('거래 연결'));
    const pickBtn = await screen.findByText('선택');
    fireEvent.click(pickBtn);
    await waitFor(() => expect(m.linkPaymentPlan).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(headline()).getByText('500,000원')).toBeTruthy());
    expect(screen.queryByLabelText('예정 확인 보험료 예정')).toBeNull();
  });
});

// ── D026 재현: '이번 기간' 카드가 기간이 바뀔 때 같은 기간을 가리키는가 (모두 가상 합성 예시) ──
// 1기간 2027-01-10~02-09: 수입 100,000·지출 6,000 / 2기간 02-10~03-09: 수입 200,000·지출 12,000·연결 환불 3,000.
// 정상 기대(2기간): 수입 200,000원, 순소비 9,000원, 상세 '실제 지출 12,000원 · 받은 환불 3,000원'.
describe('D026 기간 표시 재현(이번 기간 카드)', () => {
  const PERIOD_1 = { ...PERIOD, id: 1, start_date: '2027-01-10', end_date: '2027-02-09' };
  const PERIOD_2 = { ...PERIOD, id: 2, start_date: '2027-02-10', end_date: '2027-03-09' };
  const tx = (id: string, type: 'income' | 'expense', date: string, amount: number, over: Record<string, unknown> = {}) =>
    ({ id, date: new Date(date), type, amount, category: '가상', accountId: 'a1', ...over }) as FinancialState['transactions'][number];
  const TXS = [
    tx('i1', 'income', '2027-01-15', 100_000, { periodAmount: 100_000 }),
    tx('e1', 'expense', '2027-01-20', 6_000, { periodAmount: 6_000, netAmount: 6_000 }),
    tx('i2', 'income', '2027-02-15', 200_000, { periodAmount: 200_000 }),
    tx('e2', 'expense', '2027-02-20', 12_000, { periodAmount: 12_000, netAmount: 9_000 }),
    tx('r2', 'expense', '2027-02-25', 3_000, { periodAmount: -3_000, isRefundRow: true }),
  ];
  const view = (txs = TXS) => stateOf({ transactions: txs });
  const card = () => screen.queryByText('이번 기간')?.closest('.ant-card') as HTMLElement | null;
  const rowText = (label: string) => (card() ? within(card()!).queryByText(label)?.closest('tr')?.textContent ?? null : null);
  const incomeRow = () => rowText('수입');
  const netRow = () => rowText('순소비 (환불 반영)');

  it('changing only the start boundary recomputes income and net spending', () => {
    const state = view();
    const v = renderDash(state, PERIOD_2);
    v.rerender(<Dashboard state={state} currentPeriod={{ ...PERIOD_2, start_date: PERIOD_1.start_date } as never} onReload={vi.fn()} />);
    expect(incomeRow()).toContain('300,000');
    expect(netRow()).toContain('15,000');
  });

  it('changing only the end boundary excludes later expenses and refunds', () => {
    const state = view();
    const v = renderDash(state, PERIOD_2);
    v.rerender(<Dashboard state={state} currentPeriod={{ ...PERIOD_2, end_date: '2027-02-19' } as never} onReload={vi.fn()} />);
    expect(incomeRow()).toContain('200,000');
    expect(netRow()).toContain('0');
    expect(netRow()).not.toContain('9,000');
    expect(netRow()).not.toContain('12,000');
  });

  function switchSameArray() {
    const s = view();
    const v = renderDash(s, PERIOD_1);
    const onReload = vi.fn();
    v.rerender(<Dashboard state={s} currentPeriod={PERIOD_2 as never} onReload={onReload} />);   // 같은 거래 배열, 기간만 변경
  }
  function switchWithNewArray() {
    const v = renderDash(view(), PERIOD_1);
    const onReload = vi.fn();
    v.rerender(<Dashboard state={view([...TXS])} currentPeriod={PERIOD_2 as never} onReload={onReload} />);   // 일반 재조회처럼 배열도 새로
  }

  it('대조군: 1기간을 처음 그리면 수입 100,000원·순소비 6,000원 (카드 요소 존재 확인 포함)', () => {
    renderDash(view(), PERIOD_1);
    expect(incomeRow()).toContain('100,000원');
    expect(netRow()).toContain('6,000원');
  });

  it('대조군: 2기간을 처음 그리면 수입 200,000원·순소비 9,000원·상세 12,000/3,000원', () => {
    renderDash(view(), PERIOD_2);
    expect(incomeRow()).toContain('200,000원');
    expect(netRow()).toContain('9,000원');
    expect(netRow()).toContain('실제 지출 12,000원 · 받은 환불 3,000원');
  });

  it('일반 재조회(거래 배열도 새로 만듦)로 기간이 바뀌면 2기간 값이 모두 맞다', () => {
    switchWithNewArray();
    expect(incomeRow()).toContain('200,000원');
    expect(netRow()).toContain('9,000원');
    expect(netRow()).toContain('실제 지출 12,000원 · 받은 환불 3,000원');
  });

  it('현재 화면 흐름: useFinancialData 재조회(API가 같은 거래를 돌려줘도 새 배열)로 기간이 바뀌면 2기간 값이 맞다', async () => {
    let period: typeof PERIOD_1 = PERIOD_1;
    const apiTx = (id: number, kind: string, on: string, amount: number, over: Record<string, unknown> = {}) => ({
      id, kind, amount, occurred_on: on, category_id: null, merchant: '가상', memo: null, status: 'normal', original_id: null,
      created_at: '', ledger_entries: [{ account_id: 1, signed_amount: kind === 'income' ? amount : -amount }], ...over,
    });
    m.getAccounts.mockResolvedValue([{ id: 1, name: '급여계좌', kind: 'checking', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: 1_000_000 }]);
    m.getCategories.mockResolvedValue([]);
    m.getAllTransactions.mockImplementation(async () => [
      apiTx(1, 'income', '2027-01-15', 100_000, { period_amount: 100_000, net_amount: 100_000 }),
      apiTx(2, 'expense', '2027-01-20', 6_000, { period_amount: 6_000, net_amount: 6_000 }),
      apiTx(3, 'income', '2027-02-15', 200_000, { period_amount: 200_000, net_amount: 200_000 }),
      apiTx(4, 'expense', '2027-02-20', 12_000, { period_amount: 12_000, net_amount: 9_000 }),
      apiTx(5, 'expense', '2027-02-25', 3_000, { period_amount: -3_000, original_id: 4 }),
    ]);
    m.getCurrentBudgetPeriod.mockImplementation(async () => period);
    m.getPurposeFunds.mockResolvedValue([]);
    m.getObligations.mockResolvedValue([]);
    m.getCards.mockResolvedValue([]);
    m.getCardStatements.mockResolvedValue([]);
    m.getPaymentPlans.mockResolvedValue({ as_of: '2027-01-13', items: [] });
    function Harness() {
      const { state, reload, currentPeriod } = useFinancialData();
      return (<><Dashboard state={state} currentPeriod={currentPeriod} onReload={reload} /><button onClick={() => { void reload(); }}>재조회</button></>);
    }
    render(<Harness />);
    await waitFor(() => expect(incomeRow()).toContain('100,000원'));
    expect(netRow()).toContain('6,000원');
    period = PERIOD_2;
    fireEvent.click(screen.getByText('재조회'));
    await waitFor(() => expect(incomeRow()).toContain('200,000원'));
    expect(netRow()).toContain('9,000원');
    expect(netRow()).toContain('실제 지출 12,000원 · 받은 환불 3,000원');
  });

  // 같은 거래 배열을 둔 채 기간만 바뀐 조건. 일반 화면 흐름은 항상 새 배열을 만들므로(위 테스트) 일반 사용자 동작 재현으로 보고하지 않는다.
  it('기간만 교체(같은 거래 배열): 수입이 2기간 값 200,000원이어야 한다', () => {
    switchSameArray();
    expect(incomeRow() ?? '').toContain('200,000원');
  });

  it('기간만 교체(같은 거래 배열): 순소비가 2기간 값 9,000원이어야 한다', () => {
    switchSameArray();
    expect(netRow() ?? '').toContain('9,000원');
  });

  it('기간만 교체(같은 거래 배열): 환불 상세는 2기간 값 12,000원/3,000원을 가리킨다', () => {
    switchSameArray();
    expect(netRow()).toContain('실제 지출 12,000원 · 받은 환불 3,000원');
  });
});

// ── D028: 마감 뒤 정정 반영분이 대시보드·M5에 한 번만 보이는지 (가상 합성 예시) ──────────
// 필수 생활비: 새 배정 300,000 + 과거 정정 −20,000 = 유효 예산 280,000, 사용 100,000 → 남은 180,000.
describe('D028 대시보드: 정정 반영 예산 표시와 M5', () => {
  const CORR: Budget = {
    ...RENT_BUDGET, targetAmount: 280_000, remaining: 180_000, allocated: 300_000, carryIn: 0,
    correctionTotal: -20_000, balance: 180_000, overrun: 0, heldCorrections: 0,
  };
  const budgetRow = (name: string) => screen.getByText(name, { selector: 'td' }).closest('tr') as HTMLElement;

  it('분류별 소비 표: 유효 예산과 원본·정정을 함께 보이고, 부족은 남은 예산 0원과 분리', () => {
    const over: Budget = { ...CORR, id: 'b2', category: '식비', targetAmount: 100_000, recognizedExpense: 110_000, remaining: 0, balance: -10_000, overrun: 10_000, correctionTotal: 0, allocated: 100_000 };
    renderDash(stateOf({ budgets: [CORR, over] }));
    const row = budgetRow('필수 생활비').textContent ?? '';
    expect(row).toContain('280,000원');
    expect(row).toMatch(/원본 300,000원 · 정정 -20,000원/);
    expect(row).toContain('180,000원');
    const row2 = budgetRow('식비').textContent ?? '';
    expect(row2).toContain('10,000원');       // 부족(초과)
    expect(row2).not.toMatch(/정정/);          // 정정 0원이면 정정 줄을 만들지 않는다
  });

  it('M5: 정정이 반영된 필수예산 남은액 18만을 한 번만 확보하고 현금·카드채무·보호자금은 그대로', () => {
    renderDash(stateOf({ budgets: [CORR] }));
    expect(within(headline()).getByText('520,000원')).toBeTruthy();       // 100 − 20 − 10 − 18(남은 필수예산)
    expect(within(headline()).queryByText('잠정')).toBeNull();
    const detail = screen.getByTestId('spendable-detail');
    // D031: 합계 줄 이름이 '포함 현금 잔액' → '포함 계좌 잔액 합계'로 바뀌었다(계좌별 잔액 줄 + 합계).
    expect(within(detail).getByText('포함 계좌 잔액 합계').closest('tr')?.textContent).toContain('1,000,000원');
    expect(within(detail).getByText('카드 채무').closest('tr')?.textContent).toContain('100,000원');
    expect(within(detail).getByText('보호 자금').closest('tr')?.textContent).toContain('200,000원');
    expect(within(detail).getByText(/남은 필수예산/).closest('tr')?.textContent).toContain('180,000원');
    expect(within(detail).getByText(/정정 반영 -20,000원.*이미 포함/)).toBeTruthy();
  });

  it('M5: 필수예산에 미반영 정정이 있으면 잠정 표시·건수·이유와 함께 반영된 남은액으로 계산, 필수가 아닌 예산의 보류는 영향 없음', () => {
    const other: Budget = { ...RENT_BUDGET, id: 'b9', category: '취미', heldCorrections: 4, isEssential: false };
    const v = renderDash(stateOf({ budgets: [{ ...CORR, heldCorrections: 1 }, other] }));
    expect(within(headline()).getByText('잠정')).toBeTruthy();
    expect(within(headline()).getByText('520,000원')).toBeTruthy();
    expect(within(headline()).getByText(/미확인 항목 1건/)).toBeTruthy();
    expect(within(screen.getByTestId('spendable-detail')).getAllByText(/필수 생활비.*미반영 정정 1건|미반영 정정 1건.*필수 생활비/).length).toBeGreaterThan(0);
    expect(within(screen.getByTestId('spendable-detail')).queryByText(/취미.*미반영 정정/)).toBeNull();
    // 다시 확인해 정정이 반영되면(보류 0건) 잠정 표시가 없어지고 같은 숫자가 확정으로 남는다
    v.rerenderWith(stateOf({ budgets: [{ ...CORR, heldCorrections: 0 }, other] }));
    expect(within(headline()).queryByText('잠정')).toBeNull();
    expect(within(headline()).getByText('520,000원')).toBeTruthy();
  });

  it('확인할 정보: 미반영 정정(건수)과 보류 여부를 읽지 못한 예산을 따로 알린다', () => {
    renderDash(stateOf({ budgets: [{ ...CORR, heldCorrections: 2 }, { ...RENT_BUDGET, id: 'b3', category: '교통', heldCorrections: null }] }));
    expect(screen.getByText(/필수 생활비: 마감 기간 거래 정정 2건이 아직 예산에 반영되지 않았습니다/)).toBeTruthy();
    expect(screen.getByText(/교통: 미반영 정정 여부를 확인하지 못했습니다/)).toBeTruthy();
  });
});

describe('D028 조회 상태(useFinancialData): 정정 필드와 보류 조회', () => {
  const PERIOD_J = {
    ...PERIOD,
    allocations: [{
      id: 7, category_id: 3, allocated: 300_000, carry_in: 0, protection_policy: 'spendable', total_budget: 280_000,
      recognized_expense: 100_000, remaining: 180_000, overrun: 0, correction_total: -20_000, effective_carry_in: -20_000,
      balance: 180_000, close_snapshot: null, held_correction_count: 0,
      movements: [{ id: 1, kind: 'usage', amount: 100_000, note: null, transaction_id: 55 }],
    }],
  };
  const heldEv = (id: number, category_id: number, period_id = 1) => ({
    id, operation_id: id, operation: 'update', request_key: null, transaction_id: id, period_id, allocation_id: 70 + id, category_id,
    usage_before: 0, usage_after: 1, delta_usage: 1, status: 'held', hold_reason: 'no_link', message: '보류', balance_at_close: null,
    carry_out_at_close: null, corrected_balance: null, corrected_carry_out: null, target_period_id: null, target_allocation_id: null,
    applied_amount: 0, resolved_at: null, resolved_by_event_id: null, created_at: '',
  });
  function happy() {
    m.getAccounts.mockResolvedValue([{ id: 1, name: '급여계좌', kind: 'checking', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: 1_000_000 }]);
    m.getCategories.mockResolvedValue([{ id: 3, name: '필수 생활비', kind: 'expense', active: true }]);
    m.getAllTransactions.mockResolvedValue([]);
    m.getCurrentBudgetPeriod.mockResolvedValue(PERIOD_J);
    m.getPurposeFunds.mockResolvedValue([]);
    m.getObligations.mockResolvedValue([]);
    m.getCards.mockResolvedValue([]);
    m.getCardStatements.mockResolvedValue([]);
    m.getPaymentPlans.mockResolvedValue({ as_of: '2027-01-13', items: [] });
  }
  const load = async () => {
    const { result } = renderHook(() => useFinancialData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    return result.current.state;
  };

  it('서버의 유효 예산·정정·잔액·부족을 부호 그대로 화면 상태로 옮기고 보류 목록을 한 번 읽는다', async () => {
    happy();
    const s = await load();
    expect(s.budgets[0]).toMatchObject({
      targetAmount: 280_000, allocated: 300_000, carryIn: 0, correctionTotal: -20_000, balance: 180_000,
      remaining: 180_000, overrun: 0, recognizedExpense: 100_000, heldCorrections: 0,
    });
    expect(m.getBudgetCorrections).toHaveBeenCalledTimes(1);
    expect(m.getBudgetCorrections).toHaveBeenCalledWith({ status: 'held', limit: 1000 });
  });

  it('같은 분류의 미해결 보류만 센다(다른 분류 보류는 이 예산에 붙이지 않는다)', async () => {
    happy();
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3), heldEv(2, 3), heldEv(3, 99)]);
    path({ 1: null, 2: 1 }, 3, 2);
    const s = await load();
    expect(s.budgets[0].heldCorrections).toBe(2);
  });

  // ── D029: M5 보류는 이 예산으로 이어지는 확정 이월 경로의 같은 분류 보류만 센다 ──
  // 가상 경로: 기간1(마감) → 기간2(마감) → 기간3(진행 중, 분류3). 기간90은 이어지지 않은 옛 마감 기간.
  function path(sources: Record<number, number | null | undefined>, currentId: number, currentSource: number | null | undefined, extra: number[] = []) {
    const closed = Object.entries(sources).map(([id, src]) => ({
      ...PERIOD, id: Number(id), status: 'closed', rollover_source_id: src, allocations: [],
    }));
    const current = { ...PERIOD_J, id: currentId, rollover_source_id: currentSource };
    const stray = extra.map(id => ({ ...PERIOD, id, status: 'closed', rollover_source_id: null, allocations: [] }));
    m.getCurrentBudgetPeriod.mockResolvedValue(current);
    m.getBudgetPeriodContext.mockResolvedValue({ period: current, periods: [...closed, ...stray, current] });
  }

  it('D029 이월 경로의 조상(앞 기간·그 앞 기간) 같은 분류 보류는 센다', async () => {
    happy();
    path({ 1: null, 2: 1 }, 3, 2);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 2), heldEv(2, 3, 1)]);
    expect((await load()).budgets[0].heldCorrections).toBe(2);
  });

  it('D029 같은 분류라도 이월 경로와 무관한 옛 기간의 보류는 세지 않는다(현재 예산을 막지 않음)', async () => {
    happy();
    path({ 1: null, 2: 1 }, 3, 2, [90]);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 90)]);
    const s = await load();
    expect(s.budgets[0].heldCorrections).toBe(0);
  });

  it('D029 관련 보류 1건과 무관 보류 1건이 섞이면 관련 1건만 센다', async () => {
    happy();
    path({ 1: null, 2: 1 }, 3, 2, [90]);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 1), heldEv(2, 3, 90)]);
    expect((await load()).budgets[0].heldCorrections).toBe(1);
  });

  it('D029 경로 위 기간이라도 다른 분류의 보류는 세지 않는다', async () => {
    happy();
    path({ 1: null, 2: 1 }, 3, 2);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 99, 2), heldEv(2, 99, 1)]);
    expect((await load()).budgets[0].heldCorrections).toBe(0);
  });

  it('D029 경로가 끊겨(앞 기간이 목록에 없음) 같은 분류 보류의 관련 여부를 모르면 0이 아니라 null과 사유', async () => {
    happy();
    path({ 1: null }, 3, 2, [90]);   // 기간2가 목록에 없다
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 90)]);
    const b = (await load()).budgets[0];
    expect(b.heldCorrections).toBeNull();
    expect(b.heldCorrectionsReason).toBe('path_unknown');
  });

  it('D029 이월 경로가 순환이면 null과 사유', async () => {
    happy();
    path({ 1: 3, 2: 1 }, 3, 2, [90]);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 90)]);
    const b = (await load()).budgets[0];
    expect(b.heldCorrections).toBeNull();
    expect(b.heldCorrectionsReason).toBe('path_unknown');
  });

  it('D029 현재 기간의 이월 연결 정보가 아예 없으면(옛 응답) 같은 분류 보류는 null, 같은 분류 보류가 없으면 0', async () => {
    happy();
    path({}, 3, undefined, [90]);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 90)]);
    expect((await load()).budgets[0].heldCorrections).toBeNull();
    cleanup();
    m.getBudgetCorrections.mockResolvedValue([heldEv(2, 99, 90)]);
    expect((await load()).budgets[0].heldCorrections).toBe(0);
  });

  it('D029 이월 연결이 없는 현재 기간(null)은 조상이 없다: 같은 분류 옛 보류도 세지 않는다', async () => {
    happy();
    path({}, 3, null, [90]);
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 90)]);
    expect((await load()).budgets[0].heldCorrections).toBe(0);
  });

  it('D029 이미 경로 안에서 관련 보류가 확인되면 다른 기간 근거가 불명확해도 그 건수는 숨기지 않는다', async () => {
    happy();
    path({ 2: 1 }, 3, 2);   // 기간1이 목록에 없어 경로가 끊김
    m.getBudgetCorrections.mockResolvedValue([heldEv(1, 3, 2), heldEv(2, 3, 90)]);
    expect((await load()).budgets[0].heldCorrections).toBe(1);
  });

  it('D029 보류 조회 실패/한도 도달은 사유가 구분된다(read_failed / incomplete)', async () => {
    happy();
    m.getBudgetCorrections.mockRejectedValue(new Error('down'));
    let b = (await load()).budgets[0];
    expect(b.heldCorrections).toBeNull();
    expect(b.heldCorrectionsReason).toBe('read_failed');
    cleanup();
    m.getBudgetCorrections.mockResolvedValue(Array.from({ length: 1000 }, (_, i) => heldEv(i + 1, 99)));
    b = (await load()).budgets[0];
    expect(b.heldCorrections).toBeNull();
    expect(b.heldCorrectionsReason).toBe('incomplete');
  });

  it('보류 조회가 실패하거나 한도만큼 와서 전체인지 모르면 0이 아니라 null(미확인), 핵심 조회는 ok 유지', async () => {
    happy();
    m.getBudgetCorrections.mockRejectedValue(new Error('down'));
    let s = await load();
    expect(s.budgets[0].heldCorrections).toBeNull();
    expect(s.coreLoad).toBe('ok');
    cleanup();
    m.getBudgetCorrections.mockResolvedValue(Array.from({ length: 1000 }, (_, i) => heldEv(i + 1, 99)));
    s = await load();
    expect(s.budgets[0].heldCorrections).toBeNull();
  });

  it('정정 필드가 없는 옛 응답은 정정 0원으로 꾸미지 않고 값 없음(undefined)으로 둔다', async () => {
    happy();
    m.getCurrentBudgetPeriod.mockResolvedValue({ ...PERIOD_J, allocations: [{ ...PERIOD_J.allocations[0], correction_total: undefined, balance: undefined, held_correction_count: undefined }] });
    const s = await load();
    expect(s.budgets[0].correctionTotal).toBeUndefined();
    expect(s.budgets[0].balance).toBeUndefined();
  });
});

describe('대시보드 예산 미연결 안내: 이름이 아니라 분류 ID와 실제 사용 연결로 판단 (가상 예시)', () => {
  const tx = (id: string, categoryId: number | null, category = '식비') => ({
    id, date: new Date('2027-01-12'), type: 'expense' as const, amount: 12_000, periodAmount: 12_000,
    category, categoryId, accountId: 'a1',
  });
  const bud = (usage: string[] | undefined, categoryId = 7, name = '식비'): Budget => ({
    id: 'b7', category: name, categoryId, periodStart: new Date('2027-01-10'), periodEnd: new Date('2027-02-09'),
    targetAmount: 300_000, recognizedExpense: 0, remaining: 300_000, usageTransactionIds: usage,
  });

  it('같은 분류 배정이 있어도 그 거래가 사용에 연결되지 않았으면 안내하고, 연결됐으면 안내하지 않는다', () => {
    renderDash(stateOf({ transactions: [tx('t1', 7), tx('t2', 7)], budgets: [bud(['t2'])] }));
    expect(screen.getByText(/예산에 연결되지 않은 소비: 식비/)).toBeTruthy();
    expect(screen.getAllByText(/예산에 연결되지 않은 소비/)).toHaveLength(1);
  });

  it('분류 이름이 같아도 분류 ID가 다르면 다른 분류로 본다(이름만 같은 배정은 연결 근거가 아님)', () => {
    renderDash(stateOf({ transactions: [tx('t1', 8)], budgets: [bud(['t1'], 7)] }));
    expect(screen.getByText(/예산 미연결 소비: 식비/)).toBeTruthy();
  });

  it('사용 근거를 읽지 못했으면 연결 없음이라 하지 않고 확인 불가로 한 번만 알린다', () => {
    renderDash(stateOf({ transactions: [tx('t1', 7), tx('t2', 7)], budgets: [bud(undefined)] }));
    expect(screen.queryByText(/예산에 연결되지 않은 소비/)).toBeNull();
    expect(screen.getAllByText(/예산 사용 기록을 읽지 못한 분류/)).toHaveLength(1);
  });
});
