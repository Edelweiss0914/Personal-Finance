import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within, renderHook, act } from '@testing-library/react';

vi.mock('../api', () => ({
  getAccounts: vi.fn(),
  getCategories: vi.fn(),
  getAllTransactions: vi.fn(),
  getCurrentBudgetPeriod: vi.fn(),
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

function acct(id: string, name: string, balance: number | null, kind: Account['kind'] = 'checking'): Account {
  return { id, name, kind, balance, balanceAt: new Date('2027-01-13'), status: 'known' };
}
const RENT_BUDGET: Budget = {
  id: 'b1', category: '필수 생활비', periodStart: new Date('2027-01-10'), periodEnd: new Date('2027-02-09'),
  targetAmount: 300_000, recognizedExpense: 100_000, remaining: 200_000, usageTransactionIds: ['t-card'],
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
beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

function renderDash(s: FinancialState, period: typeof PERIOD | null = PERIOD) {
  const onReload = vi.fn();
  const view = render(<Dashboard state={s} currentPeriod={period as never} onReload={onReload} />);
  return { ...view, onReload, rerenderWith: (n: FinancialState) => view.rerender(<Dashboard state={n} currentPeriod={period as never} onReload={onReload} />) };
}
function check(label: string) { fireEvent.click(screen.getByLabelText(label)); }
function pick(label: string, value: string) { fireEvent.change(screen.getByLabelText(label), { target: { value } }); }
const headline = () => screen.getByTestId('spendable-headline');

describe('대시보드 자유소비 가능액', () => {
  it('범위를 고르기 전에는 0원이 아니라 계산 보류와 이유를 보여준다', () => {
    renderDash(stateOf());
    expect(within(headline()).getByText('계산 보류')).toBeTruthy();
    expect(within(headline()).getByText(/현금 계좌/)).toBeTruthy();
    expect(within(headline()).queryByText(/0원/)).toBeNull();
  });

  it('포함 계좌와 필수예산을 고르면 50만 원, 청구 미납은 추가 공제 0으로 표시', () => {
    renderDash(stateOf());
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    const detail = screen.getByTestId('spendable-detail');
    expect(within(detail).getByText('카드 채무').closest('tr')?.textContent).toContain('100,000원');
    expect(within(detail).getByText(/남은 필수예산/).closest('tr')?.textContent).toContain('200,000원');
    expect(screen.getByText(/추가 공제 0원/)).toBeTruthy();
  });

  it('카드 4만 원 납부 후(현금96·채무6)에도 50만 원이 그대로다', () => {
    const v = renderDash(stateOf());
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
    v.rerenderWith(stateOf({ accounts: [acct('a1', '급여계좌', 960_000), acct('a2', '가상카드채무', -60_000, 'card')] }));
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
  });

  it('월세 8만 = 수동 의무 = 납부 예정: 공제 8만 + 추가 예산 12만만 보여준다', () => {
    renderDash(stateOf({
      obligations: [{ id: 'o1', description: '월세 의무', remainingAmount: 80_000, dueDate: null, accountId: 'a1', status: 'known' }],
      paymentPlans: [plan('p1', '월세 예정', 80_000, '2027-01-25')],
    }));
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
    expect(within(headline()).getByText('계산 보류')).toBeTruthy();       // 예정 확인 전
    pick('예정 확인 월세 예정', 'include');
    pick('같은 수동 의무 월세 예정', 'o1');
    pick('필수예산 안 월세 의무', 'b1');
    expect(within(headline()).getByText('500,000원')).toBeTruthy();       // 100 - 20 - 10 - 8(의무) - 12(예산 추가분)
    const detail = screen.getByTestId('spendable-detail');
    expect(within(detail).getByText('수동 의무').closest('tr')?.textContent).toContain('80,000원');
    expect(within(detail).getByText(/남은 필수예산/).closest('tr')?.textContent).toContain('120,000원');
    expect(within(detail).getByText('납부 예정(M4)').closest('tr')?.textContent).toContain('0원');
  });

  it('조회 실패 뒤 이전 자료는 확정값처럼 보이지 않고 계산 보류', () => {
    const v = renderDash(stateOf());
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
    v.rerenderWith(stateOf({ coreLoad: 'failed' }));
    expect(within(headline()).getByText('계산 보류')).toBeTruthy();
    expect(within(headline()).getByText(/조회/)).toBeTruthy();
    expect(within(headline()).queryByText('500,000원')).toBeNull();
  });

  it('결과가 음수면 부족액으로 표시한다', () => {
    renderDash(stateOf({ accounts: [acct('a1', '급여계좌', 300_000), acct('a2', '가상카드채무', -100_000, 'card')] }));
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
    expect(within(headline()).getByText('부족액')).toBeTruthy();
    expect(within(headline()).getByText('200,000원')).toBeTruthy();
  });

  it('급여 기간이 없으면(없음·겹침) 보류한다', () => {
    renderDash(stateOf(), null);
    check('포함 계좌 급여계좌');
    expect(within(headline()).getByText('계산 보류')).toBeTruthy();
    expect(within(headline()).getByText(/기간/)).toBeTruthy();
  });

  it('납부 예정이 새로 거래에 연결되면(M4 변경 후 갱신) 이중 공제 없이 결과가 바뀐다', () => {
    const before = stateOf({ paymentPlans: [plan('p1', '보험료 예정', 80_000, '2027-01-25')] });
    const v = renderDash(before);
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
    pick('예정 확인 보험료 예정', 'include');
    expect(within(headline()).getByText('420,000원')).toBeTruthy();
    v.rerenderWith(stateOf({ paymentPlans: [plan('p1', '보험료 예정', 80_000, '2027-01-25', { state: 'linked', transactionId: 't-new' })] }));
    expect(within(headline()).getByText('500,000원')).toBeTruthy();
    expect(screen.queryByLabelText('예정 확인 보험료 예정')).toBeNull();
  });
});

describe('조회 상태(useFinancialData)', () => {
  const ACC = [
    { id: 1, name: '급여계좌', kind: 'checking', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: 1_000_000 },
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
    m.getCategories.mockResolvedValue([{ id: 3, name: '필수 생활비', kind: 'expense', active: true }]);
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
      { id: 1, name: '급여계좌', kind: 'checking', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: 1_000_000 },
      { id: 2, name: '카드채무', kind: 'card', opening_balance: 0, opening_date: '', active: true, note: null, created_at: '', balance: -100_000 },
    ]);
    m.getCategories.mockResolvedValue([{ id: 3, name: '필수 생활비', kind: 'expense', active: true }]);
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
    await screen.findByLabelText('포함 계좌 급여계좌');
    check('포함 계좌 급여계좌');
    check('필수 예산 필수 생활비');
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
// it.fails는 재현 확인된 '같은 거래 배열 + 기간만 변경' 조건의 그 값 단언에만 쓴다. 값은 queryBy로만 읽어
// (요소가 없어서 던지는 오류가 기대실패에 가려지지 않게) 거짓 단언만 기대 실패로 남는다. 요소 존재는 통과 테스트가 따로 확인한다.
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
  it.fails('기간만 교체(같은 거래 배열): 수입이 2기간 값 200,000원이어야 한다', () => {
    switchSameArray();
    expect(incomeRow() ?? '').toContain('200,000원');
  });

  it.fails('기간만 교체(같은 거래 배열): 순소비가 2기간 값 9,000원이어야 한다', () => {
    switchSameArray();
    expect(netRow() ?? '').toContain('9,000원');
  });

  it('기간만 교체(같은 거래 배열): 환불 상세는 2기간 값 12,000원/3,000원을 가리킨다', () => {
    switchSameArray();
    expect(netRow()).toContain('실제 지출 12,000원 · 받은 환불 3,000원');
  });
});
