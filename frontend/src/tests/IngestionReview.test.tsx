import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, within } from '@testing-library/react';

vi.mock('../api', () => ({
  getIngestionEvents: vi.fn(),
  getAccounts: vi.fn(),
  ingestNotification: vi.fn(),
  ignoreIngestionEvent: vi.fn(),
  confirmTransfer: vi.fn(),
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
  review_note: 'internal_transfer_candidate; 내 계좌 간 이체로 보입니다. 출금·입금 계좌를 확인한 뒤 이체 확정을 눌러 기록하세요',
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
  it('이체 후보는 확정 버튼이 있고 거래 생성 버튼이 없다. 일반 항목은 유지', async () => {
    render(<IngestionManager />);
    await screen.findByText('합성이체');
    expect(screen.getByText(/이체 확정을 눌러 기록/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '이체 확정' })).toHaveLength(1);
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

  it('이체 후보는 확정 버튼이 있고 수동 등록 버튼이 없다. 일반 항목은 유지', async () => {
    render(<ReviewQueue />);
    await screen.findByText('합성이체');
    await waitFor(() => expect(screen.getAllByRole('button', { name: /수동 등록/ })).toHaveLength(2));
    expect(screen.getAllByText(/이체 확정을 눌러 기록/).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: '이체 확정' })).toHaveLength(1);
    const posts = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter(c => (c[1] as RequestInit | undefined)?.method === 'POST');
    expect(posts).toHaveLength(0);
  });
});

const ACCOUNTS = [
  { id: 1, name: '합성A', kind: 'checking', active: true },
  { id: 2, name: '합성B', kind: 'checking', active: true },
  { id: 3, name: '합성옛계좌', kind: 'checking', active: false },
];
const DATED = { ...TRANSFER, approved_at: '2026-12-12T10:00:00+09:00' };
const DONE = { ...DATED, status: 'processed', created_transaction_id: 77 };
const CONFLICT = new Error(JSON.stringify({ detail: {
  code: 'existing_transfer', message: '같은 계좌 방향·금액·발생일의 기존 이체가 있습니다',
  candidates: [{ id: 55, amount: 50000, occurred_on: '2026-12-12', from_account_id: 1, to_account_id: 2, merchant: null, memo: '합성수동' }],
} }));

function pick(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
function fillBasic() {
  pick('출금계좌', '1');
  pick('입금계좌', '2');
}
async function openModal() {
  fireEvent.click(await screen.findByRole('button', { name: '이체 확정' }));
  return screen.findByRole('dialog');
}

// 확정 전에는 [이체후보, 일반], 확정 후에는 [일반]만 돌려주는 가짜 서버 상태.
const server = { confirmed: false };
const reviewList = () => (server.confirmed ? [NORMAL] : [DATED, NORMAL]);

// 두 검토 화면이 같은 입력·결과를 제공하는지 같은 시나리오로 확인한다.
const screens: [string, (onChanged: () => void) => void, () => void][] = [
  ['IngestionManager', onChanged => { render(<IngestionManager onChanged={onChanged} />); }, () => {
    m.getAccounts.mockResolvedValue(ACCOUNTS);
    m.getIngestionEvents.mockImplementation(async (s?: string) => (s === 'review' ? reviewList() : []));
  }],
  ['ReviewQueue', onChanged => { render(<ReviewQueue onChanged={onChanged} />); }, () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (String(url).includes('/ingestion/') ? reviewList() : ACCOUNTS),
      text: async () => '',
    })));
  }],
];

