import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';

vi.mock('../api', () => ({
  getIngestionEvents: vi.fn(),
  getAccounts: vi.fn(),
  ingestNotification: vi.fn(),
  ignoreIngestionEvent: vi.fn(),
}));

import * as api from '../api';
import { IngestionManager } from '../components/manage/IngestionManager';
import { ReviewQueue } from '../components/ReviewQueue';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const base = {
  source: 'kb_bank', approved_at: null, is_cancel: false, status: 'review',
  created_transaction_id: null, received_at: '2026-12-12T10:00:00Z',
};
const TRANSFER = {
  ...base, id: 1, external_key: 'T1', merchant: '합성이체', amount: 50000,
  review_note: 'internal_transfer_candidate; 내 계좌 간 이체로 보입니다. 출금·입금 계좌를 확인한 뒤 거래 관리에서 이체로 기록하세요',
};
// 사람이 읽는 문장에 코드와 비슷한 단어가 있어도 정확한 코드가 없으면 일반 항목이다.
const NORMAL = {
  ...base, id: 2, external_key: 'N1', merchant: '합성식당', amount: 3200,
  review_note: 'account_id missing — manual review required',
};
const LOOKALIKE = {
  ...base, id: 3, external_key: 'L1', merchant: '합성비슷', amount: 900,
  review_note: '이체 internal_transfer_candidate_x 메모',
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
  m.getAccounts.mockResolvedValue([{ id: 1, name: '합성A', kind: 'checking', active: true }]);
  m.getIngestionEvents.mockImplementation(async (s?: string) =>
    s === 'review' ? [TRANSFER, NORMAL, LOOKALIKE] : []);
});
afterEach(cleanup);

describe('IngestionManager 내부이체 후보', () => {
  it('이체 후보는 안내가 보이고 거래 생성 버튼이 없다. 일반 항목은 유지', async () => {
    render(<IngestionManager />);
    await screen.findByText('합성이체');
    expect(screen.getByText(/거래 관리에서 이체로 기록/)).toBeTruthy();
    // 일반 2건(NORMAL, LOOKALIKE)만 거래 생성 버튼
    expect(screen.getAllByRole('button', { name: '거래 생성' })).toHaveLength(2);
    // 무시는 모두 유지
    expect(screen.getAllByRole('button', { name: '무시' })).toHaveLength(3);
    expect(m.ingestNotification).not.toHaveBeenCalled();
  });
});

describe('ReviewQueue 내부이체 후보', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (String(url).includes('/ingestion/') ? [TRANSFER, NORMAL, LOOKALIKE] : [{ id: 1, name: '합성A', kind: 'checking' }]),
      text: async () => '',
    })));
  });

  it('이체 후보는 안내가 보이고 수동 등록 버튼이 없다. 일반 항목은 유지', async () => {
    render(<ReviewQueue />);
    await screen.findByText('합성이체');
    await waitFor(() => expect(screen.getAllByRole('button', { name: /수동 등록/ })).toHaveLength(2));
    expect(screen.getAllByText(/거래 관리에서 이체로 기록/).length).toBeGreaterThan(0);
    const posts = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(c => (c[1] as RequestInit | undefined)?.method === 'POST');
    expect(posts).toHaveLength(0);
  });
});
