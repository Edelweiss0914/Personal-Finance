import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getCards: vi.fn(),
  createCard: vi.fn(),
  updateCard: vi.fn(),
  deleteCard: vi.fn(),
  getStatementPaymentCandidates: vi.fn(),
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
  installments: [], refund_candidates: [],
};
const STMT = {
  id: 5, card_id: 7, cycle_start: '2026-11-14', cycle_end: '2026-12-13', due_date: '2027-01-13',
  billed_amount: 45_000, paid_amount: 0, remaining_amount: 45_000, status: 'billed', created_at: '',
  items: [], approval_items: [], payment_items: [],
  liability_account_id: 2, settlement_account_id: 1,
  approval_total: 45_000, payment_link_total: 0, difference: 0, reconciled: true, payment_unconfirmed: false,
  payment_link_version: '|0', refund_events: [], refund_recheck_required: false,
  charge_totals: {}, installment_origins: [],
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
  m.getStatementPaymentCandidates.mockResolvedValue([]);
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
      billed_amount: 45_000, items: [{ transaction_id: 11, charge_kind: 'lump_sum' }],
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
    m.getCardCandidates.mockResolvedValue({ ...CANDS, approvals: [], payments: [] });
    m.getStatementPaymentCandidates.mockResolvedValue([
      { transaction_id: 21, occurred_on: '2027-01-13', amount: 15_000, from_account_id: 1, memo: null },
    ]);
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
    m.getCardCandidates.mockResolvedValue({ ...CANDS, approvals: [], payments: [] });
    m.getStatementPaymentCandidates.mockResolvedValue([
      { transaction_id: 21, occurred_on: '2027-01-13', amount: 30_000, from_account_id: 1, memo: null },
    ]);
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

// ── 청구 구성 대조 (가상 고정 자료) ─────────────────────────────────────────────
const F_CANDS = {
  ...CANDS,
  approvals: [
    { ...APPROVAL, transaction_id: 12, occurred_on: '2026-12-10', merchant: '일시불가게', amount: 20_000 },
    { ...APPROVAL, transaction_id: 13, occurred_on: '2026-12-20', merchant: '수수료상점', amount: 2_000 },
    { ...APPROVAL, transaction_id: 14, occurred_on: '2026-12-20', merchant: '연회비상점', amount: 10_000 },
  ],
  unlinked_approval_total: 32_000,
  installments: [{
    transaction_id: 11, occurred_on: '2026-12-05', merchant: '노트북할부', amount: 300_000, status: 'normal',
    linked_principal: 0, unbilled_principal: 300_000, unconfirmed: false, refunded_amount: 0,
  }],
  refund_candidates: [],
};

async function fillFixedStatement(billedAmount: string) {
  await openStatements();
  type('시작일 YYYY-MM-DD', '2026-12-01');
  type('마감일 YYYY-MM-DD', '2026-12-31');
  type('결제일 YYYY-MM-DD', '2027-01-13');
  type('실제 청구액', billedAmount);
  fireEvent.click(screen.getByRole('button', { name: '승인 거래 불러오기' }));
  await screen.findByText('일시불가게');
  for (const name of ['일시불가게', '수수료상점', '연회비상점']) {
    fireEvent.click(within(screen.getByText(name).closest('tr') as HTMLElement).getByRole('checkbox'));
  }
  fireEvent.change(await screen.findByLabelText('구분 #13'), { target: { value: 'installment_fee' } });
  fireEvent.change(await screen.findByLabelText('구분 #14'), { target: { value: 'annual_fee' } });
  fireEvent.change(screen.getByLabelText('이번 회차 원금 #11'), { target: { value: '100000' } });
  fireEvent.change(await screen.findByLabelText('원승인 #13'), { target: { value: '11' } });
}

describe('CardsManager 청구 구성 대조', () => {
  it('회차 원금·수수료·연회비를 나눠 132,000원·차액 0원으로 맞추면 유형별 입력으로 확정하고 미청구 원금 200,000원을 보인다', async () => {
    m.getCardCandidates.mockResolvedValue(F_CANDS);
    m.createCardStatement.mockResolvedValue({ ...STMT, billed_amount: 132_000, approval_total: 132_000 });
    await fillFixedStatement('132000');
    expect(await screen.findByText('저장 후 미청구 원금 200,000원')).toBeTruthy();
    expect(screen.getByText(/구성 합계/).textContent).toBe('구성 합계 132,000원 · 실제 청구액 132,000원 · 차액 0원');
    await waitFor(() => expect((screen.getByRole('button', { name: '명세서 확정' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '명세서 확정' }));
    await waitFor(() => expect(m.createCardStatement).toHaveBeenCalledTimes(1));
    const body = m.createCardStatement.mock.calls[0][0];
    expect(body.billed_amount).toBe(132_000);
    expect(body.transaction_ids).toBeUndefined();
    expect(body.items).toEqual([
      { transaction_id: 11, charge_kind: 'installment_principal', amount: 100_000 },
      { transaction_id: 12, charge_kind: 'lump_sum' },
      { transaction_id: 13, charge_kind: 'installment_fee', installment_origin_id: 11 },
      { transaction_id: 14, charge_kind: 'annual_fee' },
    ]);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('실제 청구액이 1원 다르면 차액을 보이고 확정을 막는다', async () => {
    m.getCardCandidates.mockResolvedValue(F_CANDS);
    await fillFixedStatement('132001');
    expect(await screen.findByText(/차액 \+?1원/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '명세서 확정' }) as HTMLButtonElement).disabled).toBe(true);
    expect(m.createCardStatement).not.toHaveBeenCalled();
  });

  it('상세에서 유형별 금액과 미청구 원금, 환불 때문에 미확인인 원금을 구분해 보인다', async () => {
    m.getCardStatements.mockResolvedValue([{
      ...STMT, billed_amount: 70_000, approval_total: 70_000,
      charge_totals: { installment_principal: 100_000, refund_deduction: -30_000 },
      approval_items: [
        { id: 1, transaction_id: 11, amount: 100_000, kind: 'expense', occurred_on: '2026-12-05', merchant: '노트북할부', active: true, charge_kind: 'installment_principal', installment_origin_id: null },
        { id: 2, transaction_id: 30, amount: -30_000, kind: 'expense', occurred_on: '2027-01-20', merchant: '노트북할부', active: true, charge_kind: 'refund_deduction', installment_origin_id: null },
      ],
      installment_origins: [{
        transaction_id: 11, occurred_on: '2026-12-05', merchant: '노트북할부', amount: 300_000, statement_principal: 100_000,
        linked_principal: 100_000, unbilled_principal: null, unconfirmed: true, refunded_amount: 30_000,
      }],
    }]);
    await openStatements();
    fireEvent.click(await screen.findByRole('button', { name: /expand row/i }));
    expect(await screen.findByText(/할부 회차 원금 \+100,000원 · 환불 차감 -30,000원/)).toBeTruthy();
    expect(screen.getByText(/남은 원금 미확인\(환불 처리 방식 불명확\)/)).toBeTruthy();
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

// ── 카드 편집·삭제·비활성·명세서 기준 (가상 고정 자료) ─────────────────────────────
const ACCOUNTS2 = [...ACCOUNTS, { id: 3, name: '신한', kind: 'checking', active: true }, { id: 4, name: '새 카드 채무', kind: 'card', active: true }];

describe('CardsManager 편집·삭제·비활성', () => {
  beforeEach(() => { m.getAccounts.mockResolvedValue(ACCOUNTS2); });

  it('편집: 바뀐 항목만 보내고 저장 뒤 목록을 다시 읽는다. 오류면 입력을 유지하고 이유를 보인다', async () => {
    m.updateCard.mockRejectedValueOnce(new ApiError(409, JSON.stringify({ detail: '이 채무 계좌는 이미 다른 활성 카드가 쓰고 있습니다.' })));
    m.updateCard.mockResolvedValueOnce({ ...CARD, name: '삼성 iD', settlement_account_id: 3 });
    render(<CardsManager onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: '삼성카드 편집' }));
    expect(await screen.findByText(/이미 확정한 명세서는 확정 당시의 계좌 기준/)).toBeTruthy();
    const name = screen.getByLabelText('카드명') as HTMLInputElement;
    fireEvent.change(name, { target: { value: '삼성 iD' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(m.updateCard).toHaveBeenCalledWith(7, { name: '삼성 iD' }));
    expect(await screen.findByText(/저장하지 못했습니다: 이 채무 계좌는 이미 다른 활성 카드/)).toBeTruthy();
    expect((screen.getByLabelText('카드명') as HTMLInputElement).value).toBe('삼성 iD');   // 입력 유지
    expect(onChanged).not.toHaveBeenCalled();
    const loads = m.getCards.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(m.getCards.mock.calls.length).toBeGreaterThan(loads);
    expect(m.getCards).toHaveBeenLastCalledWith({ includeInactive: true });
  });

  it('삭제: 확인창에서 설정만 지운다고 알리고, 명세서 이력 충돌은 비활성화로 자동 처리하지 않는다', async () => {
    m.deleteCard.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '이 카드에는 명세서 이력이 있어 삭제할 수 없습니다. 대신 비활성화하면 과거 명세서는 그대로 보존됩니다.' })));
    render(<CardsManager onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: '삼성카드 삭제' }));
    expect(await screen.findByText(/설정만/)).toBeTruthy();
    expect(screen.getByText(/계좌, 거래, 초기 잔액, 미연결 거래는 삭제하거나 옮기지 않습니다/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '삭제' }));
    await waitFor(() => expect(m.deleteCard).toHaveBeenCalledWith(7));
    expect(await screen.findByText(/삭제하지 못했습니다: 이 카드에는 명세서 이력이 있어/)).toBeTruthy();
    expect(m.updateCard).not.toHaveBeenCalled();                       // 비활성화로 바꿔치지 않는다
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('삭제 성공: 목록을 다시 읽고 대시보드를 갱신한다', async () => {
    m.deleteCard.mockResolvedValue(undefined);
    render(<CardsManager onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole('button', { name: '삼성카드 삭제' }));
    fireEvent.click(await screen.findByRole('button', { name: '삭제' }));
    expect(await screen.findByText(/카드 설정을 삭제했습니다. 계좌와 거래 기록은 그대로입니다/)).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('비활성 카드: 과거 명세서는 후보 요청 없이 보이고 새 명세서는 막히며, 기존 명세서 납부 창은 열린다', async () => {
    const inactive = { ...CARD, active: false };
    m.getCards.mockResolvedValue([inactive]);
    m.getCardStatements.mockResolvedValue([STMT]);
    m.getStatementPaymentCandidates.mockResolvedValue([{ transaction_id: 21, occurred_on: '2027-01-13', amount: 30_000, from_account_id: 1, memo: null }]);
    render(<CardsManager onChanged={onChanged} />);
    expect(await screen.findByText('비활성')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '과거 명세서 보기' }));
    expect(await screen.findByText(/비활성 카드입니다. 과거 명세서 조회와 기존 명세서 납부는 가능/)).toBeTruthy();
    expect(await screen.findByText('2027-01-13')).toBeTruthy();
    expect(m.getCardCandidates).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '명세서 확정' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '납부 기록·연결' }));
    await waitFor(() => expect(m.getStatementPaymentCandidates).toHaveBeenCalledWith(5));
  });

  it('후보 조회가 실패해도 과거 명세서 이력은 숨기지 않는다', async () => {
    m.getCardStatements.mockResolvedValue([STMT]);
    m.getCardCandidates.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '같은 채무 계좌를 쓰는 카드가 둘 이상' })));
    await openStatementsWithoutWait();
    expect(await screen.findByText(/승인 후보를 불러오지 못했습니다/)).toBeTruthy();
    expect(await screen.findByText('2027-01-13')).toBeTruthy();
  });

  it('납부 창은 카드 현재 설정이 아니라 명세서에 저장된 출금 계좌로 보내고, 오류는 창 안에서 입력과 함께 보인다', async () => {
    m.getCards.mockResolvedValue([{ ...CARD, settlement_account_id: 3 }]);          // 카드는 신한으로 바뀜
    m.getCardStatements.mockResolvedValue([{ ...STMT, settlement_account_id: 1, account_basis_legacy: true }]);   // 명세서는 KB국민 기준
    m.payCardStatement.mockRejectedValue(new ApiError(409, JSON.stringify({ detail: '확인한 미납액 또는 납부 이력이 현재와 달라 저장하지 않았습니다.' })));
    await openStatementsWithoutWait();
    expect(await screen.findByText('이관 기준')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '납부 기록·연결' }));
    expect(await screen.findByText(/출금 계좌\(이 명세서 기준\)/)).toBeTruthy();
    type('납부일 YYYY-MM-DD', '2027-01-13');
    type('납부 금액', '15000');
    fireEvent.click(screen.getByRole('button', { name: '납부 기록' }));
    await waitFor(() => expect(m.payCardStatement).toHaveBeenCalledWith(5, expect.objectContaining({ mode: 'create', from_account_id: 1 })));
    const alerts = await screen.findAllByText(/납부 기록 실패: 확인한 미납액 또는 납부 이력이 현재와 달라/);
    expect(alerts.some(a => a.closest('.ant-modal') !== null)).toBe(true);            // 납부 창 안에서도 이유가 보인다
    expect((screen.getByPlaceholderText('납부 금액') as HTMLInputElement).value).toBe('15000');   // 입력 유지
  });

  it('대시보드 출금 계좌: 편집으로 카드 설정이 바뀌어도 과거 미납은 명세서가 저장한 계좌로, 기준이 여럿이면 단정하지 않는다', () => {
    const edited = { ...CARD, settlement_account_id: 3 };
    const one = buildCardSummaries([edited], [{ ...STMT, settlement_account_id: 1 } as never]);
    expect(one[0].settlementAccountIds).toEqual(['1']);
    const many = buildCardSummaries([edited], [
      { ...STMT, settlement_account_id: 1 } as never, { ...STMT, id: 6, settlement_account_id: 3 } as never,
    ]);
    expect(many[0].settlementAccountIds).toEqual(['1', '3']);
    expect(many[0].settlementAccountId).toBe('');
    const none = buildCardSummaries([edited], [{ ...STMT, remaining_amount: 0, paid_amount: 45_000, status: 'paid' } as never]);
    expect(none[0].settlementAccountIds).toEqual(['3']);                   // 미납이 없으면 현재 카드 설정
  });
});