describe.each(screens)('%s 이체 확정 창', (_name, mount, setup) => {
  const onChanged = vi.fn<() => void>();
  beforeEach(() => { server.confirmed = false; setup(); });

  it('기본값(금액·발생일)을 보여주고, 확인 후 새 이체로 기록하면 목록과 재정현황을 갱신한다', async () => {
    m.confirmTransfer.mockImplementation(async () => { server.confirmed = true; return DONE; });
    mount(onChanged);
    const dlg = within(await openModal());
    expect((dlg.getByLabelText('금액') as HTMLInputElement).value).toBe('50000');
    expect((dlg.getByLabelText('발생일') as HTMLInputElement).value).toBe('2026-12-12');
    expect(dlg.queryByText('합성옛계좌')).toBeNull();
    fillBasic();
    expect(dlg.getByText(/합성A → 합성B, 50,000원/)).toBeTruthy();
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    await waitFor(() => expect(m.confirmTransfer).toHaveBeenCalledTimes(1));
    expect(m.confirmTransfer).toHaveBeenCalledWith(1, {
      from_account_id: 1, to_account_id: 2, amount: 50000, occurred_on: '2026-12-12',
      mode: 'create', allow_duplicate: false,
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // 검토 목록을 다시 조회해 처리된 항목이 빠진다
    await waitFor(() => expect(screen.queryByText('합성이체')).toBeNull());
    expect(screen.getByText('합성식당')).toBeTruthy();
  });

  it('동일 계좌·0원·날짜 누락은 요청 없이 안내하고 입력을 유지한다', async () => {
    mount(onChanged);
    const dlg = within(await openModal());
    pick('출금계좌', '1'); pick('입금계좌', '1');
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    expect(await dlg.findByText(/서로 달라야/)).toBeTruthy();
    pick('입금계좌', '2'); pick('금액', '0');
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    expect(await dlg.findByText(/0보다 큰 원 단위 정수/)).toBeTruthy();
    pick('금액', '50000'); pick('발생일', '');
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    expect(await dlg.findByText(/발생일을 입력/)).toBeTruthy();
    expect(m.confirmTransfer).not.toHaveBeenCalled();
    expect((dlg.getByLabelText('출금계좌') as HTMLSelectElement).value).toBe('1');
  });

  it('저장 중 반복 클릭은 한 번만 요청한다', async () => {
    let resolve!: (v: unknown) => void;
    m.confirmTransfer.mockImplementation(() => new Promise(r => { resolve = r; }));
    mount(onChanged);
    const dlg = within(await openModal());
    fillBasic();
    const btn = dlg.getByRole('button', { name: '새 이체로 기록' });
    fireEvent.click(btn); fireEvent.click(btn); fireEvent.click(btn);
    expect(m.confirmTransfer).toHaveBeenCalledTimes(1);
    resolve(DONE);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('저장이 거절되면 이유를 보여주고 입력값을 유지하며 처리 완료로 바꾸지 않는다', async () => {
    m.confirmTransfer.mockRejectedValue(new Error(JSON.stringify({ detail: '존재하며 사용 중인 계좌만 선택할 수 있습니다' })));
    mount(onChanged);
    const dlg = within(await openModal());
    fillBasic();
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    expect(await dlg.findByText(/사용 중인 계좌만/)).toBeTruthy();
    expect((dlg.getByLabelText('금액') as HTMLInputElement).value).toBe('50000');
    expect((dlg.getByLabelText('입금계좌') as HTMLSelectElement).value).toBe('2');
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('취소하면 요청도 갱신도 없다', async () => {
    mount(onChanged);
    const dlg = within(await openModal());
    fireEvent.click(dlg.getByRole('button', { name: '취소' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(m.confirmTransfer).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('같은 이체가 이미 있으면 기존 이체 연결을 제시하고, 직접 고른 거래에만 연결한다', async () => {
    m.confirmTransfer.mockRejectedValueOnce(CONFLICT).mockResolvedValueOnce({ ...DONE, created_transaction_id: 55 });
    mount(onChanged);
    const dlg = within(await openModal());
    fillBasic();
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    expect(await dlg.findByText(/거래 #55/)).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    fireEvent.click(dlg.getByRole('button', { name: '기존 이체에 연결' }));
    await waitFor(() => expect(m.confirmTransfer).toHaveBeenCalledTimes(2));
    expect(m.confirmTransfer).toHaveBeenLastCalledWith(1, {
      from_account_id: 1, to_account_id: 2, amount: 50000, occurred_on: '2026-12-12',
      mode: 'link', existing_transaction_id: 55,
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('별개의 이체임을 명시적으로 재확인하면 allow_duplicate로 새로 기록한다', async () => {
    m.confirmTransfer.mockRejectedValueOnce(CONFLICT).mockResolvedValueOnce(DONE);
    mount(onChanged);
    const dlg = within(await openModal());
    fillBasic();
    fireEvent.click(dlg.getByRole('button', { name: '새 이체로 기록' }));
    await dlg.findByText(/거래 #55/);
    fireEvent.click(dlg.getByRole('button', { name: '별개의 이체로 새로 기록' }));
    await waitFor(() => expect(m.confirmTransfer).toHaveBeenCalledTimes(2));
    expect(m.confirmTransfer).toHaveBeenLastCalledWith(1, expect.objectContaining({ mode: 'create', allow_duplicate: true }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it('일반 항목에는 이체 확정 버튼이 없다', async () => {
    mount(onChanged);
    await screen.findByText('합성이체');
    expect(screen.getAllByRole('button', { name: '이체 확정' })).toHaveLength(1);
  });
});
