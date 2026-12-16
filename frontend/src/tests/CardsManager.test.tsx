import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getCards: vi.fn(),
  createCard: vi.fn(),
  getAccounts: vi.fn(),
  getCardStatements: vi.fn(),
  getCardCandidates: vi.fn(),
  createCardStatement: vi.fn(),
  payCardStatement: vi.fn(),
}));

import * as api from '../api';
import { ApiError } from '../api/client';
import { CardsManager } from '../components/manage/CardsManager';
import { Dashboard } from '../components/Dashboard';
import { buildCardSummaries } from '../hooks/useFinancialData';
import type { FinancialState } from '../types/finance';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 합성 예시이며 고정 날짜를 쓴다.
const CARD = { id: 7, name: '삼성카드', liability_account_id: 2, settlement_account_id: 1, payment_day: 13, active: true, created_at: '' };
const ACCOUNTS = [
  { id: 1, name: 'KB국민', kind: 'checking', active: true },
  { id: 2, name: '삼성카드 채무', kind: 'card', active: true },
];
const APPROVAL = {
  transaction_id: 11, occurred_on: '2026-12-12', merchant: '식당', category_id: null,
  amount: 45_000, status: 'normal', refunded_amount: 0, refunds: [],
};
const CANDS = {
  card_id: 7, liability_account_id: 2, settlement_account_id: 1, mapping_error: null,
  approvals: [APPROVAL], unlinked_approval_total: 45_000, payments: [], notes: [],
};
const STMT = {
  id: 5, card_id: 7, cycle_start: '2026-11-14', cycle_end: '2026-12-13', due_date: '2027-01-13',
  billed_amount: 45_000, paid_amount: 0, remaining_amount: 45_000, status: 'billed', created_at: '',
  items: [], approval_items: [], payment_items: [],
  liability_account_id: 2, settlement_account_id: 1,
  approval_total: 45_000, payment_link_total: 0, difference: 0, reconciled: true, payment_unconfirmed: false,
  payment_link_version: '|0', refund_events: [], refund_recheck_required: false,
};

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
  m.getCards.mockResolvedValue([CARD]);
  m.getAccounts.mockResolvedValue(ACCOUNTS);
  m.getCardStatements.mockResolvedValue([]);
  m.getCardCandidates.mockResolvedValue(CANDS);
});
afterEach(cleanup);

async function openStatements() {
  render(<CardsManager onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: '명세서 관리' }));
  await screen.findByText(/청구 전 사용액/);
}
const onChanged = vi.fn();
beforeEach(() => { onChanged.mockReset(); });

function type(placeholder: string, value: string) {
  fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
}

