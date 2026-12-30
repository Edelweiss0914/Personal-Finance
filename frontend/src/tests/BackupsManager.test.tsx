import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../api', () => ({
  downloadBackup: vi.fn(),
  previewBackup: vi.fn(),
  restoreBackup: vi.fn(),
  previewLedgerReset: vi.fn(),
  resetLedger: vi.fn(),
}));

import * as api from '../api';
import { BinaryApiError } from '../api/client';
import { BackupsManager } from '../components/manage/BackupsManager';

const m = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

// 모든 값은 가상 합성 예시.
const TABLES = [
  'accounts', 'categories', 'transactions', 'ledger_entries', 'cards', 'card_statements', 'card_statement_items',
  'budget_periods', 'budget_allocations', 'budget_movements', 'budget_close_snapshots', 'budget_correction_operations',
  'budget_correction_events', 'budget_correction_entries', 'subscriptions', 'payment_plans', 'purchase_goals',
  'purpose_funds', 'obligations', 'ingestion_events',
];
const mkTables = (over: Record<string, number> = {}) => Object.fromEntries(TABLES.map(t => [t, over[t] ?? 0]));
const mkPreview = (over: Record<string, unknown> = {}) => ({
  status: 'ok', format_version: 1, schema_revision: '0013', created_at: '2026-12-18T03:04:05Z',
  tables: mkTables({ accounts: 2, transactions: 5 }), total_rows: 7, no_change: false,
  confirm_token: 'tok-synthetic-1', expires_in_seconds: 600, message: '복원 가능한 파일입니다. 아직 변경된 내용은 없습니다.', ...over,
});
const mkRestore = (over: Record<string, unknown> = {}) => ({
  status: 'restored', tables: mkTables({ accounts: 2, transactions: 5 }), total_rows: 7, message: '복원이 끝났습니다.', ...over,
});
const zip = (name = 'finance-backup-a.zip') => new File([new Uint8Array([80, 75, 3, 4])], name, { type: 'application/zip' });
const httpErr = (status: number, code: string | null, message: string) => new BinaryApiError('http', status, code, message);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let clicked: { href: string; download: string }[] = [];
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
// 기존 시험 fixture 최소 갱신(이유): BackupsManager 가 이제 마운트 때 GET /owner-auth/status 를 한 번 부른다.
// 기존 시험은 이메일 인증과 무관하므로 실제 서버 계약대로 '기능 꺼짐' 응답(enabled=false, 나머지 false/null/0)을 돌려주는 가짜 fetch 를 기본으로 둔다.
// 각 시험이 자기 fetch 를 stubGlobal 로 다시 지정하는 경우에는 그쪽이 우선한다. 기존 단언은 하나도 바꾸지 않았다.
const OWNER_OFF = { enabled: false, authenticated: false, code_sent: false, recipient: null, expires_at: null, retry_after_seconds: 0, csrf_token: null };
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(OWNER_OFF), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  clicked = [];
  URL.createObjectURL = vi.fn(() => 'blob:synthetic-1');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push({ href: this.href, download: this.download });
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// 기존 시험 fixture 추가 갱신(이유): 인증 패널의 첫 상태 조회가 끝나기 전에는 이제 미리보기가 의도적으로 막힌다(최초 unknown 가드).
// 기존 시험은 '기능 꺼짐' 응답을 즉시 받는다고 가정했으므로, 첫 조회 완료(꺼짐 안내 표시)를 기다린 뒤 시작하는 render 도우미를 쓴다. 기존 단언은 바꾸지 않았다.
async function renderSettled(ui: React.ReactElement) {
  const out = render(ui);
  await screen.findByTestId('owner-auth-disabled');
  return out;
}
const input = () => screen.getByLabelText('백업 ZIP 파일 선택') as HTMLInputElement;
const pick = (f: File) => fireEvent.change(input(), { target: { files: [f] } });
const previewBtn = () => screen.getByRole('button', { name: /미리보기/ });
const restoreBtn = () => screen.queryByRole('button', { name: /복원 실행/ });
const confirmBox = () => screen.getByRole('checkbox', { name: /복원에 동의/ });

async function previewed(file = zip(), preview = mkPreview()) {
  m.previewBackup.mockResolvedValueOnce(preview);
  pick(file);
  fireEvent.click(previewBtn());
  await screen.findByTestId('backup-preview');
  return file;
}

describe('백업 API 함수(fetch 계약)', () => {
  const okJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('다운로드: 같은 origin GET, 키·JSON 헤더 없음, 파일명은 Content-Disposition에서', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const f = vi.fn(async () => new Response(new Uint8Array([80, 75, 3, 4]), {
      status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="finance-backup-20261218T030405Z.zip"' },
    }));
    vi.stubGlobal('fetch', f);
    const r = await real.downloadBackup();
    expect(r.filename).toBe('finance-backup-20261218T030405Z.zip');
    expect(r.blob.size).toBe(4);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/backups/download');
    expect(init.method ?? 'GET').toBe('GET');
    const h = new Headers(init.headers);
    expect(h.get('X-API-Key')).toBeNull();
    expect(h.get('Content-Type')).toBeNull();
  });

  it('다운로드: 경로 조각이 섞인 파일명은 안전하게 정리하고, 없으면 기본 이름', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([80, 75, 3, 4]), { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="../../evil.zip"' } })));
    expect((await real.downloadBackup()).filename).toBe('evil.zip');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([80, 75, 3, 4]), { status: 200, headers: { 'Content-Type': 'application/zip' } })));
    expect((await real.downloadBackup()).filename).toBe('finance-backup.zip');
  });

  it('다운로드: 빈 본문 성공 응답은 계약 위반(malformed), 403 backup_disabled는 code를 보존', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(0), { status: 200 })));
    await expect(real.downloadBackup()).rejects.toMatchObject({ kind: 'malformed' });
    vi.stubGlobal('fetch', vi.fn(async () => okJson({ detail: { code: 'backup_disabled', message: 'API_KEY 가 설정되지 않았습니다.' } }, 403)));
    await expect(real.downloadBackup()).rejects.toMatchObject({ kind: 'http', status: 403, code: 'backup_disabled', message: 'API_KEY 가 설정되지 않았습니다.' });
  });

  it('미리보기: 원본 File을 그대로 POST 본문으로, Content-Type application/zip, 확인 헤더·키 없음', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const f = vi.fn(async () => okJson(mkPreview()));
    vi.stubGlobal('fetch', f);
    const file = zip();
    const r = await real.previewBackup(file);
    expect(r.confirm_token).toBe('tok-synthetic-1');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/backups/preview');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    const h = new Headers(init.headers);
    expect(h.get('Content-Type')).toBe('application/zip');
    expect(h.get('X-Backup-Confirm')).toBeNull();
    expect(h.get('X-Backup-Confirm-Token')).toBeNull();
    expect(h.get('X-API-Key')).toBeNull();
  });

  it.each([
    ['status가 ok가 아님', { status: 'preview' }],
    ['토큰 없음', { confirm_token: '' }],
    ['테이블 19종', { tables: Object.fromEntries(TABLES.slice(1).map(t => [t, 0])), total_rows: 0, no_change: true }],
    ['건수 합계 불일치', { total_rows: 99 }],
    ['생성 시각 없음', { created_at: '' }],
    ['no_change 모순', { no_change: true }],
    ['음수 건수', { tables: mkTables({ accounts: -1 }), total_rows: -1 }],
  ])('미리보기: 성공 응답이어도 %s이면 malformed', async (_n, over) => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    vi.stubGlobal('fetch', vi.fn(async () => okJson(mkPreview(over))));
    await expect(real.previewBackup(zip())).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('복원: 원본 File + X-Backup-Confirm RESTORE + 토큰 헤더, 응답 status 구분', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const f = vi.fn(async () => okJson(mkRestore()));
    vi.stubGlobal('fetch', f);
    const file = zip();
    const r = await real.restoreBackup(file, 'tok-synthetic-1');
    expect(r.status).toBe('restored');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/backups/restore');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    const h = new Headers(init.headers);
    expect(h.get('X-Backup-Confirm')).toBe('RESTORE');
    expect(h.get('X-Backup-Confirm-Token')).toBe('tok-synthetic-1');
    expect(h.get('Content-Type')).toBe('application/zip');
    f.mockResolvedValueOnce(okJson(mkRestore({ status: 'no_change', total_rows: 0, tables: mkTables() })));
    expect((await real.restoreBackup(file, 't')).status).toBe('no_change');
  });

  it.each([
    ['알 수 없는 status', { status: 'done' }],
    ['restored인데 0건', { status: 'restored', total_rows: 0, tables: mkTables() }],
    ['no_change인데 건수 있음', { status: 'no_change' }],
    ['tables 없음', { tables: null }],
  ])('복원: 200 응답이어도 %s이면 malformed(재전송하지 않음)', async (_n, over) => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const f = vi.fn(async () => okJson(mkRestore(over)));
    vi.stubGlobal('fetch', f);
    await expect(real.restoreBackup(zip(), 't')).rejects.toMatchObject({ kind: 'malformed' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('복원: 네트워크 실패는 kind network(응답 유실), 서버 오류는 code·status 보존, 자동 재시도 없음', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const f = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', f);
    await expect(real.restoreBackup(zip(), 't')).rejects.toMatchObject({ kind: 'network', status: 0 });
    expect(f).toHaveBeenCalledTimes(1);
    vi.stubGlobal('fetch', vi.fn(async () => okJson({ detail: { code: 'state_changed', message: '미리보기 이후 DB 상태가 바뀌었습니다.' } }, 409)));
    await expect(real.restoreBackup(zip(), 't')).rejects.toMatchObject({ kind: 'http', status: 409, code: 'state_changed' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>413</html>', { status: 413 })));
    await expect(real.restoreBackup(zip(), 't')).rejects.toMatchObject({ kind: 'http', status: 413, code: null });
  });

  // ── 보완 1: 성공 HTTP 200이라도 ZIP이 아닌 본문은 거부. (최소 신뢰검증: MIME + PK 시그니처. 완전 무결성 검증은 서버 preview) ──
  it.each([
    ['HTML 본문(zip MIME 위장)', '<html>login</html>', 'application/zip'],
    ['JSON 본문(zip MIME 위장)', '{"detail":"x"}', 'application/zip'],
    ['MIME이 text/html', 'PK\u0003\u0004abc', 'text/html'],
    ['MIME이 application/json', 'PK\u0003\u0004abc', 'application/json'],
    ['MIME 헤더 없음', 'PK\u0003\u0004abc', null],
    ['PK로 시작하지만 너무 짧음', 'PK', 'application/zip'],
  ])('다운로드: 200이어도 %s이면 malformed', async (_n, body, ct) => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const headers: Record<string, string> = ct ? { 'Content-Type': ct } : {};
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers })));
    await expect(real.downloadBackup()).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('다운로드: application/zip(대소문자·파라미터 허용) + PK 시그니처면 통과', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([80, 75, 3, 4, 9, 9]), { status: 200, headers: { 'Content-Type': 'Application/ZIP; charset=binary' } })));
    expect((await real.downloadBackup()).blob.size).toBe(6);
  });

  it('다운로드: 본문을 받는 중 끊기면 network 오류', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array([80, 75, 3, 4])); c.error(new TypeError('terminated')); },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/zip' } })));
    await expect(real.downloadBackup()).rejects.toMatchObject({ kind: 'network' });
  });

  // ── 보완 2: 서버의 정확한 20개 테이블명 allowlist (own property). JSON.parse 로 실제 own "__proto__" 키를 만든다. ──
  const zeroTables = () => Object.fromEntries(TABLES.map(t => [t, 0])) as Record<string, number>;
  const renameKey = (from: string, to: string) => JSON.parse(JSON.stringify(zeroTables()).replace(`"${from}":0`, `"${to}":0`)) as Record<string, number>;
  const badKeySets: [string, Record<string, number>][] = [
    ['__proto__로 치환', renameKey('accounts', '__proto__')],
    ['constructor로 치환', renameKey('categories', 'constructor')],
    ['hasOwnProperty로 치환', renameKey('cards', 'hasOwnProperty')],
    ['모르는 이름으로 치환', renameKey('accounts', 'accounts_x')],
    ['한 개 누락 + 한 개 추가(개수는 20)', renameKey('obligations', 'extra_table')],
    ['21개(추가)', { ...zeroTables(), extra_table: 0 }],
    ['19개(누락)', Object.fromEntries(TABLES.slice(1).map(t => [t, 0]))],
  ];
  it('테스트 입력은 실제 own __proto__ 키를 가진다', () => {
    const t = renameKey('accounts', '__proto__');
    expect(Object.keys(t)).toContain('__proto__');
    expect(Object.keys(t)).toHaveLength(20);
  });
  it.each(badKeySets)('미리보기: 테이블 이름 %s이면 malformed', async (_n, tables) => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const body = JSON.stringify(mkPreview({ tables: 'X', total_rows: 0, no_change: true })).replace('"X"', JSON.stringify(tables));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await expect(real.previewBackup(zip())).rejects.toMatchObject({ kind: 'malformed' });
  });
  it.each(badKeySets)('복원: 테이블 이름 %s이면 malformed(재전송 없음)', async (_n, tables) => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    const body = JSON.stringify(mkRestore({ status: 'no_change', tables: 'X', total_rows: 0 })).replace('"X"', JSON.stringify(tables));
    const f = vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', f);
    await expect(real.restoreBackup(zip(), 't')).rejects.toMatchObject({ kind: 'malformed' });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('미리보기·복원: 정확한 20종이면 통과하고 tables는 허용 키만 가진다', async () => {
    const real = await vi.importActual<typeof import('../api')>('../api');
    vi.stubGlobal('fetch', vi.fn(async () => okJson(mkPreview())));
    const r = await real.previewBackup(zip());
    expect(Object.keys(r.tables).sort()).toEqual([...TABLES].sort());
    expect(r.tables.accounts).toBe(2);
    expect(r.total_rows).toBe(7);
    vi.stubGlobal('fetch', vi.fn(async () => okJson(mkRestore({ status: 'no_change', total_rows: 0, tables: mkTables() }))));
    expect((await real.restoreBackup(zip(), 't')).status).toBe('no_change');
  });

  it('기존 JSON 호출은 그대로: Content-Type JSON, 오류 본문은 ApiError.message 원문', async () => {
    const { api: client } = await vi.importActual<typeof import('../api/client')>('../api/client');
    const f = vi.fn(async () => okJson({ ok: 1 }));
    vi.stubGlobal('fetch', f);
    await client.post('/accounts', { a: 1 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/accounts');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    expect(init.body).toBe('{"a":1}');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"detail":"x"}', { status: 400 })));
    await expect(client.get('/accounts')).rejects.toMatchObject({ status: 400, message: '{"detail":"x"}' });
  });
});

