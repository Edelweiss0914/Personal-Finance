import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../api', () => ({
  downloadBackup: vi.fn(),
  previewBackup: vi.fn(),
  restoreBackup: vi.fn(),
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
beforeEach(() => {
  vi.resetAllMocks();
  clicked = [];
  URL.createObjectURL = vi.fn(() => 'blob:synthetic-1');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push({ href: this.href, download: this.download });
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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
    render(<BackupsManager />);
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
    render(<BackupsManager />);
    const btn = screen.getByRole('button', { name: /내려받기/ });
    fireEvent.click(btn); fireEvent.click(btn);
    expect(m.downloadBackup).toHaveBeenCalledTimes(1);
    d.resolve({ blob: new Blob(['z']), filename: 'a.zip' });
    await waitFor(() => expect(clicked).toHaveLength(1));
  });

  it('내려받기 실패: 안내를 보이고 파일/URL을 만들지 않으며, 다시 누르면 재시도된다', async () => {
    m.downloadBackup.mockRejectedValueOnce(httpErr(403, 'backup_disabled', 'API_KEY 가 설정되지 않아 백업 기능을 사용할 수 없습니다.'));
    render(<BackupsManager />);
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
    render(<BackupsManager />);
    fireEvent.click(screen.getByRole('button', { name: /내려받기/ }));
    expect(await screen.findByTestId('backup-download-error')).toHaveTextContent('파일을 받지 못했습니다');
  });
});

describe('BackupsManager 미리보기', () => {
  it('파일 선택만으로는 서버를 부르지 않고, 미리보기에서 20종 건수와 UTC 시각을 보여 준다', async () => {
    render(<BackupsManager />);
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
    render(<BackupsManager />);
    await previewed(zip(), mkPreview({ tables: mkTables(), total_rows: 0, no_change: true }));
    expect(screen.getByTestId('backup-preview')).toHaveTextContent('모두 0건');
    expect(screen.getByTestId('backup-preview')).toHaveTextContent('바뀌는 내용이 없습니다');
  });

  it('미리보기 중복 클릭은 1번만 보내고, 진행 중에는 파일 교체가 막힌다', async () => {
    const d = deferred<ReturnType<typeof mkPreview>>();
    m.previewBackup.mockReturnValue(d.promise);
    render(<BackupsManager />);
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
    render(<BackupsManager />);
    pick(zip());
    fireEvent.click(previewBtn());
    expect(await screen.findByTestId('backup-error')).toHaveTextContent(text);
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('401 안내는 키 입력창을 만들지 않고 접속 경로 인증을 확인하라고 안내한다', async () => {
    m.previewBackup.mockRejectedValueOnce(httpErr(401, 'invalid_api_key', 'Invalid or missing API key'));
    render(<BackupsManager />);
    pick(zip());
    fireEvent.click(previewBtn());
    expect(await screen.findByTestId('backup-error')).toHaveTextContent('키를 입력하는 곳이 없습니다');
    expect(screen.queryByPlaceholderText(/키/)).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });
});

describe('BackupsManager 무효화·경합', () => {
  it('파일을 바꾸면 이전 미리보기·최종 확인이 사라지고 새 미리보기 전에는 복원할 수 없다', async () => {
    render(<BackupsManager />);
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
    render(<BackupsManager />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(screen.getByRole('button', { name: /선택 취소/ }));
    expect(screen.queryByTestId('backup-preview')).toBeNull();
    expect(restoreBtn()).toBeNull();
    expect(screen.queryByTestId('backup-selected-file')).toBeNull();
    expect(m.restoreBackup).not.toHaveBeenCalled();
  });

  it('같은 파일로 새 미리보기를 시작하면 이전 확인이 풀리고 새 토큰만 쓰인다', async () => {
    render(<BackupsManager />);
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
    render(<BackupsManager />);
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
    render(<BackupsManager />);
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
    render(<BackupsManager onRestored={onRestored} />);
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
    render(<BackupsManager onRestored={onRestored} />);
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
    render(<BackupsManager onRestored={onRestored} />);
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
    render(<BackupsManager onRestored={onRestored} />);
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
    render(<BackupsManager onRestored={onRestored} />);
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
    render(<BackupsManager onRestored={onRestored as () => void} />);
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
    const { unmount } = render(<BackupsManager onRestored={onRestored} />);
    await previewed(zip(), mkPreview({ tables: mkTables(), total_rows: 0, no_change: true }));
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    expect(await screen.findByTestId('backup-result')).toHaveTextContent('변경 없음');
    unmount();
    cleanup();
    m.restoreBackup.mockRejectedValue(httpErr(409, 'not_empty', '기존 데이터'));
    render(<BackupsManager onRestored={onRestored} />);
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
    const { unmount } = render(<BackupsManager onRestored={onRestored} />);
    await previewed();
    fireEvent.click(confirmBox());
    fireEvent.click(restoreBtn()!);
    unmount();
    d.resolve(mkRestore());
    await waitFor(() => expect(onRestored).toHaveBeenCalledTimes(1)); // 확정된 복원 성공은 알린다
  });
});
