import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getSubscriptions: vi.fn(),
  createSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  getPaymentPlans: vi.fn(),
  createPaymentPlan: vi.fn(),
  updatePaymentPlan: vi.fn(),
  deletePaymentPlan: vi.fn(),
  linkPaymentPlan: vi.fn(),
  unlinkPaymentPlan: vi.fn(),
  getAllTransactions: vi.fn(),
}));

import * as api from '../api';
import { ApiError } from '../api/client';
import { SubscriptionsManager } from '../components/manage/SubscriptionsManager';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 합성 예시이며 기준일은 서버가 준 2027-03-01 고정이다.
function plan(over: Record<string, unknown>) {
  return {
    id: 1, name: '월세', expected_amount: 700_000, due_date: '2027-02-28', subscription_id: null,
    transaction_id: null, state: 'overdue', refund_check_needed: false, transaction_date: null,
    transaction_amount: null, transaction_merchant: null, transaction_refunded_amount: null, created_at: '', ...over,
  };
}
const LIST = {
  as_of: '2027-03-01',
  items: [
    plan({ id: 1, name: '월세', state: 'overdue', due_date: '2027-02-28' }),
    plan({ id: 2, name: '관리비', state: 'today', due_date: '2027-03-01' }),
    plan({ id: 3, name: '보험료', state: 'upcoming', due_date: '2027-03-02' }),
    plan({ id: 4, name: '미정항목', state: 'undated', due_date: null }),
    plan({ id: 5, name: '연결된항목', state: 'linked', transaction_id: 50, transaction_date: '2027-03-01', transaction_amount: 700_000, transaction_merchant: '집주인' }),
    plan({ id: 6, name: '환불항목', state: 'refund_check', refund_check_needed: true, transaction_id: 60, transaction_date: '2027-03-01', transaction_amount: 700_000, transaction_merchant: '환불가게', transaction_refunded_amount: 100_000 }),
  ],
};
const tx = (id: number, over: Record<string, unknown> = {}) => ({
  id, kind: 'expense', amount: 700_000, occurred_on: '2027-02-28', category_id: null, merchant: `상점${id}`,
  memo: null, status: 'normal', original_id: null, created_at: '', ledger_entries: [], ...over,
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

beforeEach(() => {
  vi.resetAllMocks();
  m.getSubscriptions.mockResolvedValue([]);
  m.getPaymentPlans.mockResolvedValue(LIST);
  m.getAllTransactions.mockResolvedValue([]);
});
afterEach(cleanup);

function row(name: string) {
  return screen.getByText(name).closest('tr') as HTMLElement;
}

describe('납부 예정 목록', () => {
  it('서버 기준일과 6가지 상태를 구분해 보여주고 납부 완료 버튼은 없다', async () => {
    render(<SubscriptionsManager />);
    await screen.findByText('월세');
    expect(screen.getByText(/기준일 2027-03-01/)).toBeTruthy();
    expect(within(row('월세')).getByText('미납(거래 미연결)')).toBeTruthy();
    expect(within(row('관리비')).getByText('오늘')).toBeTruthy();
    expect(within(row('보험료')).getByText('예정')).toBeTruthy();
    expect(within(row('미정항목')).getByText('날짜 미정')).toBeTruthy();
    expect(within(row('연결된항목')).getByText('거래 연결됨')).toBeTruthy();
    expect(within(row('환불항목')).getByText('환불 확인 필요')).toBeTruthy();
    expect(within(row('월세')).getByText('2027-02-28')).toBeTruthy();   // 날짜 이동 없음
    expect(screen.queryByRole('button', { name: /납부 완료/ })).toBeNull();
    expect(screen.getByText(/실제 은행 미납을 뜻하지 않습니다/)).toBeTruthy();
  });

  it('조회 실패를 빈 목록으로 숨기지 않고 다시 시도할 수 있다', async () => {
    m.getPaymentPlans.mockRejectedValueOnce(new ApiError(500, 'boom'));
    render(<SubscriptionsManager />);
    await screen.findByText(/납부 예정을 불러오지 못했습니다/);
    expect(screen.queryByText('월세')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '다시 불러오기' }));
    await screen.findByText('월세');
  });
});