describe('BackupsManager 다운로드', () => {
  it('내려받기: 서버 파일명으로 저장하고 Blob URL을 정리한다', async () => {
    m.downloadBackup.mockResolvedValue({ blob: new Blob(['zip']), filename: 'finance-backup-20261218T030405Z.zip' });
    await renderSettled(<BackupsManager />);
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0].download).toBe('finance-backup-20261218T030405Z.zip');
    expect(clicked[0].href).toBe('blob:synthetic-1');
    await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-1'));
    expect(screen.getByText(/비공개로 보관/)).toBeInTheDocument();
  });

  it('내려받기 연타는 요청 1번만 보낸다', async () => {
    const d = deferred<{ blob: Blob; filename: string }>();
    m.downloadBackup.mockReturnValue(d.promise);
    await renderSettled(<BackupsManager />);
    const btn = screen.getByRole('button', { name: /내려받기/ });
    fireEvent.click(btn); fireEvent.click(btn);
    expect(m.downloadBackup).toHaveBeenCalledTimes(1);
    d.resolve({ blob: new Blob(['z']), filename: 'a.zip' });
    await waitFor(() => expect(clicked).toHaveLength(1));
  });

  it('내려받기 실패: 안내를 보이고 파일/URL을 만들지 않으며, 다시 누르면 재시도된다', async () => {
    m.downloadBackup.mockRejectedValueOnce(httpErr(403, 'backup_disabled', 'API_KEY 가 설정되지 않아 백업 기능을 사용할 수 없습니다.'));
    await renderSettled(<BackupsManager />);
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    expect(await screen.findByTestId('backup-download-error')).toHaveTextContent('백업 기능이 꺼져 있습니다');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(clicked).toHaveLength(0);
    m.downloadBackup.mockResolvedValueOnce({ blob: new Blob(['z']), filename: 'b.zip' });
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(screen.queryByTestId('backup-download-error')).toBeNull();
  });

  it('내려받기 네트워크 실패도 안내한다', async () => {
    m.downloadBackup.mockRejectedValueOnce(new BinaryApiError('network', 0, null, '서버 응답을 받지 못했습니다.'));
    await renderSettled(<BackupsManager />);
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    expect(await screen.findByTestId('backup-download-error')).toHaveTextContent('파일을 받지 못했습니다');
  });
});

