import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { setBackupCsrfToken } from '../api/client';
import { previewLedgerReset, resetLedger } from '../api';

// 전체 장부 삭제 API 함수의 fetch 계약. 모든 값은 가상 합성 예시이며 실제 서버·쿠키를 쓰지 않는다.
const TABLES = [
  'categories', 'accounts', 'transactions', 'ledger_entries', 'cards', 'card_statements', 'card_statement_items',
  'budget_periods', 'budget_allocations', 'budget_movements', 'budget_close_snapshots', 'budget_correction_operations',
  'budget_correction_events', 'budget_correction_entries', 'subscriptions', 'payment_plans', 'purchase_goals',
  'purpose_funds', 'obligations', 'ingestion_events',
];
const mkTables = (over: Record<string, number> = {}) => Object.fromEntries(TABLES.map(t => [t, over[t] ?? 0]));
const mkPreview = (over: Record<string, unknown> = {}) => ({
  status: 'ok', tables: mkTables({ accounts: 2, transactions: 5 }), total_rows: 7, no_change: false,
  confirm_token: 'reset-tok-synthetic-1', expires_in_seconds: 600, message: '삭제 대상 건수입니다.', ...over,
});
const mkResult = (over: Record<string, unknown> = {}) => ({
  status: 'cleared', tables: mkTables({ accounts: 2, transactions: 5 }), total_rows: 7, message: '전체 장부를 삭제했습니다.',
  post_commit_verified: true, cleanup_error: false, ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const call = (f: ReturnType<typeof vi.fn>, i = 0) => f.mock.calls[i] as unknown as [string, RequestInit];
const PHRASE = '전체 장부 삭제';

beforeEach(() => { setBackupCsrfToken(null); });
afterEach(() => { vi.unstubAllGlobals(); setBackupCsrfToken(null); });

describe('전체 장부 삭제 API: 미리보기', () => {
  it('POST /backups/reset-preview, 빈 본문, 키·확인 헤더 없음, 같은 origin, no-store, CSRF 는 메모리 토큰만', async () => {
    setBackupCsrfToken('csrf-synthetic-1');
    const f = vi.fn(async () => json(mkPreview()));
    vi.stubGlobal('fetch', f);
    const p = await previewLedgerReset();
    expect(p.confirm_token).toBe('reset-tok-synthetic-1');
    expect(p.total_rows).toBe(7);
    expect(Object.keys(p.tables)).toHaveLength(20);
    const [url, init] = call(f);
    expect(url).toBe('/api/v1/backups/reset-preview');
    expect(init.method).toBe('POST');
    expect((init.body as Blob).size).toBe(0);
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
    const h = new Headers(init.headers);
    expect(h.get('X-API-Key')).toBeNull();
    expect(h.get('X-Ledger-Reset-Confirm')).toBeNull();
    expect(h.get('X-Ledger-Reset-Token')).toBeNull();
    expect(h.get('X-CSRF-Token')).toBe('csrf-synthetic-1');
  });

  it.each([
    ['status 가 ok 가 아님', { status: 'done' }],
    ['토큰 없음', { confirm_token: '' }],
    ['총합 불일치', { total_rows: 8 }],
    ['no_change 불일치', { no_change: true }],
    ['만료 시간 없음', { expires_in_seconds: 0 }],
    ['표 하나 누락', { tables: Object.fromEntries(Object.entries(mkTables()).slice(1)) }],
    ['표 하나 추가', { tables: { ...mkTables(), extra: 1 } }],
    ['음수 건수', { tables: mkTables({ accounts: -1 }), total_rows: -1 }],
    ['소수 건수', { tables: mkTables({ accounts: 1.5 }), total_rows: 1.5 }],
    ['tables 가 배열', { tables: [] }],
  ])('200 응답이어도 %s 이면 malformed(재전송 없음)', async (_n, over) => {
    const f = vi.fn(async () => json(mkPreview(over)));
    vi.stubGlobal('fetch', f);
    await expect(previewLedgerReset()).rejects.toMatchObject({ kind: 'malformed' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('own __proto__ 키로 20종을 치환한 응답은 거부한다', async () => {
    const body = JSON.parse(JSON.stringify(mkPreview()).replace('"accounts":2', '"__proto__":2'));
    vi.stubGlobal('fetch', vi.fn(async () => json(body)));
    await expect(previewLedgerReset()).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('서버 오류는 code·status 를 보존한다', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: { code: 'unsupported_structure', message: '구조' } }, 409)));
    await expect(previewLedgerReset()).rejects.toMatchObject({ kind: 'http', status: 409, code: 'unsupported_structure' });
  });
});

describe('전체 장부 삭제 API: 삭제 실행', () => {
  it('POST /backups/reset: 확인 헤더 + 삭제 토큰 + JSON 본문(입력 문구·확인), 키 헤더 없음', async () => {
    setBackupCsrfToken('csrf-synthetic-2');
    const f = vi.fn(async () => json(mkResult()));
    vi.stubGlobal('fetch', f);
    const r = await resetLedger('reset-tok-synthetic-1', PHRASE, true);
    expect(r.status).toBe('cleared');
    expect(r.total_rows).toBe(7);
    expect(r.post_commit_verified).toBe(true);
    expect(r.cleanup_error).toBe(false);
    const [url, init] = call(f);
    expect(url).toBe('/api/v1/backups/reset');
    expect(init.method).toBe('POST');
    const h = new Headers(init.headers);
    expect(h.get('X-Ledger-Reset-Confirm')).toBe('DELETE-LEDGER');
    expect(h.get('X-Ledger-Reset-Token')).toBe('reset-tok-synthetic-1');
    expect(h.get('Content-Type')).toBe('application/json');
    expect(h.get('X-CSRF-Token')).toBe('csrf-synthetic-2');
    expect(h.get('X-API-Key')).toBeNull();
    expect(JSON.parse(await (init.body as Blob).text())).toEqual({ confirm_phrase: PHRASE, acknowledged: true });
  });

  it('입력 문구가 다르거나 확인하지 않으면 요청을 보내지 않는다', async () => {
    const f = vi.fn(async () => json(mkResult()));
    vi.stubGlobal('fetch', f);
    await expect(resetLedger('t', '전체 장부 삭제 ', true)).rejects.toMatchObject({ kind: 'malformed', status: 0 });
    await expect(resetLedger('t', PHRASE, false)).rejects.toMatchObject({ kind: 'malformed', status: 0 });
    await expect(resetLedger('', PHRASE, true)).rejects.toMatchObject({ kind: 'malformed', status: 0 });
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ['status 가 cleared 아님', { status: 'restored' }],
    ['0건 삭제', { tables: mkTables(), total_rows: 0 }],
    ['총합 불일치', { total_rows: 9 }],
    ['post_commit_verified 누락', { post_commit_verified: undefined }],
    ['cleanup_error 가 문자열', { cleanup_error: 'no' }],
    ['표 누락', { tables: { accounts: 7 }, total_rows: 7 }],
  ])('200 응답이어도 %s 이면 malformed 이며 자동 재전송하지 않는다', async (_n, over) => {
    const f = vi.fn(async () => json(mkResult(over)));
    vi.stubGlobal('fetch', f);
    await expect(resetLedger('t', PHRASE, true)).rejects.toMatchObject({ kind: 'malformed' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('JSON 이 아닌 성공 응답은 malformed', async () => {
    const f = vi.fn(async () => new Response('<html>ok</html>', { status: 200 }));
    vi.stubGlobal('fetch', f);
    await expect(resetLedger('t', PHRASE, true)).rejects.toMatchObject({ kind: 'malformed' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('네트워크 실패는 kind network, 서버 오류는 code 보존, 어느 쪽도 재시도하지 않는다', async () => {
    const f = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', f);
    await expect(resetLedger('t', PHRASE, true)).rejects.toMatchObject({ kind: 'network', status: 0 });
    expect(f).toHaveBeenCalledTimes(1);
    const g = vi.fn(async () => json({ detail: { code: 'reset_outcome_unknown', message: '불명' } }, 500));
    vi.stubGlobal('fetch', g);
    await expect(resetLedger('t', PHRASE, true)).rejects.toMatchObject({ kind: 'http', status: 500, code: 'reset_outcome_unknown' });
    expect(g).toHaveBeenCalledTimes(1);
  });
});