describe('납부 예정 입력', () => {
  it('날짜를 비우면 날짜 미정으로 저장한다', async () => {
    m.createPaymentPlan.mockResolvedValue(plan({ id: 9 }));
    render(<SubscriptionsManager />);
    await screen.findByText('월세');
    fireEvent.click(screen.getByRole('button', { name: '납부 예정 추가' }));
    fireEvent.change(await screen.findByPlaceholderText('예: 월세'), { target: { value: '통신비' } });
    fireEvent.change(screen.getByPlaceholderText('예상 금액(원)'), { target: { value: '55000' } });
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '추가' }));
    await waitFor(() => expect(m.createPaymentPlan).toHaveBeenCalledWith({
      name: '통신비', expected_amount: 55000, due_date: null, subscription_id: null,
    }));
    await waitFor(() => expect(m.getPaymentPlans).toHaveBeenCalledTimes(2));
  });

  it('잘못된 날짜 형식은 저장하지 않는다', async () => {
    render(<SubscriptionsManager />);
    await screen.findByText('월세');
    fireEvent.click(screen.getByRole('button', { name: '납부 예정 추가' }));
    fireEvent.change(await screen.findByPlaceholderText('예: 월세'), { target: { value: '통신비' } });
    fireEvent.change(screen.getByPlaceholderText('예상 금액(원)'), { target: { value: '55000' } });
    fireEvent.change(screen.getByPlaceholderText('2027-03-31 (비우면 날짜 미정)'), { target: { value: '03/31' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '추가' }));
    await screen.findByText(/YYYY-MM-DD/);
    expect(m.createPaymentPlan).not.toHaveBeenCalled();
  });

  it('저장 실패 시 입력창을 유지하고 사유를 보여준다', async () => {
    m.createPaymentPlan.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '같은 구독의 같은 날짜 예정이 이미 있습니다.' })));
    render(<SubscriptionsManager />);
    await screen.findByText('월세');
    fireEvent.click(screen.getByRole('button', { name: '납부 예정 추가' }));
    fireEvent.change(await screen.findByPlaceholderText('예: 월세'), { target: { value: '통신비' } });
    fireEvent.change(screen.getByPlaceholderText('예상 금액(원)'), { target: { value: '55000' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '추가' }));
    await screen.findByText(/같은 날짜 예정이 이미 있습니다/);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('거래 연결·해제', () => {
  const CANDS = [
    tx(11),
    tx(12, { kind: 'income' }),
    tx(13, { kind: 'card_payment' }),
    tx(14, { kind: 'internal_transfer' }),
    tx(15, { original_id: 11, status: 'cancelled' }),
    tx(16, { status: 'cancelled' }),
    tx(50),   // 이미 다른 예정에 연결됨
  ];

  async function openLink() {
    render(<SubscriptionsManager />);
    await screen.findByText('월세');
    fireEvent.click(within(row('월세')).getByRole('button', { name: '거래 연결' }));
    await screen.findByText('상점11');
  }

  it('지출(카드 승인 포함) 원거래만 후보로 보이고 연결에 성공한다', async () => {
    m.getAllTransactions.mockResolvedValue(CANDS);
    m.linkPaymentPlan.mockResolvedValue(plan({ state: 'linked', transaction_id: 11 }));
    await openLink();
    expect(m.getAllTransactions).toHaveBeenCalled();
    for (const hidden of ['상점12', '상점13', '상점14', '상점15', '상점16', '상점50']) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: '선택' }));
    await waitFor(() => expect(m.linkPaymentPlan).toHaveBeenCalledWith(1, { transaction_id: 11, confirm_mismatch: false }));
    await waitFor(() => expect(m.getPaymentPlans).toHaveBeenCalledTimes(2));
  });

  it('금액·날짜가 다르면 둘을 함께 보여주고 다시 확인한 뒤에만 연결한다', async () => {
    m.getAllTransactions.mockResolvedValue([tx(11, { amount: 690_000, occurred_on: '2027-03-02' })]);
    m.linkPaymentPlan
      .mockRejectedValueOnce(new ApiError(409, JSON.stringify({ detail: {
        code: 'mismatch', message: 'x', expected_amount: 700_000, transaction_amount: 690_000,
        due_date: '2027-02-28', occurred_on: '2027-03-02',
      } })))
      .mockResolvedValueOnce(plan({ state: 'linked', transaction_id: 11 }));
    await openLink();
    fireEvent.click(screen.getByRole('button', { name: '선택' }));
    await screen.findByText(/예정과 실제 거래가 다릅니다/);
    const alert = screen.getByRole('alert');
    for (const s of ['700,000원', '690,000원', '2027-02-28', '2027-03-02']) expect(alert.textContent).toContain(s);
    expect(m.linkPaymentPlan).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '다르지만 연결' }));
    await waitFor(() => expect(m.linkPaymentPlan).toHaveBeenLastCalledWith(1, { transaction_id: 11, confirm_mismatch: true }));
  });

  it('후보 조회 실패를 빈 목록으로 숨기지 않는다', async () => {
    m.getAllTransactions.mockRejectedValue(new Error('network'));
    render(<SubscriptionsManager />);
    await screen.findByText('월세');
    fireEvent.click(within(row('월세')).getByRole('button', { name: '거래 연결' }));
    await screen.findByText(/거래 목록을 불러오지 못했습니다/);
    expect(screen.queryByText(/연결할 수 있는 지출이 없습니다/)).toBeNull();
  });

  it('연결 실패 시 선택창을 유지하고 사유를 보여준다', async () => {
    m.getAllTransactions.mockResolvedValue([tx(11)]);
    m.linkPaymentPlan.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '이미 다른 납부 예정에 연결된 거래입니다.' })));
    await openLink();
    fireEvent.click(screen.getByRole('button', { name: '선택' }));
    await screen.findByText(/이미 다른 납부 예정에 연결된 거래입니다/);
    expect(screen.getByText('상점11')).toBeTruthy();
  });

  it('연결 해제는 거래 삭제 없이 해제만 요청하고 목록을 다시 읽는다', async () => {
    m.unlinkPaymentPlan.mockResolvedValue(undefined);
    render(<SubscriptionsManager />);
    await screen.findByText('연결된항목');
    fireEvent.click(within(row('연결된항목')).getByRole('button', { name: '연결 해제' }));
    const confirms = await screen.findAllByRole('button', { name: '해제' });
    fireEvent.click(confirms[confirms.length - 1]);
    await waitFor(() => expect(m.unlinkPaymentPlan).toHaveBeenCalledWith(5));
    await waitFor(() => expect(m.getPaymentPlans).toHaveBeenCalledTimes(2));
  });

  it('연결된 예정에는 삭제 버튼이 없고 환불 확인 예정은 연결을 유지해 보여준다', async () => {
    render(<SubscriptionsManager />);
    await screen.findByText('환불항목');
    expect(within(row('연결된항목')).queryByRole('button', { name: '삭제' })).toBeNull();
    expect(within(row('환불항목')).getByText(/환불 100,000원/)).toBeTruthy();
    expect(within(row('환불항목')).getByRole('button', { name: '연결 해제' })).toBeTruthy();
  });
});