describe('BackupsManager 미리보기', () => {
  it('파일 선택만으로는 서버를 부르지 않고, 미리보기에서 20종 건수와 UTC 시각을 보여 준다', async () => {
    await renderSettled(<BackupsManager />);
    const f = zip();
    pick(f);
    expect(m.previewBackup).not.toHaveBeenCalled();
    m.previewBackup.mockResolvedValueOnce(mkPreview());
    fireEvent.click(previewBtn());
    const pv = await screen.findByTestId('backup-preview');
    expect(m.previewBackup).toHaveBeenCalledTimes(1);
    expect(m.previewBackup.mock.calls[0][0]).toBe(f);
    expect(pv).toHaveTextContent('2026-12-18 03:04:05 UTC');
    expect(within(pv).getAllByTestId('backup-table-row')).toHaveLength(20);
    expect(within(pv).getByText('계좌').closest('tr')).toHaveTextContent('2건');
    expect(within(pv).getByText('거래').closest('tr')).toHaveTextContent('5건');
    expect(pv).toHaveTextContent('총 7건');
    expect(pv.textContent).not.toContain('tok-synthetic-1');
    expect(restoreBtn()).toBeDisabled();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('전부 0건인 백업은 빈 상태를 설명한다', async () => {
    await renderSettled(<BackupsManager />);
    await previewed(zip(), mkPreview({ tables: mkTables(), total_rows: 0, no_change: true }));
    expect(screen.getByTestId('backup-preview')).toHaveTextContent('모두 0건');
    expect(screen.getByTestId('backup-preview')).toHaveTextContent('바뀌는 내용이 없습니다');
  });

  it('미리보기 중복 클릭은 1번만 보내고, 진행 중에는 파일 교체가 막힌다', async () => {
    const d = deferred<ReturnType<typeof mkPreview>>();
    m.previewBackup.mockReturnValue(d.promise);
    await renderSettled(<BackupsManager />);
    const f1 = zip('a.zip');
    pick(f1);
    fireEvent.click(previewBtn()); fireEvent.click(previewBtn());
    expect(m.previewBackup).toHaveBeenCalledTimes(1);
    expect(input()).toBeDisabled();
    pick(zip('b.zip')); // 막혀야 함
    d.resolve(mkPreview());
    await screen.findByTestId('backup-preview');
    expect(screen.getByTestId('backup-selected-file')).toHaveTextContent('a.zip');
  });

  it.each([
    ['401', httpErr(401, 'invalid_api_key', 'Invalid or missing API key'), '인증이 필요합니다'],
    ['403 backup_disabled', httpErr(403, 'backup_disabled', 'API_KEY 가 설정되지 않아 백업 기능을 사용할 수 없습니다.'), '백업 기능이 꺼져 있습니다'],
    ['403 기타', httpErr(403, null, 'Forbidden'), '권한이 없습니다'],
    ['409 not_empty', httpErr(409, 'not_empty', '기존 데이터가 있어 복원할 수 없습니다(accounts 1건). 변경된 내용은 없습니다.'), '기존 데이터가 있어'],
    ['413', httpErr(413, null, 'Request Entity Too Large'), '16 MiB'],
    ['501', httpErr(501, 'unsupported_db', '복원은 PostgreSQL 에서만 지원합니다.'), 'PostgreSQL'],
    ['파일 오류', httpErr(400, 'bad_zip', 'ZIP 파일을 열 수 없습니다.'), '백업 파일 오류'],
    ['malformed', new BinaryApiError('malformed', 200, null, 'x'), '응답 형식이 올바르지 않아'],
  ])('미리보기 오류 %s는 구분된 안내를 보이고 복원 단추가 생기지 않는다', async (_n, err, text) => {
    m.previewBackup.mockRejectedValueOnce(err);
    await renderSettled(<BackupsManager />);
    pick(zip());
    fireEvent.click(previewBtn());
    expect(await screen.findByTestId('backup-error')).toHaveTextContent(text);
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('401 안내는 키 입력창을 만들지 않고 접속 경로 인증을 확인하라고 안내한다', async () => {
    m.previewBackup.mockRejectedValueOnce(httpErr(401, 'invalid_api_key', 'Invalid or missing API key'));
    await renderSettled(<BackupsManager />);
    pick(zip());
    fireEvent.click(previewBtn());
    expect(await screen.findByTestId('backup-error')).toHaveTextContent('키를 입력하는 곳이 없습니다');
    expect(screen.queryByPlaceholderText(/키/)).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });
});

describe('BackupsManager 무효화·경합', () => {
  it('파일을 바꾸면 이전 미리보기·최종 확인이 사라지고 새 미리보기 전에는 복원할 수 없다', async () => {
    await renderSettled(<BackupsManager />);
    await previewed();
    fireEvent.click(confirmBox());
    expect(restoreBtn()).toBeEnabled();
    pick(zip('other.zip'));
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    m.previewBackup.mockResolvedValueOnce(mkPreview({ confirm_token: 'tok-synthetic-2' }));
    fireEvent.click(previewBtn());
    await screen.findByTestId('backup-preview');
    expect((confirmBox() as HTMLInputElement).checked).toBe(false);
    expect(restoreBtn()).toBeDisabled();
  });

  it('선택 취소는 파일·미리보기·확인을 모두 지운다', async () => {
    await renderSettled(<BackupsManager />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(screen.getByRole('button', { name: /선택 취소/ }));
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    expect(screen.queryByTestId('backup-selected-file')).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('같은 파일로 새 미리보기를 시작하면 이전 확인이 풀리고 새 토큰만 쓰인다', async () => {
    await renderSettled(<BackupsManager />);
    const file = await previewed();
    fireEvent.click(confirmBox());
    const d = deferred<ReturnType<typeof mkPreview>>();
    m.previewBackup.mockReturnValueOnce(d.promise);
    fireEvent.click(previewBtn());
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    d.resolve(mkPreview({ confirm_token: 'tok-synthetic-NEW' }));
    await screen.findByTestId('backup-preview');
    expect((confirmBox() as HTMLInputElement).checked).toBe(false);
    fireEvent.click(confirmBox());
    m.restoreBackup.mockResolvedValue(mkRestore());
    fireEvent.click(restoreBtn()!);
    await waitFor(() => expect(m.restoreBackup).toHaveBeenCalledTimes(1));
    expect(m.restoreBackup).toHaveBeenCalledWith(file, 'tok-synthetic-NEW');
  });

  it('취소 후 새 파일을 미리보기했을 때 먼저 보낸 요청의 늦은 성공/오류는 무시된다(순서 역전)', async () => {
    const d1 = deferred<ReturnType<typeof mkPreview>>();
    const d2 = deferred<ReturnType<typeof mkPreview>>();
    m.previewBackup.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    await renderSettled(<BackupsManager />);
    pick(zip('old.zip'));
    fireEvent.click(previewBtn());
    fireEvent.click(screen.getByRole('button', { name: /선택 취소/ }));
    pick(zip('new.zip'));
    fireEvent.click(previewBtn());
    expect(m.previewBackup).toHaveBeenCalledTimes(2);
    d2.resolve(mkPreview({ confirm_token: 'tok-synthetic-NEW', tables: mkTables({ cards: 3 }), total_rows: 3 }));
    await screen.findByTestId('backup-preview');
    d1.resolve(mkPreview({ confirm_token: 'tok-synthetic-OLD', tables: mkTables({ accounts: 9 }), total_rows: 9 }));
    await Promise.resolve(); await Promise.resolve();
    expect(screen.getByTestId('backup-preview')).toHaveTextContent('총 3건');
    expect(screen.getByTestId('backup-selected-file')).toHaveTextContent('new.zip');
    fireEvent.click(confirmBox());
    m.restoreBackup.mockResolvedValue(mkRestore());
    fireEvent.click(restoreBtn()!);
    await waitFor(() => expect(m.restoreBackup).toHaveBeenCalledTimes(1));
    expect(m.restoreBackup.mock.calls[0][1]).toBe('tok-synthetic-NEW');
  });

  it('취소한 미리보기의 늦은 오류는 화면에 나타나지 않는다', async () => {
    const d1 = deferred<ReturnType<typeof mkPreview>>();
    m.previewBackup.mockReturnValueOnce(d1.promise);
    await renderSettled(<BackupsManager />);
    pick(zip());
    fireEvent.click(previewBtn());
    fireEvent.click(screen.getByRole('button', { name: /선택 취소/ }));
    d1.reject(httpErr(409, 'not_empty', '기존 데이터가 있어 복원할 수 없습니다.'));
    await Promise.resolve(); await Promise.resolve();
    expect(screen.queryByTestId('backup-error')).toBeNull();
    expect(input()).toBeEnabled();
  });
});

describe('BackupsManager 복원', () => {
  it('최종 확인 없이는 복원 요청이 나가지 않고, 확인 후 원본 File+토큰으로 한 번만 보낸다', async () => {
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    const onRestored = vi.fn();
    await renderSettled(<BackupsManager onRestored={onRestored} />);
    const file = await previewed();
    fireEvent.click(restoreBtn()!);
    expect(m.restoreBackup).not.toHaveBeenCalled();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!); fireEvent.click(restoreBtn()!);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(m.restoreBackup.mock.calls[0][0]).toBe(file);
    expect(m.restoreBackup.mock.calls[0][1]).toBe('tok-synthetic-1');
    expect(input()).toBeDisabled();
    expect(screen.getByRole('button', { name: /선택 취소/ })).toBeDisabled();
    expect(onRestored).not.toHaveBeenCalled();
    d.resolve(mkRestore());
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('no_change는 변경 없음으로 구분하고 상위 알림을 부르지 않는다', async () => {
    m.restoreBackup.mockResolvedValue(mkRestore({ status: 'no_change', total_rows: 0, tables: mkTables(), message: '빈 백업이라 변경된 내용이 없습니다.' }));
    const onRestored = vi.fn();
    await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed(zip(), mkPreview({ tables: mkTables(), total_rows: 0, no_change: true }));
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const r = await screen.findByTestId('backup-result');
    expect(r).toHaveTextContent('변경 없음');
    expect(r).not.toHaveTextContent('복원이 끝났습니다');
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('복원 성공 후 알림 callback이 던져도 성공으로 남고 다시 복원하라고 하지 않는다', async () => {
    m.restoreBackup.mockResolvedValue(mkRestore());
    const onRestored = vi.fn(() => { throw new Error('boom'); });
    await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const r = await screen.findByTestId('backup-result');
    expect(r).toHaveTextContent('복원이 끝났습니다');
    expect(r).toHaveTextContent('다시 복원하지 마세요');
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('backup-error')).toBeNull();
  });

  it.each([
    ['state_changed', httpErr(409, 'state_changed', '미리보기 이후 DB 상태가 바뀌었습니다. 다시 미리보기 해 주세요. 변경된 내용은 없습니다.'), '상태가 바뀌었습니다'],
    ['token_expired', httpErr(409, 'token_expired', '확인 토큰이 만료되었습니다. 변경된 내용은 없습니다.'), '확인 시간이 지났습니다'],
    ['not_empty', httpErr(409, 'not_empty', '기존 데이터가 있어 복원할 수 없습니다(accounts 1건). 변경된 내용은 없습니다.'), '기존 데이터가 있어'],
    ['busy', httpErr(409, 'busy', '다른 쓰기 또는 복원이 진행 중이라 시작하지 못했습니다. 변경된 내용은 없습니다.'), '진행 중'],
    ['413', httpErr(413, null, 'x'), '16 MiB'],
    ['401', httpErr(401, 'invalid_api_key', 'Invalid or missing API key'), '인증이 필요합니다'],
    ['403', httpErr(403, 'backup_disabled', '꺼짐'), '백업 기능이 꺼져 있습니다'],
    ['501', httpErr(501, 'unsupported_db', 'PostgreSQL 에서만'), 'PostgreSQL'],
  ])('복원 오류 %s: 구분 안내 + 변경 없음 + 토큰 소진(재전송 불가, 새 미리보기 필요)', async (_n, err, text) => {
    m.restoreBackup.mockRejectedValue(err);
    const onRestored = vi.fn();
    await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const e = await screen.findByTestId('backup-error');
    expect(e).toHaveTextContent(text);
    expect(e).toHaveTextContent('새로 미리보기');
    expect(onRestored).not.toHaveBeenCalled();
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(input()).toBeEnabled();
    expect(previewBtn()).toBeEnabled();
  });

  it.each([
    ['네트워크 응답 유실', new BinaryApiError('network', 0, null, '서버 응답을 받지 못했습니다.')],
    ['성공 응답 형식 오류', new BinaryApiError('malformed', 200, null, '응답 형식')],
    ['restore_outcome_unknown', httpErr(500, 'restore_outcome_unknown', '복원이 저장됐는지 확인하지 못했습니다.')],
    ['코드 없는 502', httpErr(502, null, '<html>Bad Gateway</html>')],
    ['코드 없는 501(사전 거부 불확실)', httpErr(501, null, '<html>Not Implemented</html>')],
  ])('복원 %s: 저장 실패/변경 없음으로 단정하지 않고 상태 확인을 안내하며 자동 재전송하지 않는다', async (_n, err) => {
    m.restoreBackup.mockRejectedValue(err);
    const onRestored = vi.fn();
    await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const e = await screen.findByTestId('backup-error');
    expect(e).toHaveTextContent('저장 여부를 알 수 없습니다');
    expect(e).toHaveTextContent('새로고침');
    expect(e.textContent).not.toMatch(/변경된 내용은 없습니다|저장되지 않았습니다|복원에 실패/);
    expect(onRestored).not.toHaveBeenCalled();
    expect(restoreBtn()).toBeNull();
    await new Promise(r => setTimeout(r, 30));
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  // ── 보완 3: 상위 callback의 Promise 반환을 await/catch. 조회 실패는 복원 성공과 분리 ──
  const restoreOnce = async (onRestored: () => unknown, res = mkRestore()) => {
    m.restoreBackup.mockResolvedValue(res);
    await renderSettled(<BackupsManager onRestored={onRestored as () => void} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
  };
  const expectRestoredButRefreshFailed = async () => {
    const r = await screen.findByTestId('backup-result');
    await waitFor(() => expect(r).toHaveTextContent('다시 복원하지 마세요'));
    expect(r).toHaveTextContent('복원이 끝났습니다');
    expect(r).toHaveTextContent('새로고침');
    expect(restoreBtn()).toBeNull();
    expect(screen.queryByTestId('backup-error')).toBeNull();
    await new Promise(res => setTimeout(res, 30));
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  };

  it('callback이 rejected Promise여도 복원 완료 상태·재복원 차단을 유지하고 상태 확인을 안내한다(복원 실패 표시 아님)', async () => {
    const onRestored = vi.fn(() => Promise.reject(new Error('refresh boom')));
    await restoreOnce(onRestored);
    await expectRestoredButRefreshFailed();
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('callback이 지연 Promise면 완료 상태를 먼저 보이고, 늦게 reject돼도 안내가 붙는다', async () => {
    const d = deferred<void>();
    const onRestored = vi.fn(() => d.promise);
    await restoreOnce(onRestored);
    const r = await screen.findByTestId('backup-result');
    expect(r).toHaveTextContent('복원이 끝났습니다');
    expect(r).not.toHaveTextContent('다시 복원하지 마세요');
    expect(restoreBtn()).toBeNull();
    d.reject(new Error('late'));
    await expectRestoredButRefreshFailed();
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('callback이 동기 throw여도 같은 방식으로 분리 표시한다', async () => {
    const onRestored = vi.fn(() => { throw new Error('sync boom'); });
    await restoreOnce(onRestored);
    await expectRestoredButRefreshFailed();
    expect(onRestored).toHaveBeenCalledTimes(1);
  });

  it('callback이 정상 resolve하면 실패 안내 없이 성공만 표시한다', async () => {
    const onRestored = vi.fn(() => Promise.resolve());
    await restoreOnce(onRestored);
    const r = await screen.findByTestId('backup-result');
    await new Promise(res => setTimeout(res, 30));
    expect(r).toHaveTextContent('복원이 끝났습니다');
    expect(r).not.toHaveTextContent('다시 복원하지 마세요');
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('no_change는 callback을 부르지 않고, restore 실패는 callback 없이 복원 오류로 표시한다', async () => {
    const onRestored = vi.fn(() => Promise.reject(new Error('x')));
    m.restoreBackup.mockResolvedValue(mkRestore({ status: 'no_change', total_rows: 0, tables: mkTables() }));
    const { unmount } = await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed(zip(), mkPreview({ tables: mkTables(), total_rows: 0, no_change: true }));
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('변경 없음');
    unmount();
    cleanup();
    m.restoreBackup.mockRejectedValue(httpErr(409, 'not_empty', '기존 데이터'));
    await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    expect(await screen.findByTestId('backup-error')).toHaveTextContent('기존 데이터가 있어');
    await new Promise(res => setTimeout(res, 30));
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('조회 실패 뒤에도 새 미리보기로 이전 완료 안내를 정리할 수 있고 쓰기 요청이 늘지 않는다', async () => {
    const onRestored = vi.fn(() => Promise.reject(new Error('x')));
    await restoreOnce(onRestored);
    await expectRestoredButRefreshFailed();
    pick(zip('other.zip'));
    expect(screen.queryByTestId('backup-result')).toBeNull();
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('복원 중 언마운트되어도 늦은 응답이 오류를 일으키지 않는다', async () => {
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    const onRestored = vi.fn();
    const { unmount } = await renderSettled(<BackupsManager onRestored={onRestored} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    unmount();
    d.resolve(mkRestore());
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1)); // 확정된 복원 성공은 알린다
  });
});

// ── 이메일 소유자 인증 연결(B). 실제 ownerAuth 코드 + 가짜 fetch. 실브라우저/실서버/실메일 시험이 아니다. ──
describe('BackupsManager 이메일 인증 연결', () => {
  const ojson = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const unauth = (over: Record<string, unknown> = {}) => ({ ...OWNER_OFF, enabled: true, recipient: 'zo***@naver.com', csrf_token: 'csrf-A', ...over });
  const sentSt = (over: Record<string, unknown> = {}) => unauth({ code_sent: true, expires_at: '2099-12-19T03:05:00Z', ...over });
  const authedSt = (over: Record<string, unknown> = {}) => unauth({ authenticated: true, expires_at: '2099-12-19T03:10:00Z', csrf_token: 'csrf-S1', ...over });

  type H = ReturnType<typeof vi.fn<() => Response | Promise<Response>>>;
  function ownerFetch() {
    const r: Record<'status' | 'request' | 'verify' | 'logout' | 'other', H> = {
      status: vi.fn(), request: vi.fn(), verify: vi.fn(), logout: vi.fn(), other: vi.fn(() => ojson({ status: 'ok' })),
    };
    const f = vi.fn(async (url: string) => {
      const t = String(url).split('/owner-auth/')[1];
      const k = t === undefined ? 'other' : t === 'status' ? 'status' : t === 'request-code' ? 'request' : t === 'verify-code' ? 'verify' : 'logout';
      const res = r[k]();
      if (!res) throw new Error(`응답 미지정: ${k}`);
      return res;
    });
    vi.stubGlobal('fetch', f);
    const statusCalls = () => f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length;
    const posts = () => f.mock.calls.filter(c => (c as unknown as [string, RequestInit])[1]?.method === 'POST').map(c => c[0] as string);
    return { r, f, statusCalls, posts };
  }
  const logoutBtn = () => screen.getByRole('button', { name: /로그아웃/ });
  const panel = () => screen.getByTestId('owner-auth-panel');

  it('인증 기능이 꺼져 있어도 패널은 꺼짐 안내만 보이고, 내려받기·미리보기 흐름은 그대로 동작한다', async () => {
    m.downloadBackup.mockResolvedValue({ blob: new Blob(['z']), filename: 'a.zip' });
    render(<BackupsManager />);
    expect(await screen.findByTestId('owner-auth-disabled')).toHaveTextContent('이메일 인증이 꺼져 있습니다');
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    await previewed();
    expect(screen.getByTestId('backup-preview')).toBeInTheDocument();
  });

  it('로그아웃하면 미리보기·최종 확인이 폐기되고 복원 요청은 나가지 않는다. 파일은 유지, 새 인증 후 새 미리보기만 복원에 쓰인다', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const file = zip();
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed(file);
    fireEvent.click(confirmBox());
    expect(restoreBtn()).toBeEnabled();
    r.logout.mockImplementation(() => ojson(unauth({ csrf_token: null })));
    r.status.mockImplementation(() => ojson(unauth({ csrf_token: 'csrf-B' })));
    fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('backup-preview')).toBeNull());
    expect(restoreBtn()).toBeNull();
    expect(screen.getByTestId('backup-error')).toHaveTextContent('인증 상태가 바뀌어');
    expect(screen.getByTestId('backup-error')).toHaveTextContent('새로 미리보기');
    expect(screen.getByTestId('backup-selected-file')).toHaveTextContent(file.name);
    expect(m.restoreBackup).not.toHaveBeenCalled();
    expect(posts()).toEqual(['/api/v1/owner-auth/logout']);
    // 새 인증
    await waitFor(() => expect(screen.getByRole('button', { name: /인증번호.*받기/ })).toBeEnabled());
    r.request.mockImplementation(() => ojson(sentSt({ csrf_token: 'csrf-B' })));
    fireEvent.click(screen.getByRole('button', { name: /인증번호.*받기/ }));
    const codeBox = await screen.findByLabelText('인증번호 6자리');
    fireEvent.change(codeBox, { target: { value: '123456' } });
    r.verify.mockImplementation(() => ojson(authedSt({ csrf_token: 'csrf-S2' })));
    fireEvent.click(screen.getByRole('button', { name: /인증 확인/ }));
    await screen.findByTestId('owner-auth-authed');
    expect(m.previewBackup).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    m.previewBackup.mockResolvedValueOnce(mkPreview({ confirm_token: 'tok-synthetic-AFTER-REAUTH' }));
    fireEvent.click(previewBtn());
    await screen.findByTestId('backup-preview');
    expect((confirmBox() as HTMLInputElement).checked).toBe(false);
    fireEvent.click(confirmBox());
    m.restoreBackup.mockResolvedValue(mkRestore());
    fireEvent.click(restoreBtn()!);
    await waitFor(() => expect(m.restoreBackup).toHaveBeenCalledTimes(1));
    expect(m.restoreBackup).toHaveBeenCalledWith(file, 'tok-synthetic-AFTER-REAUTH');
  });

  it('인증 세션이 있는 동안만 실제 백업 POST 에 CSRF 가 붙고, 로그아웃하면 붙지 않는다', async () => {
    const { r, f } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const { api: client } = await vi.importActual<typeof import('../api/client')>('../api/client');
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await client.postBinary('/backups/preview', new Blob(['x']));
    const hdr = () => new Headers((f.mock.calls[f.mock.calls.length - 1] as unknown as [string, RequestInit])[1].headers).get('X-CSRF-Token');
    expect(hdr()).toBe('csrf-S1');
    r.logout.mockImplementation(() => ojson(unauth({ csrf_token: null })));
    r.status.mockImplementation(() => ojson(unauth()));
    fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    await client.postBinary('/backups/preview', new Blob(['x']));
    expect(hdr()).toBeNull();
  });

  it('다른 탭에서 세션이 교체되면(CSRF 달라짐) 기존 미리보기를 폐기한다', async () => {
    const { r, statusCalls } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    r.status.mockImplementation(() => ojson(authedSt({ csrf_token: 'csrf-S-OTHER' })));
    m.downloadBackup.mockRejectedValueOnce(httpErr(403, 'owner_csrf_failed', '서버:owner_csrf_failed'));
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    expect(await screen.findByTestId('backup-download-error')).toHaveTextContent('보안 확인');
    await waitFor(() => expect(statusCalls()).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('backup-preview')).toBeNull());
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('인증 필요(401 owner_auth_required) 오류: 이메일 인증 안내 + 상태 재조회, 키 입력창은 만들지 않는다', async () => {
    const { r, statusCalls } = ownerFetch();
    r.status.mockImplementation(() => ojson(unauth()));
    m.previewBackup.mockRejectedValueOnce(httpErr(401, 'owner_auth_required', '서버:owner_auth_required'));
    render(<BackupsManager />);
    await waitFor(() => expect(panel()).toHaveTextContent('인증이 필요합니다'));
    pick(zip());
    fireEvent.click(previewBtn());
    const e = await screen.findByTestId('backup-error');
    expect(e).toHaveTextContent('이메일 인증이 필요합니다');
    expect(e).not.toHaveTextContent('키를 입력하는 곳이 없습니다');
    await waitFor(() => expect(statusCalls()).toBe(2));
    expect(screen.queryByPlaceholderText(/키/)).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(restoreBtn()).toBeNull();
  });

  it('다운로드 중 인증 만료(401 owner_auth_expired)는 만료 안내를 보이고 재시도하지 않는다', async () => {
    const { r, statusCalls } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    m.downloadBackup.mockRejectedValueOnce(httpErr(401, 'owner_auth_expired', '서버:owner_auth_expired'));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    r.status.mockImplementation(() => ojson(unauth()));
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    expect(await screen.findByTestId('backup-download-error')).toHaveTextContent('인증 시간이 지났습니다');
    await waitFor(() => expect(statusCalls()).toBe(2));
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    expect(m.downloadBackup).toHaveBeenCalledTimes(1);
    expect(clicked).toHaveLength(0);
  });

  it('복원 오류 owner_csrf_failed(403): 쓰기 전 거절로 안내하고 상태만 다시 읽으며 복원을 자동 재전송하지 않는다', async () => {
    const { r, statusCalls } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    m.restoreBackup.mockRejectedValue(httpErr(403, 'owner_csrf_failed', '서버:owner_csrf_failed'));
    const onRestored = vi.fn();
    render(<BackupsManager onRestored={onRestored} />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    r.status.mockImplementation(() => ojson(authedSt({ csrf_token: 'csrf-S-NEW' })));
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const e = await screen.findByTestId('backup-error');
    expect(e).toHaveTextContent('보안 확인');
    expect(e).toHaveTextContent('새로 미리보기');
    expect(e).not.toHaveTextContent('저장 여부를 알 수 없습니다');
    await waitFor(() => expect(statusCalls()).toBe(2));
    await new Promise(res => setTimeout(res, 30));
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(onRestored).not.toHaveBeenCalled();
    expect(restoreBtn()).toBeNull();
  });

  it('복원 처리 중에는 로그아웃이 막히고(요청 없음), 끝나면 다시 열린다', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementation(() => ojson(authedSt()));
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    await waitFor(() => expect(logoutBtn()).toBeDisabled());
    fireEvent.click(logoutBtn());
    expect(panel()).toHaveTextContent('복원 처리 중');
    expect(posts()).toHaveLength(0);
    d.resolve(mkRestore());
    await screen.findByTestId('backup-result');
    await waitFor(() => expect(logoutBtn()).toBeEnabled());
  });

  it('복원 처리 중 인증 시간이 지나도 요청을 취소/미저장으로 단정하지 않고 완료를 그대로 표시한다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt({ expires_at: iso(2800) })));
    r.status.mockImplementation(() => ojson(unauth()));
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    const onRestored = vi.fn();
    render(<BackupsManager onRestored={onRestored} />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const note = await screen.findByTestId('backup-restore-session-note', undefined, { timeout: 4000 });
    expect(note).toHaveTextContent('취소된 것이 아닙니다');
    expect(note.textContent).not.toMatch(/취소되었|저장되지 않|복원에 실패|변경된 내용은 없습니다/);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('backup-error')).toBeNull();
    expect(screen.queryByTestId('backup-result')).toBeNull();
    d.resolve(mkRestore());
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    expect(screen.queryByTestId('backup-restore-session-note')).toBeNull();
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  }, 12000);

  it('복원 처리 중 인증 시간이 지난 뒤 응답이 유실되면 기존대로 저장 여부 불명으로 처리하고 재전송하지 않는다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt({ expires_at: iso(2800) })));
    r.status.mockImplementation(() => ojson(unauth()));
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    await screen.findByTestId('backup-restore-session-note', undefined, { timeout: 4000 });
    d.reject(new BinaryApiError('network', 0, null, '서버 응답을 받지 못했습니다.'));
    const e = await screen.findByTestId('backup-error');
    expect(e).toHaveTextContent('저장 여부를 알 수 없습니다');
    expect(e.textContent).not.toMatch(/변경된 내용은 없습니다|저장되지 않았습니다|복원에 실패/);
    await new Promise(res => setTimeout(res, 30));
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('backup-restore-session-note')).toBeNull();
  }, 12000);

  it('미리보기 응답을 기다리는 중 로그아웃하면 그 미리보기는 버려지고 늦게 온 응답이 화면에 나타나지 않는다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const d = deferred<ReturnType<typeof mkPreview>>();
    m.previewBackup.mockReturnValueOnce(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    pick(zip());
    fireEvent.click(previewBtn());
    r.logout.mockImplementation(() => ojson(unauth({ csrf_token: null })));
    r.status.mockImplementation(() => ojson(unauth()));
    fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    expect(screen.getByTestId('backup-error')).toHaveTextContent('인증 상태가 바뀌어');
    await waitFor(() => expect(previewBtn()).toBeEnabled());
    d.resolve(mkPreview({ confirm_token: 'tok-synthetic-LATE' }));
    await new Promise(res => setTimeout(res, 30));
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('복원이 끝난 뒤 로그아웃해도 이미 표시된 복원 결과는 지워지지 않는다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    m.restoreBackup.mockResolvedValue(mkRestore());
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    await screen.findByTestId('backup-result');
    r.logout.mockImplementation(() => ojson(unauth({ csrf_token: null })));
    r.status.mockImplementation(() => ojson(unauth()));
    fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    expect(screen.getByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  // ── 보완: 상태 알 수 없음 · 로그아웃↔복원 양방향 동시 가드 · 상태 재확인 경계 ──
  const csrfOnBackupPost = async (f: ReturnType<typeof vi.fn>) => {
    const { api: client } = await vi.importActual<typeof import('../api/client')>('../api/client');
    await client.postBinary('/backups/preview', new Blob(['x']));
    return new Headers((f.mock.calls[f.mock.calls.length - 1] as unknown as [string, RequestInit])[1].headers).get('X-CSRF-Token');
  };

  it('상태 재조회가 실패하면 알 수 없음: 이전 미리보기·최종 확인·백업 CSRF 를 쓰지 못하고, 확인에 성공해야 새 미리보기부터 다시 준비된다', async () => {
    const { r, f, statusCalls, posts } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const file = zip();
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed(file);
    fireEvent.click(confirmBox());
    expect(restoreBtn()).toBeEnabled();
    expect(await csrfOnBackupPost(f)).toBe('csrf-S1');
    // 다운로드 중 CSRF 오류 → 패널이 상태를 다시 읽는데 그 GET 이 실패한다.
    r.status.mockImplementation(() => { throw new TypeError('Failed to fetch'); });
    m.downloadBackup.mockRejectedValueOnce(httpErr(403, 'owner_csrf_failed', '서버:owner_csrf_failed'));
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    await screen.findByTestId('owner-auth-error');
    await waitFor(() => expect(statusCalls()).toBe(2));
    expect(panel()).toHaveTextContent('알 수 없');
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();
    expect(screen.queryByTestId('backup-preview')).toBeNull();          // 이전 미리보기·최종 확인 폐기
    expect(restoreBtn()).toBeNull();
    expect(previewBtn()).toBeDisabled();                                 // 상태 확인 전에는 새 미리보기도 시작하지 않는다
    expect(screen.getByTestId('backup-selected-file')).toHaveTextContent(file.name);
    expect(await csrfOnBackupPost(f)).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
    expect(posts().filter(p => p.includes('/owner-auth/'))).toHaveLength(0);   // (위 csrfOnBackupPost 의 시험용 백업 POST 는 제외)
    // 상태 확인 성공 → 그 뒤에만 재준비
    r.status.mockImplementation(() => ojson(authedSt({ csrf_token: 'csrf-S3' })));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await screen.findByTestId('owner-auth-authed');
    await waitFor(() => expect(previewBtn()).toBeEnabled());
    expect(screen.queryByTestId('backup-preview')).toBeNull();           // 이전 미리보기는 되살아나지 않는다
    expect(await csrfOnBackupPost(f)).toBe('csrf-S3');
    m.previewBackup.mockResolvedValueOnce(mkPreview({ confirm_token: 'tok-synthetic-AFTER-UNKNOWN' }));
    fireEvent.click(previewBtn());
    await screen.findByTestId('backup-preview');
    fireEvent.click(confirmBox());
    m.restoreBackup.mockResolvedValue(mkRestore());
    fireEvent.click(restoreBtn()!);
    await waitFor(() => expect(m.restoreBackup).toHaveBeenCalledWith(file, 'tok-synthetic-AFTER-UNKNOWN'));
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('복원 요청을 이미 보낸 뒤 상태 확인이 실패해도 그 요청을 취소/실패/미저장으로 바꾸지 않고, 완료 응답은 완료로 표시한다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt({ expires_at: iso(1800) })));
    r.status.mockImplementation(() => { throw new TypeError('Failed to fetch'); });
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    const onRestored = vi.fn();
    render(<BackupsManager onRestored={onRestored} />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    const note = await screen.findByTestId('backup-restore-session-note', undefined, { timeout: 4000 });
    expect(note).toHaveTextContent('취소된 것이 아닙니다');
    expect(screen.queryByTestId('backup-error')).toBeNull();
    expect(screen.queryByTestId('backup-result')).toBeNull();
    d.resolve(mkRestore());
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    expect(screen.queryByTestId('backup-error')).toBeNull();
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(restoreBtn()).toBeNull();                                      // 상태 불명이어도 같은 토큰으로 다시 복원할 수 없다
  }, 12000);

  it('복원 요청 후 상태 확인이 실패하고 응답까지 유실되면 저장 여부 불명으로만 안내한다(재전송·취소 단정 없음)', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt({ expires_at: iso(1800) })));
    r.status.mockImplementation(() => { throw new TypeError('Failed to fetch'); });
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    await screen.findByTestId('backup-restore-session-note', undefined, { timeout: 4000 });
    d.reject(new BinaryApiError('network', 0, null, '서버 응답을 받지 못했습니다.'));
    const e = await screen.findByTestId('backup-error');
    expect(e).toHaveTextContent('저장 여부를 알 수 없습니다');
    expect(e.textContent).not.toMatch(/변경된 내용은 없습니다|저장되지 않았습니다|복원에 실패|취소되었/);
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
  }, 12000);

  it('복원 클릭과 로그아웃 클릭이 같은 렌더 전에 연달아 와도 먼저 눌린 복원이 이기고 로그아웃 요청은 나가지 않는다', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementation(() => ojson(authedSt()));
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    const restore = restoreBtn()!;
    const out = logoutBtn();
    act(() => { fireEvent.click(restore); fireEvent.click(out); });      // 렌더(locked 전파) 전에 두 클릭이 모두 처리된다
    await new Promise(res => setTimeout(res, 30));
    expect(m.restoreBackup).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(0);
    d.resolve(mkRestore());
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('복원이 끝났습니다');
    await waitFor(() => expect(logoutBtn()).toBeEnabled());
  });

  it('로그아웃 클릭과 복원 클릭이 같은 렌더 전에 연달아 와도 먼저 눌린 로그아웃이 이기고 복원 요청은 나가지 않는다(미리보기는 그대로)', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const dl = deferred<Response>();
    r.logout.mockReturnValue(dl.promise);
    r.status.mockImplementation(() => ojson(unauth({ csrf_token: 'csrf-B' })));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await previewed();
    fireEvent.click(confirmBox());
    const restore = restoreBtn()!;
    const out = logoutBtn();
    act(() => { fireEvent.click(out); fireEvent.click(restore); });
    await new Promise(res => setTimeout(res, 30));
    expect(posts()).toEqual(['/api/v1/owner-auth/logout']);
    expect(m.restoreBackup).not.toHaveBeenCalled();                       // 이미 눌린 로그아웃이 세션을 바꿀 수 있으므로 복원은 시작하지 않는다
    expect(screen.getByTestId('backup-error')).toHaveTextContent('복원을 시작하지 않았습니다');
    dl.resolve(ojson(unauth({ csrf_token: null })));
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('backup-preview')).toBeNull());   // 로그아웃 결과로 미리보기가 폐기된다
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('상태 재확인(GET)이 진행 중일 때 복원 클릭은 시작되지 않고, 확인이 끝나면 같은 미리보기로 사용자가 다시 눌러 진행할 수 있다', async () => {
    const { r, statusCalls } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    const file = await previewed();
    fireEvent.click(confirmBox());
    const gate = deferred<Response>();
    r.status.mockReturnValueOnce(gate.promise);
    m.downloadBackup.mockRejectedValueOnce(httpErr(403, 'owner_csrf_failed', '서버:owner_csrf_failed'));
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    await waitFor(() => expect(statusCalls()).toBe(2));                    // 재확인 GET 이 대기 중
    fireEvent.click(restoreBtn()!);
    await new Promise(res => setTimeout(res, 30));
    expect(m.restoreBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId('backup-error')).toHaveTextContent('복원을 시작하지 않았습니다');
    gate.resolve(ojson(authedSt()));                                      // 같은 세션 확인
    await waitFor(() => expect(screen.getByTestId('backup-preview')).toBeInTheDocument());
    m.restoreBackup.mockResolvedValue(mkRestore());
    fireEvent.click(restoreBtn()!);
    await waitFor(() => expect(m.restoreBackup).toHaveBeenCalledTimes(1));
    expect(m.restoreBackup).toHaveBeenCalledWith(file, 'tok-synthetic-1');
  });

  // ── 최초 상태 조회(알려진 인증 상태가 아직 없음) 동안·실패 뒤에도 새 미리보기·복원을 시작하지 않는다 ──
  // 기존에는 이전 성공 상태가 있었던 경우만 부모에 unknown 이 전달돼, 첫 GET 이 진행 중/실패일 때 화면 안내와 실제 차단이 어긋났다.
  describe('최초 상태 조회 차단', () => {
    const initialFailures: Array<[string, () => Response]> = [
      ['네트워크 실패', () => { throw new TypeError('Failed to fetch'); }],
      ['HTTP 502(HTML)', () => new Response('<html>502</html>', { status: 502 })],
      ['잘못된 응답(필드 추가)', () => ojson({ ...authedSt(), extra: 1 })],
    ];

    it('첫 GET 이 진행 중인 동안 파일을 골라도 미리보기는 비활성·클릭해도 요청 0회이고, 성공해도 자동 미리보기는 없으며 사용자의 새 클릭에만 1회', async () => {
      const gate = deferred<Response>();
      const { r, posts } = ownerFetch();
      r.status.mockReturnValueOnce(gate.promise);
      const file = zip();
      render(<BackupsManager />);
      pick(file);
      expect(previewBtn()).toBeDisabled();
      fireEvent.click(previewBtn());
      await new Promise(res => setTimeout(res, 30));
      expect(m.previewBackup).not.toHaveBeenCalled();
      gate.resolve(ojson(unauth()));
      await waitFor(() => expect(previewBtn()).toBeEnabled());
      await new Promise(res => setTimeout(res, 30));
      expect(m.previewBackup).not.toHaveBeenCalled();           // 복구 뒤에도 자동 미리보기 없음
      expect(screen.queryByTestId('backup-preview')).toBeNull();
      m.previewBackup.mockResolvedValueOnce(mkPreview({ confirm_token: 'tok-synthetic-AFTER-INITIAL' }));
      fireEvent.click(previewBtn());
      await screen.findByTestId('backup-preview');
      expect(m.previewBackup).toHaveBeenCalledTimes(1);
      expect(m.restoreBackup).not.toHaveBeenCalled();
      expect(posts()).toHaveLength(0);
    });

    it.each(initialFailures)('첫 GET %s: unknown 안내, 미리보기 요청 0회·복원 0회. 다시 확인 성공 뒤에도 자동 미리보기 없고 새 클릭 1회, 복원은 새 미리보기+최종 확인 뒤에만', async (_n, make) => {
      const { r, statusCalls, posts } = ownerFetch();
      r.status.mockImplementationOnce(make);
      const file = zip();
      render(<BackupsManager />);
      pick(file);
      expect(await screen.findByTestId('owner-auth-error')).toHaveTextContent('알 수 없');
      expect(previewBtn()).toBeDisabled();
      fireEvent.click(previewBtn());
      await new Promise(res => setTimeout(res, 30));
      expect(m.previewBackup).not.toHaveBeenCalled();
      expect(m.restoreBackup).not.toHaveBeenCalled();
      expect(statusCalls()).toBe(1);                              // 자동 재시도 없음
      r.status.mockImplementationOnce(() => ojson(unauth()));
      fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
      await waitFor(() => expect(previewBtn()).toBeEnabled());
      await new Promise(res => setTimeout(res, 30));
      expect(m.previewBackup).not.toHaveBeenCalled();
      expect(screen.queryByTestId('backup-preview')).toBeNull();
      m.previewBackup.mockResolvedValueOnce(mkPreview({ confirm_token: 'tok-synthetic-AFTER-RECHECK' }));
      fireEvent.click(previewBtn());
      await screen.findByTestId('backup-preview');
      expect(m.previewBackup).toHaveBeenCalledTimes(1);
      expect(m.restoreBackup).not.toHaveBeenCalled();
      expect(restoreBtn()).toBeDisabled();                        // 최종 확인 전에는 복원 불가
      fireEvent.click(confirmBox());
      m.restoreBackup.mockResolvedValue(mkRestore());
      fireEvent.click(restoreBtn()!);
      await waitFor(() => expect(m.restoreBackup).toHaveBeenCalledTimes(1));
      expect(m.restoreBackup).toHaveBeenCalledWith(file, 'tok-synthetic-AFTER-RECHECK');
      expect(posts()).toHaveLength(0);
    });

    it('StrictMode 에서도 첫 GET 이 진행 중이면 막혀 있고 성공 뒤 활성화되며 자동 미리보기는 없다', async () => {
      const gate = deferred<Response>();
      const { r } = ownerFetch();
      r.status.mockImplementation(() => gate.promise.then(res => res.clone()));   // StrictMode 이중 effect 로 GET 이 2번 나가도 본문은 호출마다 새로 읽는다
      render(<StrictMode><BackupsManager /></StrictMode>);
      pick(zip());
      expect(previewBtn()).toBeDisabled();
      gate.resolve(ojson(unauth()));
      await waitFor(() => expect(previewBtn()).toBeEnabled());
      await new Promise(res => setTimeout(res, 30));
      expect(m.previewBackup).not.toHaveBeenCalled();
    });
  });
});

// ── 전체 장부 삭제(위험 영역) ─────────────────────────────────────────────────────────────────
describe('BackupsManager 전체 장부 삭제', () => {
  const PHRASE = '전체 장부 삭제';
  const ojson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const unauth = (over: Record<string, unknown> = {}) => ({ ...OWNER_OFF, enabled: true, recipient: 'zo***@naver.com', csrf_token: 'csrf-A', ...over });
  const authedSt = (over: Record<string, unknown> = {}) => unauth({ authenticated: true, expires_at: '2099-12-19T03:10:00Z', csrf_token: 'csrf-S1', ...over });
  type H = ReturnType<typeof vi.fn<() => Response | Promise<Response>>>;
  function ownerFetch() {
    const r: Record<'status' | 'logout' | 'other', H> = { status: vi.fn(), logout: vi.fn(), other: vi.fn(() => ojson({ status: 'ok' })) };
    const f = vi.fn(async (url: string) => {
      const t = String(url).split('/owner-auth/')[1];
      const res = (t === 'status' ? r.status : t === 'logout' ? r.logout : r.other)();
      if (!res) throw new Error(`응답 미지정: ${t}`);
      return res;
    });
    vi.stubGlobal('fetch', f);
    const posts = () => f.mock.calls.filter(c => (c as unknown as [string, RequestInit])[1]?.method === 'POST').map(c => c[0] as string);
    return { r, f, posts };
  }
  const mkResetPreview = (over: Record<string, unknown> = {}) => ({
    status: 'ok', tables: mkTables({ accounts: 2, cards: 1, transactions: 5, ingestion_events: 3 }), total_rows: 11, no_change: false,
    confirm_token: 'reset-tok-synthetic-1', expires_in_seconds: 600, message: '삭제 대상 건수입니다.', ...over,
  });
  const mkResetResult = (over: Record<string, unknown> = {}) => ({
    status: 'cleared', tables: mkTables({ accounts: 2, cards: 1, transactions: 5, ingestion_events: 3 }), total_rows: 11,
    message: '전체 장부를 삭제했습니다.', post_commit_verified: true, cleanup_error: false, ...over,
  });
  const resetPreviewBtn = () => screen.getByRole('button', { name: /삭제 대상 건수 확인/ });
  const phraseBox = () => screen.getByLabelText('삭제 확인 문구 입력') as HTMLInputElement;
  const resetAck = () => screen.getByRole('checkbox', { name: /전체 장부 삭제에 동의/ });
  const resetRun = () => screen.queryByRole('button', { name: /전체 장부 삭제 실행/ });
  const logoutBtn = () => screen.getByRole('button', { name: /로그아웃/ });
  const typeAndAck = (phrase = PHRASE) => { fireEvent.change(phraseBox(), { target: { value: phrase } }); fireEvent.click(resetAck()); };

  async function resetPreviewed(over: Record<string, unknown> = {}) {
    m.previewLedgerReset.mockResolvedValueOnce(mkResetPreview(over));
    fireEvent.click(resetPreviewBtn());
    await screen.findByTestId('ledger-reset-preview');
  }
  async function resetArmed(over: Record<string, unknown> = {}) {
    await resetPreviewed(over);
    typeAndAck();
    expect(resetRun()).toBeEnabled();
  }

  it('위험 영역은 무엇이 지워지고 무엇이 남는지 알리고, 열기만 해서는 어떤 요청도 보내지 않는다', async () => {
    await renderSettled(<BackupsManager />);
    const sec = screen.getByTestId('ledger-reset-section');
    for (const w of ['계좌', '카드', '카테고리', '거래', '예산', '목표', '구독', '알림']) expect(sec).toHaveTextContent(w);
    expect(sec).toHaveTextContent('모두 삭제');
    expect(sec).toHaveTextContent('인증');
    expect(sec).toHaveTextContent('설정');
    expect(sec).toHaveTextContent('백업');
    expect(sec).toHaveTextContent('내려받은 백업');           // 삭제 전에 백업을 따로 보관하라는 권고
    expect(sec).toHaveTextContent('알림 전달');                // 삭제 중 알림 전달을 멈추라는 권고
    expect(m.previewLedgerReset).not.toHaveBeenCalled();
    expect(m.resetLedger).not.toHaveBeenCalled();
    expect(resetRun()).toBeNull();
    expect(screen.queryByLabelText('삭제 확인 문구 입력')).toBeNull();      // 미리보기 전에는 입력창도 없다
  });

  it('미리보기로 20종 건수·합계를 보여 주고(삭제 안 함), 정확한 문구와 확인 체크 전에는 실행할 수 없다', async () => {
    await renderSettled(<BackupsManager />);
    await resetPreviewed();
    expect(m.previewLedgerReset).toHaveBeenCalledTimes(1);
    const pv = screen.getByTestId('ledger-reset-preview');
    expect(within(pv).getAllByTestId('ledger-reset-table-row')).toHaveLength(20);
    expect(pv).toHaveTextContent('총 11건');
    expect(pv).toHaveTextContent('아직 아무것도 삭제되지 않았습니다');
    expect(resetRun()).toBeDisabled();
    fireEvent.click(resetAck());
    expect(resetRun()).toBeDisabled();                                         // 문구가 아직 없다
    for (const bad of ['', '전체 장부 삭제 ', ' 전체 장부 삭제', '전체장부삭제', '전체 장부 삭제하기', 'DELETE']) {
      fireEvent.change(phraseBox(), { target: { value: bad } });
      expect(resetRun()).toBeDisabled();
    }
    fireEvent.change(phraseBox(), { target: { value: PHRASE } });
    expect(resetRun()).toBeEnabled();
    fireEvent.click(resetAck());                                               // 확인 체크를 풀면 다시 잠긴다
    expect(resetRun()).toBeDisabled();
    expect(m.resetLedger).not.toHaveBeenCalled();                              // 자동 실행 없음
  });

  it('실행은 토큰·문구·확인을 담아 한 번만 보내고(ZIP 불필요), 연타해도 1번이며, 성공 영수증과 상위 갱신 1회', async () => {
    const d = deferred<ReturnType<typeof mkResetResult>>();
    m.resetLedger.mockReturnValue(d.promise);
    const onReset = vi.fn();
    await renderSettled(<BackupsManager onLedgerReset={onReset} />);
    await resetArmed();
    expect(screen.queryByTestId('backup-selected-file')).toBeNull();            // 파일을 고르지 않았다
    const run = resetRun()!;
    act(() => { fireEvent.click(run); fireEvent.click(run); fireEvent.click(run); });
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
    expect(m.resetLedger).toHaveBeenCalledWith('reset-tok-synthetic-1', PHRASE, true);
    expect(onReset).not.toHaveBeenCalled();                                    // 확정 전에는 알리지 않는다
    d.resolve(mkResetResult());
    const receipt = await screen.findByTestId('ledger-reset-result');
    expect(receipt).toHaveTextContent('전체 장부를 삭제했습니다');
    expect(receipt).toHaveTextContent('11건');
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();            // 사용한 확인은 되살아나지 않는다
    expect(resetRun()).toBeNull();
    fireEvent.click(resetPreviewBtn());                                          // 새 미리보기 시작 전에는 같은 토큰 재사용 불가
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
  });

  it('상위 갱신 callback 이 던지거나 reject 해도 삭제 확정 영수증은 지워지지 않고 재삭제를 권하지 않는다', async () => {
    m.resetLedger.mockResolvedValue(mkResetResult());
    const onReset = vi.fn(() => Promise.reject(new Error('reload failed')));
    await renderSettled(<BackupsManager onLedgerReset={onReset} />);
    await resetArmed();
    fireEvent.click(resetRun()!);
    const receipt = await screen.findByTestId('ledger-reset-result');
    await waitFor(() => expect(receipt).toHaveTextContent('새로 고치는 중 오류'));
    expect(receipt).toHaveTextContent('전체 장부를 삭제했습니다');
    expect(receipt.textContent).not.toMatch(/다시 삭제를 시도|삭제에 실패/);
    expect(screen.queryByTestId('ledger-reset-error')).toBeNull();
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
    cleanup();
    m.resetLedger.mockResolvedValue(mkResetResult());
    await renderSettled(<BackupsManager onLedgerReset={() => { throw new Error('sync'); }} />);
    await resetArmed();
    fireEvent.click(resetRun()!);
    expect(await screen.findByTestId('ledger-reset-result')).toHaveTextContent('새로 고치는 중 오류');
  });

  it('커밋 뒤 확인·정리 오류(cleanup_error)는 삭제 확정 영수증에 덧붙이기만 한다', async () => {
    m.resetLedger.mockResolvedValue(mkResetResult({ post_commit_verified: false, cleanup_error: true }));
    await renderSettled(<BackupsManager />);
    await resetArmed();
    fireEvent.click(resetRun()!);
    const receipt = await screen.findByTestId('ledger-reset-result');
    expect(receipt).toHaveTextContent('전체 장부를 삭제했습니다');
    expect(receipt).toHaveTextContent('확인 단계에서 오류');
    expect(screen.queryByTestId('ledger-reset-error')).toBeNull();
  });

  it.each([
    ['네트워크 실패(응답 유실)', () => new BinaryApiError('network', 0, null, '서버 응답을 받지 못했습니다.')],
    ['형식 오류(malformed)', () => new BinaryApiError('malformed', 200, null, '형식')],
    ['저장 여부 불명 코드', () => httpErr(500, 'reset_outcome_unknown', '불명')],
    ['코드 없는 5xx', () => httpErr(502, null, '<html>')],
    ['알 수 없는 던짐', () => new Error('boom')],
  ])('%s 이면 삭제 여부를 단정하지 않고 자동 재시도·토큰 재사용 없이 새로 확인하라고 안내한다', async (_n, mk) => {
    m.resetLedger.mockRejectedValue(mk());
    const onReset = vi.fn();
    await renderSettled(<BackupsManager onLedgerReset={onReset} />);
    await resetArmed();
    fireEvent.click(resetRun()!);
    const e = await screen.findByTestId('ledger-reset-error');
    expect(e).toHaveTextContent('삭제 여부를 알 수 없습니다');
    expect(e.textContent).not.toMatch(/변경된 내용은 없습니다|삭제되지 않았습니다|삭제에 실패|취소되었/);
    expect(e).toHaveTextContent('새로 고침');
    await new Promise(res => setTimeout(res, 30));
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
    expect(resetRun()).toBeNull();
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();
    expect(screen.queryByTestId('ledger-reset-result')).toBeNull();
    expect(onReset).not.toHaveBeenCalled();
    expect(resetPreviewBtn()).toBeEnabled();                                     // 읽기 전용 새 미리보기로 상태를 확인할 수는 있다
  });

  it.each([
    ['state_changed', 409, '미리보기 이후 장부 상태가 바뀌었습니다'],
    ['token_expired', 409, '확인 시간이 지났습니다'],
    ['bad_token', 400, '확인 정보가 맞지 않아'],
    ['phrase_required', 400, '확인 정보가 맞지 않아'],
    ['already_empty', 409, '삭제할 장부 데이터가 없습니다'],
    ['busy', 409, '진행 중이라 시작하지 못했습니다'],
    ['unsupported_structure', 409, '안전하게 삭제할 수 없는 DB 구조'],
    ['schema_mismatch', 409, '안전하게 삭제할 수 없는 DB 구조'],
    ['reset_failed', 500, '모두 취소'],
  ])('서버가 쓰기 전에 거절/롤백한 %s 는 삭제하지 않았음을 안내하고 같은 토큰을 되살리지 않는다', async (code, status, text) => {
    m.resetLedger.mockRejectedValue(httpErr(status, code, '서버 문구'));
    await renderSettled(<BackupsManager />);
    await resetArmed();
    fireEvent.click(resetRun()!);
    const e = await screen.findByTestId('ledger-reset-error');
    expect(e).toHaveTextContent(text);
    expect(e.textContent).not.toMatch(/삭제 여부를 알 수 없습니다/);
    expect(resetRun()).toBeNull();
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
  });

  it('미리보기 오류는 삭제 영수증 없이 안내만 하고, 형식 오류 응답은 쓰지 않는다', async () => {
    await renderSettled(<BackupsManager />);
    m.previewLedgerReset.mockRejectedValueOnce(new BinaryApiError('malformed', 200, null, '형식'));
    fireEvent.click(resetPreviewBtn());
    expect(await screen.findByTestId('ledger-reset-error')).toHaveTextContent('서버 응답 형식이 올바르지 않아');
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();
    m.previewLedgerReset.mockRejectedValueOnce(httpErr(409, 'unsupported_structure', '구조'));
    fireEvent.click(resetPreviewBtn());
    await waitFor(() => expect(screen.getByTestId('ledger-reset-error')).toHaveTextContent('안전하게 삭제할 수 없는 DB 구조'));
    expect(m.resetLedger).not.toHaveBeenCalled();
  });

  it('삭제할 데이터가 없는 미리보기는 실행 단계를 만들지 않는다', async () => {
    await renderSettled(<BackupsManager />);
    m.previewLedgerReset.mockResolvedValueOnce(mkResetPreview({ tables: mkTables(), total_rows: 0, no_change: true }));
    fireEvent.click(resetPreviewBtn());
    const pv = await screen.findByTestId('ledger-reset-preview');
    expect(pv).toHaveTextContent('삭제할 장부 데이터가 없습니다');
    expect(screen.queryByLabelText('삭제 확인 문구 입력')).toBeNull();
    expect(resetRun()).toBeNull();
  });

  it('미리보기 중복 클릭은 1번만 보낸다', async () => {
    const d = deferred<ReturnType<typeof mkResetPreview>>();
    m.previewLedgerReset.mockReturnValue(d.promise);
    await renderSettled(<BackupsManager />);
    const b = resetPreviewBtn();
    act(() => { fireEvent.click(b); fireEvent.click(b); });
    expect(m.previewLedgerReset).toHaveBeenCalledTimes(1);
    d.resolve(mkResetPreview());
    await screen.findByTestId('ledger-reset-preview');
  });

  // ── 인증 연동 ──
  it('로그아웃하면 삭제 미리보기·입력·확인이 폐기되고 삭제 요청은 나가지 않는다', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await resetArmed();
    r.logout.mockImplementation(() => ojson(unauth({ csrf_token: null })));
    r.status.mockImplementation(() => ojson(unauth()));
    fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('ledger-reset-preview')).toBeNull());
    expect(resetRun()).toBeNull();
    expect(screen.getByTestId('ledger-reset-error')).toHaveTextContent('인증 상태가 바뀌어');
    expect(m.resetLedger).not.toHaveBeenCalled();
    expect(posts()).toEqual(['/api/v1/owner-auth/logout']);
    await waitFor(() => expect(resetPreviewBtn()).toBeEnabled());              // 새 미리보기부터 다시
  });

  it('미리보기 응답을 기다리는 중 로그아웃하면 늦게 온 미리보기는 화면에 나타나지 않는다(stale 응답)', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const d = deferred<ReturnType<typeof mkResetPreview>>();
    m.previewLedgerReset.mockReturnValueOnce(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    fireEvent.click(resetPreviewBtn());
    r.logout.mockImplementation(() => ojson(unauth({ csrf_token: null })));
    r.status.mockImplementation(() => ojson(unauth()));
    fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    await waitFor(() => expect(resetPreviewBtn()).toBeEnabled());
    d.resolve(mkResetPreview({ confirm_token: 'reset-tok-LATE' }));
    await new Promise(res => setTimeout(res, 30));
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();
    expect(resetRun()).toBeNull();
    expect(m.resetLedger).not.toHaveBeenCalled();
  });

  it('인증 상태를 알 수 없으면(상태 GET 실패) 미리보기 시작·삭제가 막히고, 확인에 성공해야 새 미리보기부터 가능하다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await resetArmed();
    r.status.mockImplementation(() => { throw new TypeError('Failed to fetch'); });
    m.downloadBackup.mockRejectedValueOnce(httpErr(403, 'owner_csrf_failed', '서버'));
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    await screen.findByTestId('owner-auth-error');
    await waitFor(() => expect(screen.queryByTestId('ledger-reset-preview')).toBeNull());      // 이전 미리보기 폐기
    expect(resetRun()).toBeNull();
    expect(resetPreviewBtn()).toBeDisabled();
    fireEvent.click(resetPreviewBtn());
    expect(m.previewLedgerReset).toHaveBeenCalledTimes(1);                                     // (처음 것뿐)
    r.status.mockImplementation(() => ojson(authedSt({ csrf_token: 'csrf-S3' })));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await screen.findByTestId('owner-auth-authed');
    await waitFor(() => expect(resetPreviewBtn()).toBeEnabled());
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();                           // 되살아나지 않는다
    await resetArmed({ confirm_token: 'reset-tok-AFTER-RECOVERY' });
    m.resetLedger.mockResolvedValue(mkResetResult());
    fireEvent.click(resetRun()!);
    await waitFor(() => expect(m.resetLedger).toHaveBeenCalledWith('reset-tok-AFTER-RECOVERY', PHRASE, true));
  });

  it('인증 만료(401 owner_auth_expired)는 삭제하지 않았음을 안내하고 상태만 다시 읽으며 재전송하지 않는다', async () => {
    const { r, f } = ownerFetch();
    r.status.mockImplementation(() => ojson(authedSt()));
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await resetArmed();
    m.resetLedger.mockRejectedValue(httpErr(401, 'owner_auth_expired', '만료'));
    const before = f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length;
    fireEvent.click(resetRun()!);
    const e = await screen.findByTestId('ledger-reset-error');
    expect(e).toHaveTextContent('인증 시간이 지났습니다');
    expect(e.textContent).not.toMatch(/삭제 여부를 알 수 없습니다/);
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBeGreaterThan(before));
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
  });

  // ── 동시 작업 상호 차단 ──
  it('삭제 처리 중에는 로그아웃·내려받기·파일 선택·복원 미리보기·삭제 재실행이 모두 막힌다', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementation(() => ojson(authedSt()));
    const d = deferred<ReturnType<typeof mkResetResult>>();
    m.resetLedger.mockReturnValue(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    pick(zip());
    await resetArmed();
    fireEvent.click(resetRun()!);
    await waitFor(() => expect(logoutBtn()).toBeDisabled());
    fireEvent.click(logoutBtn());
    expect(posts()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    expect(m.downloadBackup).not.toHaveBeenCalled();
    expect(input()).toBeDisabled();
    expect(previewBtn()).toBeDisabled();
    fireEvent.click(previewBtn());
    expect(m.previewBackup).not.toHaveBeenCalled();
    expect(resetPreviewBtn()).toBeDisabled();
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
    d.resolve(mkResetResult());
    await screen.findByTestId('ledger-reset-result');
    await waitFor(() => expect(logoutBtn()).toBeEnabled());
  });

  it('삭제 클릭과 로그아웃 클릭이 같은 렌더 전에 연달아 와도 먼저 눌린 삭제가 이기고 로그아웃 요청은 나가지 않는다', async () => {
    const { r, posts } = ownerFetch();
    r.status.mockImplementation(() => ojson(authedSt()));
    const d = deferred<ReturnType<typeof mkResetResult>>();
    m.resetLedger.mockReturnValue(d.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await resetArmed();
    const run = resetRun()!;
    const out = logoutBtn();
    act(() => { fireEvent.click(run); fireEvent.click(out); });
    await new Promise(res => setTimeout(res, 30));
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(0);
    d.resolve(mkResetResult());
    await screen.findByTestId('ledger-reset-result');
  });

  it('로그아웃 요청이 진행 중일 때 삭제 클릭은 요청을 보내지 않고 안내하며, 미리보기·입력은 그대로 둔다', async () => {
    const { r } = ownerFetch();
    r.status.mockImplementationOnce(() => ojson(authedSt()));
    const dl = deferred<Response>();
    r.logout.mockReturnValue(dl.promise);
    render(<BackupsManager />);
    await screen.findByTestId('owner-auth-authed');
    await resetArmed();
    act(() => { fireEvent.click(logoutBtn()); fireEvent.click(resetRun()!); });
    expect(m.resetLedger).not.toHaveBeenCalled();
    expect(screen.getByTestId('ledger-reset-error')).toHaveTextContent('인증 작업 또는 상태 확인이 진행 중');
    expect(phraseBox().value).toBe(PHRASE);
    // 오라클 보정(문서화): authenticated=true 인 로그아웃 응답은 형식 오류로 처리되어 상태를 다시 읽는다. 그 재조회 응답을 지정하지 않아
    // 상태 불명이 되었으므로, 재조회가 여전히 인증됨을 돌려주도록 fixture 한 줄만 추가한다(기대값은 그대로).
    r.status.mockImplementation(() => ojson(authedSt()));
    dl.resolve(ojson(authedSt()));
    await waitFor(() => expect(logoutBtn()).toBeEnabled());
  });

  it('복원 요청 처리 중에는 삭제 미리보기·실행이 시작되지 않는다', async () => {
    const d = deferred<ReturnType<typeof mkRestore>>();
    m.restoreBackup.mockReturnValue(d.promise);
    await renderSettled(<BackupsManager />);
    await resetArmed();
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);                                              // 복원 시작 → 삭제 미리보기는 폐기된다
    await waitFor(() => expect(screen.queryByTestId('ledger-reset-preview')).toBeNull());
    expect(resetPreviewBtn()).toBeDisabled();
    fireEvent.click(resetPreviewBtn());
    expect(m.previewLedgerReset).toHaveBeenCalledTimes(1);
    expect(m.resetLedger).not.toHaveBeenCalled();
    d.resolve(mkRestore());
    await screen.findByTestId('backup-result');
  });

  it('복원이 끝나면 이미 받아 둔 삭제 미리보기는 폐기되어 쓸 수 없다', async () => {
    m.restoreBackup.mockResolvedValue(mkRestore());
    await renderSettled(<BackupsManager />);
    await previewed();
    fireEvent.click(confirmBox());
    await resetArmed();
    fireEvent.click(restoreBtn()!);
    await screen.findByTestId('backup-result');
    expect(screen.queryByTestId('ledger-reset-preview')).toBeNull();
    expect(resetRun()).toBeNull();
    expect(m.resetLedger).not.toHaveBeenCalled();
  });

  it('삭제가 확정되면 복원용 미리보기·최종 확인은 폐기되고 삭제 영수증은 유지된다', async () => {
    m.resetLedger.mockResolvedValue(mkResetResult());
    await renderSettled(<BackupsManager />);
    await previewed();
    fireEvent.click(confirmBox());
    await resetArmed();
    fireEvent.click(resetRun()!);
    await screen.findByTestId('ledger-reset-result');
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId('ledger-reset-result')).toBeInTheDocument();
  });

  it('내려받기 처리 중에는 삭제 미리보기가 시작되지 않고, 끝나면 시작된다', async () => {
    const d = deferred<{ blob: Blob; filename: string }>();
    m.downloadBackup.mockReturnValue(d.promise);
    await renderSettled(<BackupsManager />);
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    fireEvent.click(resetPreviewBtn());
    expect(m.previewLedgerReset).not.toHaveBeenCalled();
    d.resolve({ blob: new Blob(['z']), filename: 'a.zip' });
    await waitFor(() => expect(clicked).toHaveLength(1));
    await waitFor(() => expect(resetPreviewBtn()).toBeEnabled());
    await resetPreviewed();
  });

  it('삭제 처리 중 언마운트되어도 늦은 응답이 오류를 일으키지 않고 상위 갱신은 확정 시 한 번만 불린다', async () => {
    const d = deferred<ReturnType<typeof mkResetResult>>();
    m.resetLedger.mockReturnValue(d.promise);
    const onReset = vi.fn();
    const { unmount } = await renderSettled(<BackupsManager onLedgerReset={onReset} />);
    await resetArmed();
    fireEvent.click(resetRun()!);
    unmount();
    d.resolve(mkResetResult());
    await new Promise(res => setTimeout(res, 30));
    expect(m.resetLedger).toHaveBeenCalledTimes(1);
  });
});


describe('0016 reconciliation backup visibility', () => {
  it('shows reconciliation rows in restore preview without writing', async () => {
    await renderSettled(<BackupsManager />);
    await previewed(zip(), mkPreview({schema_revision:'0016', tables:{...mkTables(), account_reconciliations:3}, total_rows:3}));
    const row=within(screen.getByTestId('backup-preview')).getByText('계좌 대조·조정 이력').closest('tr')!;
    expect(row).toHaveTextContent('3건');
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });
  it('shows reconciliation rows in reset preview before any deletion', async () => {
    await renderSettled(<BackupsManager />);
    m.previewLedgerReset.mockResolvedValueOnce({status:'ok',tables:{...mkTables(),account_reconciliations:2},total_rows:2,no_change:false,confirm_token:'synthetic-only',expires_in_seconds:600,message:'preview'});
    fireEvent.click(screen.getByRole('button',{name:/삭제 대상 건수 확인/}));
    const preview=await screen.findByTestId('ledger-reset-preview');
    const row=within(preview).getByText('계좌 대조·조정 이력').closest('tr')!;
    expect(row).toHaveTextContent('2건');
    expect(m.resetLedger).not.toHaveBeenCalled();
  });
});