describe('CardsManager 명세서 대조·납부', () => {
  it('기존 카드 등록은 그대로 동작한다', async () => {
    m.createCard.mockResolvedValue(CARD);
    render(<CardsManager onChanged={onChanged} />);
    expect(await screen.findByText('삼성카드')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /카드 추가/ }));
    fireEvent.change(await screen.findByPlaceholderText('삼성카드'), { target: { value: '새카드' } });
    expect(screen.getByRole('button', { name: '추가' })).toBeTruthy();
  });

  it('청구 전 사용액을 보여주고, 차액이 있으면 확정을 막고, 맞으면 선택 승인과 함께 확정한 뒤 다시 읽는다', async () => {
    m.createCardStatement.mockResolvedValue(STMT);
    await openStatements();
    expect(screen.getByText(/45,000원/)).toBeTruthy();
    type('시작일 YYYY-MM-DD', '2026-11-14');
    type('마감일 YYYY-MM-DD', '2026-12-13');
    type('결제일 YYYY-MM-DD', '2027-01-13');
    type('실제 청구액', '42000');
    fireEvent.click(screen.getByRole('button', { name: '승인 거래 불러오기' }));
    expect(await screen.findByText('식당')).toBeTruthy();
    expect(m.getCardCandidates).toHaveBeenLastCalledWith(7, { cycle_start: '2026-11-14', cycle_end: '2026-12-13' });
    const row = screen.getByText('식당').closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('checkbox'));
    expect(await screen.findByText(/차액 \+?-?3,000원/)).toBeTruthy();
    expect(screen.getByText(/임의로 맞추지 않습니다/)).toBeTruthy();
    const confirm = screen.getByRole('button', { name: '명세서 확정' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    type('실제 청구액', '45000');
    await waitFor(() => expect((screen.getByRole('button', { name: '명세서 확정' }) as HTMLButtonElement).disabled).toBe(false));
    const callsBefore = m.getCardStatements.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '명세서 확정' }));
    await waitFor(() => expect(m.createCardStatement).toHaveBeenCalledWith({
      card_id: 7, cycle_start: '2026-11-14', cycle_end: '2026-12-13', due_date: '2027-01-13',
      billed_amount: 45_000, transaction_ids: [11],
    }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.getCardStatements.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('서버가 확정을 거절하면 사유를 보이고 대시보드를 갱신하지 않는다', async () => {
    m.createCardStatement.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '이미 다른 명세서에 사용한 거래입니다: [11]' })));
    await openStatements();
    type('시작일 YYYY-MM-DD', '2026-11-14');
    type('마감일 YYYY-MM-DD', '2026-12-13');
    type('결제일 YYYY-MM-DD', '2027-01-13');
    type('실제 청구액', '45000');
    fireEvent.click(screen.getByRole('button', { name: '승인 거래 불러오기' }));
    const row = (await screen.findByText('식당')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('checkbox'));
    await waitFor(() => expect((screen.getByRole('button', { name: '명세서 확정' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '명세서 확정' }));
    expect(await screen.findByText(/이미 다른 명세서에 사용한 거래/)).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('새 납부 기록: 확인한 미납·연결 버전과 함께 보내고, 같은 금액 후보는 자동 연결 없이 보여준다', async () => {
    m.getCardStatements.mockResolvedValue([STMT]);
    m.getCardCandidates.mockResolvedValue({ ...CANDS, approvals: [], payments: [
      { transaction_id: 21, occurred_on: '2027-01-13', amount: 15_000, from_account_id: 1, memo: null },
    ] });
    m.payCardStatement.mockResolvedValue({ ...STMT, paid_amount: 15_000, remaining_amount: 30_000, status: 'partial' });
    await openStatements();
    fireEvent.click(await screen.findByRole('button', { name: '납부 기록·연결' }));
    type('납부일 YYYY-MM-DD', '2027-01-13');
    type('납부 금액', '15000');
    expect(await screen.findByText(/이미 기록된 납부가 있습니다/)).toBeTruthy();
    expect(m.payCardStatement).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '납부 기록' }));
    await waitFor(() => expect(m.payCardStatement).toHaveBeenCalledTimes(1));
    expect(m.payCardStatement).toHaveBeenCalledWith(5, {
      mode: 'create', amount: 15_000, paid_on: '2027-01-13', from_account_id: 1,
      expected_remaining: 45_000, expected_payment_version: '|0',
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('기존 납부 연결: 고른 거래 ID만 보내고 성공 후 다시 읽는다', async () => {
    m.getCardStatements.mockResolvedValue([STMT]);
    m.getCardCandidates.mockResolvedValue({ ...CANDS, approvals: [], payments: [
      { transaction_id: 21, occurred_on: '2027-01-13', amount: 30_000, from_account_id: 1, memo: null },
    ] });
    m.payCardStatement.mockResolvedValue({ ...STMT, paid_amount: 30_000, remaining_amount: 15_000, status: 'partial' });
    await openStatements();
    fireEvent.click(await screen.findByRole('button', { name: '납부 기록·연결' }));
    fireEvent.click(screen.getByText('기존 납부 연결'));
    const row = (await screen.findByText('30,000원')).closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByRole('radio'));
    fireEvent.click(screen.getByRole('button', { name: '연결' }));
    await waitFor(() => expect(m.payCardStatement).toHaveBeenCalledWith(5, { mode: 'link', payment_transaction_id: 21 }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('명세서 자료를 읽지 못하면 빈 목록·0원이 아니라 오류를 보인다', async () => {
    m.getCardStatements.mockRejectedValue(new ApiError(500, 'boom'));
    await openStatementsWithoutWait();
    expect(await screen.findByText(/불러오지 못했습니다 \(미납 0원이 아님\)/)).toBeTruthy();
  });

  it('확정 후 환불·납부 연결 미확인 명세서는 표시하고 납부 버튼을 막는다', async () => {
    m.getCardStatements.mockResolvedValue([
      { ...STMT, refund_recheck_required: true, refund_events: [{ original_transaction_id: 11, refund_transaction_id: 30, occurred_on: '2027-01-20', amount: 5_000, after_confirmation: true }] },
      { ...STMT, id: 6, cycle_start: '2026-09-14', cycle_end: '2026-10-13', due_date: '2026-11-13', paid_amount: 45_000, remaining_amount: 0, status: 'paid', payment_unconfirmed: true },
    ]);
    await openStatements();
    expect(await screen.findByText('환불 재대조 필요')).toBeTruthy();
    expect(screen.getByText('납부 연결 미확인')).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: '납부 기록·연결' }) as HTMLButtonElement[];
    expect(buttons.filter(b => !b.disabled).length).toBe(1);
  });
});

async function openStatementsWithoutWait() {
  render(<CardsManager onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: '명세서 관리' }));
}

describe('대시보드 카드 청구·납부', () => {
  const base = {
    accounts: [{ id: '1', name: 'KB국민', kind: 'checking', balance: 455_000, balanceAt: new Date('2026-12-16'), status: 'known' }],
    purposeFunds: [], obligations: [], budgets: [], transactions: [], referenceDate: new Date('2026-12-16T12:00:00'),
  };
  const render_ = (cards: FinancialState['cards']) =>
    render(<Dashboard state={{ ...base, cards } as unknown as FinancialState} currentPeriod={null} onReload={() => {}} />);

  it('카드별 미납·입력 결제일·출금 계좌를 의무 합계와 분리해 보여준다', () => {
    const summaries = buildCardSummaries([CARD], [{ ...STMT, paid_amount: 15_000, remaining_amount: 30_000, status: 'partial' } as never]);
    expect(summaries[0]).toMatchObject({ outstanding: 30_000, nextDueDate: '2027-01-13', unverifiedCount: 0 });
    render_(summaries);
    expect(screen.getByText('카드 청구·납부')).toBeTruthy();
    expect(screen.getByText('30,000원')).toBeTruthy();
    expect(screen.getByText('2027-01-13')).toBeTruthy();
    expect(screen.getByText(/의무’ 합계에 더하지 않습니다/)).toBeTruthy();
  });

  it('카드 자료를 못 읽으면 미납 0원이 아니라 미확인으로 표시한다', () => {
    render_(null);
    expect(screen.getByText(/미납 0원이 아니라 확인되지 않은 상태/)).toBeTruthy();
    expect(screen.queryByText('확정 명세서 미납')).toBeNull();
  });

  it('대조·납부 연결이 미확인인 명세서는 미납 합계에서 빼고 개수로 알린다', () => {
    const s = buildCardSummaries([CARD], [{ ...STMT, payment_unconfirmed: true } as never]);
    expect(s[0]).toMatchObject({ outstanding: 0, unverifiedCount: 1 });
  });
});