describe('납부 예정 변경 후 대시보드 갱신 알림 (M5)', () => {
  it('추가 성공 후 onChanged를 한 번 알린다', async () => {
    const onChanged = vi.fn();
    m.createPaymentPlan.mockResolvedValue(plan({ id: 9 }));
    render(<SubscriptionsManager onChanged={onChanged} />);
    await screen.findByText('월세');
    fireEvent.click(screen.getByRole('button', { name: '납부 예정 추가' }));
    fireEvent.change(await screen.findByPlaceholderText('예: 월세'), { target: { value: '통신비' } });
    fireEvent.change(screen.getByPlaceholderText('예상 금액(원)'), { target: { value: '55000' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '추가' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.createPaymentPlan).toHaveBeenCalledTimes(1);
  });

  it('저장 실패·입력 오류에서는 알리지 않는다', async () => {
    const onChanged = vi.fn();
    m.createPaymentPlan.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '중복' })));
    render(<SubscriptionsManager onChanged={onChanged} />);
    await screen.findByText('월세');
    fireEvent.click(screen.getByRole('button', { name: '납부 예정 추가' }));
    fireEvent.change(await screen.findByPlaceholderText('예: 월세'), { target: { value: '통신비' } });
    fireEvent.change(screen.getByPlaceholderText('예상 금액(원)'), { target: { value: '55000' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '추가' }));
    await screen.findByText(/중복/);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('연결 성공은 알리고, 연결 실패는 알리지 않는다', async () => {
    const onChanged = vi.fn();
    m.getAllTransactions.mockResolvedValue([tx(11)]);
    m.linkPaymentPlan
      .mockRejectedValueOnce(new ApiError(409, JSON.stringify({ detail: '이미 연결된 거래입니다.' })))
      .mockResolvedValueOnce(plan({ state: 'linked', transaction_id: 11 }));
    render(<SubscriptionsManager onChanged={onChanged} />);
    await screen.findByText('월세');
    fireEvent.click(within(row('월세')).getByRole('button', { name: '거래 연결' }));
    await screen.findByText('상점11');
    fireEvent.click(screen.getByRole('button', { name: '선택' }));
    await screen.findByText(/이미 연결된 거래입니다/);
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('선택').closest('button') as HTMLElement);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('연결 해제와 삭제 성공도 각각 한 번 알린다', async () => {
    const onChanged = vi.fn();
    m.unlinkPaymentPlan.mockResolvedValue(undefined);
    m.deletePaymentPlan.mockResolvedValue(undefined);
    render(<SubscriptionsManager onChanged={onChanged} />);
    await screen.findByText('연결된항목');
    fireEvent.click(within(row('연결된항목')).getByRole('button', { name: '연결 해제' }));
    let confirms = await screen.findAllByRole('button', { name: '해제' });
    fireEvent.click(confirms[confirms.length - 1]);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    fireEvent.click(within(row('월세')).getByRole('button', { name: '삭제' }));
    confirms = await screen.findAllByRole('button', { name: '삭제' });
    fireEvent.click(confirms[confirms.length - 1]);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    expect(m.deletePaymentPlan).toHaveBeenCalledTimes(1);
  });

  it('저장은 성공했는데 목록 새로고침만 실패해도 대시보드에는 알리고 쓰기를 다시 보내지 않는다', async () => {
    const onChanged = vi.fn();
    m.unlinkPaymentPlan.mockResolvedValue(undefined);
    render(<SubscriptionsManager onChanged={onChanged} />);
    await screen.findByText('연결된항목');
    m.getPaymentPlans.mockRejectedValue(new ApiError(500, 'down'));
    fireEvent.click(within(row('연결된항목')).getByRole('button', { name: '연결 해제' }));
    const confirms = await screen.findAllByRole('button', { name: '해제' });
    fireEvent.click(confirms[confirms.length - 1]);
    await screen.findByText(/납부 예정을 불러오지 못했습니다/);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(m.unlinkPaymentPlan).toHaveBeenCalledTimes(1);
  });
});

describe('구독 날짜 비우기 PATCH 계약', () => {
  const subscription = {
    id: 71, name: '합성 정기구독', expected_amount: 12000, recurrence: 'monthly',
    next_due: '2027-03-05', payment_day: 5, account_id: null, note: '유지할 메모',
    active: true, linked_transaction_id: null, created_at: '',
  };

  async function openSubscriptionEdit() {
    render(<SubscriptionsManager />);
    const subscriptionRow = (await screen.findByText(subscription.name)).closest('tr') as HTMLElement;
    fireEvent.click(within(subscriptionRow).getByRole('button', { name: '편집' }));
    return screen.findByRole('dialog', { name: '구독 편집' });
  }

  it('빈 결제일을 null로 보내고 재조회한 목록에서도 날짜가 비워진다', async () => {
    const cleared = { ...subscription, next_due: null };
    m.getSubscriptions.mockResolvedValueOnce([subscription]).mockResolvedValue([cleared]);
    m.updateSubscription.mockResolvedValue(cleared);
    const dlg = await openSubscriptionEdit();
    fireEvent.change(within(dlg).getByLabelText('다음 결제일 (YYYY-MM-DD)'), { target: { value: '' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updateSubscription).toHaveBeenCalledWith(71, {
      expected_amount: 12000, next_due: null, note: '유지할 메모',
    }));
    // jsdom does not finish Ant Design exit animations; a leaving dialog is closed.
    await waitFor(() => {
      const current = screen.queryByRole('dialog', { name: '구독 편집' });
      expect(current === null || current.className.includes('ant-zoom-leave')).toBe(true);
    });
    expect(within(row(subscription.name)).queryByText('2027-03-05')).toBeNull();
    expect(within(row(subscription.name)).getByText('-')).toBeTruthy();
    expect(m.getSubscriptions).toHaveBeenCalledTimes(2);
    expect(m.createSubscription).not.toHaveBeenCalled();
  });

  it('설정한 결제일은 문자열로 보내고 비우기와 구분한다', async () => {
    m.getSubscriptions.mockResolvedValue([subscription]);
    m.updateSubscription.mockResolvedValue({ ...subscription, next_due: '2027-04-05' });
    const dlg = await openSubscriptionEdit();
    fireEvent.change(within(dlg).getByLabelText('다음 결제일 (YYYY-MM-DD)'), { target: { value: '2027-04-05' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updateSubscription).toHaveBeenCalledWith(71, expect.objectContaining({ next_due: '2027-04-05' })));
  });

  it('날짜 삭제 요청이 실패하면 빈 입력을 유지하고 재조회나 새 구독 생성을 하지 않는다', async () => {
    m.getSubscriptions.mockResolvedValue([subscription]);
    m.updateSubscription.mockRejectedValue(new ApiError(500, 'SECRET backend detail'));
    const dlg = await openSubscriptionEdit();
    const input = within(dlg).getByLabelText('다음 결제일 (YYYY-MM-DD)') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(within(dlg).getByRole('button', { name: '저장' }));
    await within(dlg).findByRole('alert');
    expect(input.value).toBe('');
    expect(screen.getByRole('dialog', { name: '구독 편집' })).toBeTruthy();
    expect(m.updateSubscription).toHaveBeenCalledWith(71, expect.objectContaining({ next_due: null }));
    expect(m.getSubscriptions).toHaveBeenCalledTimes(1);
    expect(m.createSubscription).not.toHaveBeenCalled();
    expect(screen.queryByText(/SECRET/)).toBeNull();
  });
});
