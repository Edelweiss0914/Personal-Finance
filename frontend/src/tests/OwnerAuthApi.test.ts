import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  getOwnerAuthStatus, requestOwnerCode, verifyOwnerCode, logoutOwner, parseOwnerAuthState, OwnerAuthError,
} from '../api/ownerAuth';
import { api, setBackupCsrfToken } from '../api/client';
import { previewBackup, restoreBackup, downloadBackup } from '../api';

// 모든 값은 가상 합성 예시. 실제 서버/메일/쿠키를 쓰지 않고 fetch 를 가짜로 바꿔 요청 모양과 응답 검증만 본다.
const FIELDS = ['enabled', 'authenticated', 'code_sent', 'recipient', 'expires_at', 'retry_after_seconds', 'csrf_token'] as const;
const mkState = (over: Record<string, unknown> = {}) => ({
  enabled: true, authenticated: false, code_sent: false, recipient: 'zo***@naver.com',
  expires_at: null, retry_after_seconds: 0, csrf_token: 'csrf-synthetic-1', ...over,
});
const authed = (over: Record<string, unknown> = {}) => mkState({ authenticated: true, expires_at: '2026-12-19T03:10:00Z', csrf_token: 'csrf-synthetic-2', ...over });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const errBody = (code: string, message = '서버 메시지') => ({ detail: { code, message } });
const lastCall = (f: ReturnType<typeof vi.fn>, i = 0) => f.mock.calls[i] as unknown as [string, RequestInit];

beforeEach(() => { setBackupCsrfToken(null); });
afterEach(() => { vi.unstubAllGlobals(); setBackupCsrfToken(null); });

describe('ownerAuth API: 요청 모양', () => {
  it('status: 같은 출처 쿠키(credentials same-origin)·no-store GET, Origin/CSRF/API 키 헤더를 직접 넣지 않는다', async () => {
    const f = vi.fn(async () => json(mkState()));
    vi.stubGlobal('fetch', f);
    const s = await getOwnerAuthStatus();
    expect(s).toEqual(mkState());
    const [url, init] = lastCall(f);
    expect(url).toBe('/api/v1/owner-auth/status');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
    expect(init.body).toBeUndefined();
    const h = new Headers(init.headers);
    for (const k of ['Origin', 'X-CSRF-Token', 'X-API-Key', 'Authorization', 'Cookie']) expect(h.get(k)).toBeNull();
  });

  it('request-code: POST, X-CSRF-Token만 붙이고 본문(수신자 등)은 보내지 않는다. Origin 수동 설정 없음', async () => {
    const f = vi.fn(async () => json(mkState({ code_sent: true, expires_at: '2026-12-19T03:05:00Z', retry_after_seconds: 60 })));
    vi.stubGlobal('fetch', f);
    const s = await requestOwnerCode('csrf-synthetic-1');
    expect(s.code_sent).toBe(true);
    const [url, init] = lastCall(f);
    expect(url).toBe('/api/v1/owner-auth/request-code');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.cache).toBe('no-store');
    expect(init.body).toBeUndefined();
    const h = new Headers(init.headers);
    expect(h.get('X-CSRF-Token')).toBe('csrf-synthetic-1');
    expect(h.get('Origin')).toBeNull();
    expect(h.get('X-API-Key')).toBeNull();
  });

  it('verify-code: JSON {code} 본문 + CSRF. 6자리 숫자가 아니면 요청 자체를 보내지 않는다', async () => {
    const f = vi.fn(async () => json(authed()));
    vi.stubGlobal('fetch', f);
    const s = await verifyOwnerCode('012345', 'csrf-synthetic-1');
    expect(s.authenticated).toBe(true);
    const [url, init] = lastCall(f);
    expect(url).toBe('/api/v1/owner-auth/verify-code');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(JSON.parse(init.body as string)).toEqual({ code: '012345' });
    const h = new Headers(init.headers);
    expect(h.get('Content-Type')).toBe('application/json');
    expect(h.get('X-CSRF-Token')).toBe('csrf-synthetic-1');
    expect(h.get('Origin')).toBeNull();
    for (const bad of ['12345', '1234567', 'abcdef', '12 456', '', '１２３４５６']) {
      await expect(verifyOwnerCode(bad, 'c')).rejects.toBeInstanceOf(OwnerAuthError);
    }
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('logout: POST + CSRF, 성공 응답은 인증 해제·csrf null', async () => {
    const f = vi.fn(async () => json(mkState({ csrf_token: null })));
    vi.stubGlobal('fetch', f);
    const s = await logoutOwner('csrf-synthetic-2');
    expect(s.authenticated).toBe(false);
    expect(s.csrf_token).toBeNull();
    const [url, init] = lastCall(f);
    expect(url).toBe('/api/v1/owner-auth/logout');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-synthetic-2');
  });

  it('CSRF 토큰·번호는 localStorage/sessionStorage/document.cookie 에 남지 않는다', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(authed())));
    await getOwnerAuthStatus();
    await verifyOwnerCode('123456', 'csrf-synthetic-1');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
  });
});

describe('ownerAuth API: 성공 응답 런타임 검증(정확히 7필드)', () => {
  it('정상 상태들은 통과(꺼짐/인증전/번호발송/인증됨)', () => {
    const off = { enabled: false, authenticated: false, code_sent: false, recipient: null, expires_at: null, retry_after_seconds: 0, csrf_token: null };
    expect(parseOwnerAuthState(off)).toEqual(off);
    expect(parseOwnerAuthState(mkState())).toEqual(mkState());
    expect(parseOwnerAuthState(mkState({ code_sent: true, expires_at: '2026-12-19T03:05:00Z', retry_after_seconds: 12 })).retry_after_seconds).toBe(12);
    expect(parseOwnerAuthState(authed()).authenticated).toBe(true);
  });

  it.each(FIELDS.map(k => [k]))('필드 %s 가 없으면 malformed', async (k) => {
    const body = mkState() as Record<string, unknown>;
    delete body[k];
    vi.stubGlobal('fetch', vi.fn(async () => json(body)));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'malformed' });
  });

  it.each([
    ['추가 필드', mkState({ extra: 1 })],
    ['enabled 문자열', mkState({ enabled: 'true' })],
    ['authenticated 숫자', mkState({ authenticated: 1 })],
    ['code_sent null', mkState({ code_sent: null })],
    ['recipient 숫자', mkState({ recipient: 5 })],
    ['retry 음수', mkState({ retry_after_seconds: -1 })],
    ['retry 소수', mkState({ retry_after_seconds: 1.5 })],
    ['retry 문자열', mkState({ retry_after_seconds: '3' })],
    ['retry 누락(null)', mkState({ retry_after_seconds: null })],
    ['expires_at 형식 다름', mkState({ code_sent: true, expires_at: '2026-12-19 03:05:00' })],
    ['expires_at 오프셋 표기', mkState({ code_sent: true, expires_at: '2026-12-19T03:05:00+00:00' })],
    ['expires_at 존재하지 않는 날짜', mkState({ code_sent: true, expires_at: '2026-13-45T25:61:61Z' })],
    ['code_sent인데 만료시각 없음', mkState({ code_sent: true })],
    ['인증됨인데 만료시각 없음', authed({ expires_at: null })],
    ['인증됨인데 csrf 없음', authed({ csrf_token: null })],
    ['csrf 빈 문자열', mkState({ csrf_token: '' })],
    ['인증됨+번호발송 동시', authed({ code_sent: true })],
    ['꺼짐인데 인증됨', mkState({ enabled: false, authenticated: true, expires_at: '2026-12-19T03:10:00Z' })],
    ['꺼짐인데 번호발송', mkState({ enabled: false, code_sent: true, expires_at: '2026-12-19T03:10:00Z' })],
    ['만료시각만 있고 상태 없음', mkState({ expires_at: '2026-12-19T03:10:00Z' })],
  ])('200 응답이어도 %s 이면 malformed(성공으로 쓰지 않음)', async (_n, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => json(body)));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'malformed', status: 200 });
  });

  it.each([['null', null], ['배열', []], ['문자열', 'ok'], ['숫자', 1]])('본문이 %s 이면 malformed', async (_n, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => json(body)));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('JSON 이 아닌 200 응답(프록시 HTML)과 빈 본문은 malformed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>login</html>', { status: 200 })));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'malformed' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('행위별 성공 조건: request-code 는 code_sent, verify 는 authenticated+csrf, logout 은 비인증', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(mkState())));
    await expect(requestOwnerCode('c')).rejects.toMatchObject({ kind: 'malformed' });
    await expect(verifyOwnerCode('123456', 'c')).rejects.toMatchObject({ kind: 'malformed' });
    vi.stubGlobal('fetch', vi.fn(async () => json(authed())));
    await expect(logoutOwner('c')).rejects.toMatchObject({ kind: 'malformed' });
    await expect(requestOwnerCode('c')).rejects.toMatchObject({ kind: 'malformed' });
  });

  it('csrf 토큰이 비어 있으면 POST 를 보내지 않는다', async () => {
    const f = vi.fn(async () => json(mkState()));
    vi.stubGlobal('fetch', f);
    await expect(requestOwnerCode('')).rejects.toBeInstanceOf(OwnerAuthError);
    await expect(verifyOwnerCode('123456', '')).rejects.toBeInstanceOf(OwnerAuthError);
    await expect(logoutOwner('')).rejects.toBeInstanceOf(OwnerAuthError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('ownerAuth API: 오류 형태·유실', () => {
  it.each([
    [400, 'owner_code_invalid'], [410, 'owner_code_expired'], [409, 'owner_code_consumed'], [403, 'owner_attempts_exceeded'],
    [403, 'owner_csrf_failed'], [403, 'owner_origin_forbidden'], [403, 'owner_auth_disabled'], [401, 'owner_auth_required'],
    [401, 'owner_auth_expired'], [502, 'owner_mail_unavailable'],
  ])('HTTP %i %s: status·code·서버 문구를 보존하고 자동 재시도하지 않는다', async (status, code) => {
    const f = vi.fn(async () => json(errBody(code, `msg-${code}`), status));
    vi.stubGlobal('fetch', f);
    await expect(verifyOwnerCode('123456', 'c')).rejects.toMatchObject({ kind: 'http', status, code, message: `msg-${code}` });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('429 owner_rate_limited 는 Retry-After 초를 그대로 읽고, 이상한 값은 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(errBody('owner_rate_limited'), 429, { 'Retry-After': '42' })));
    await expect(requestOwnerCode('c')).rejects.toMatchObject({ kind: 'http', status: 429, code: 'owner_rate_limited', retryAfter: 42 });
    for (const v of ['abc', '-5', '1.5', '']) {
      vi.stubGlobal('fetch', vi.fn(async () => json(errBody('owner_rate_limited'), 429, v ? { 'Retry-After': v } : {})));
      await expect(requestOwnerCode('c')).rejects.toMatchObject({ retryAfter: null });
    }
  });

  it('502 owner_mail_unavailable + Retry-After 60 도 보존', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(errBody('owner_mail_unavailable'), 502, { 'Retry-After': '60' })));
    await expect(requestOwnerCode('c')).rejects.toMatchObject({ status: 502, code: 'owner_mail_unavailable', retryAfter: 60 });
  });

  it('코드 없는 오류(HTML, detail 문자열)는 code=null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>502</html>', { status: 502 })));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'http', status: 502, code: null });
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'plain' }, 400)));
    await expect(getOwnerAuthStatus()).rejects.toMatchObject({ kind: 'http', status: 400, code: null });
  });

  it('응답 유실(fetch 거부)은 kind network 이고 한 번만 시도', async () => {
    const f = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    vi.stubGlobal('fetch', f);
    await expect(requestOwnerCode('c')).rejects.toMatchObject({ kind: 'network', status: 0 });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('오류 객체와 메시지에 CSRF 토큰·입력한 번호가 들어가지 않는다', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(errBody('owner_code_invalid', '번호가 맞지 않습니다.'), 400)));
    try { await verifyOwnerCode('654321', 'csrf-secret-xyz'); expect.unreachable(); } catch (e) {
      const dump = JSON.stringify({ m: (e as Error).message, ...(e as object) });
      expect(dump).not.toContain('654321');
      expect(dump).not.toContain('csrf-secret-xyz');
    }
  });
});

describe('client.ts: 백업 바이너리 POST 에만 CSRF 연결', () => {
  const zipRes = () => new Response(new Uint8Array([80, 75, 3, 4]), { status: 200, headers: { 'Content-Type': 'application/zip' } });

  it('토큰이 있으면 preview/restore 에 X-CSRF-Token 이 붙고, 확인 헤더·ZIP 본문 계약은 그대로', async () => {
    setBackupCsrfToken('csrf-synthetic-2');
    const f = vi.fn(async () => json({ status: 'ok' }));
    vi.stubGlobal('fetch', f);
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'a.zip', { type: 'application/zip' });
    await previewBackup(file).catch(() => undefined);   // 응답 형식 검증은 다른 시험의 몫. 여기서는 요청 헤더만 본다.
    await restoreBackup(file, 'tok-1').catch(() => undefined);
    const [, p] = lastCall(f, 0);
    const [, r] = lastCall(f, 1);
    expect(new Headers(p.headers).get('X-CSRF-Token')).toBe('csrf-synthetic-2');
    expect(new Headers(p.headers).get('Content-Type')).toBe('application/zip');
    expect(p.body).toBe(file);
    expect(p.credentials).toBe('same-origin');
    expect(new Headers(r.headers).get('X-CSRF-Token')).toBe('csrf-synthetic-2');
    expect(new Headers(r.headers).get('X-Backup-Confirm')).toBe('RESTORE');
    expect(new Headers(r.headers).get('X-Backup-Confirm-Token')).toBe('tok-1');
    expect(new Headers(r.headers).get('Origin')).toBeNull();
  });

  it('토큰을 지우면(null) 더 붙지 않는다', async () => {
    setBackupCsrfToken('csrf-synthetic-2');
    setBackupCsrfToken(null);
    const f = vi.fn(async () => json({ status: 'ok' }));
    vi.stubGlobal('fetch', f);
    await previewBackup(new File([new Uint8Array([80, 75, 3, 4])], 'a.zip')).catch(() => undefined);
    expect(new Headers(lastCall(f)[1].headers).get('X-CSRF-Token')).toBeNull();
  });

  it('다운로드(GET)와 일반 JSON API 에는 토큰이 있어도 붙지 않고 JSON 요청 모양은 그대로', async () => {
    setBackupCsrfToken('csrf-synthetic-2');
    const f = vi.fn(async () => zipRes());
    vi.stubGlobal('fetch', f);
    await downloadBackup();
    expect(new Headers(lastCall(f)[1].headers).get('X-CSRF-Token')).toBeNull();
    f.mockImplementation(async () => json({ ok: 1 }));
    await api.post('/accounts', { a: 1 });
    await api.get('/accounts');
    await api.patch('/accounts/1', { a: 2 });
    for (const i of [1, 2, 3]) expect(new Headers(lastCall(f, i)[1].headers).get('X-CSRF-Token')).toBeNull();
    expect(new Headers(lastCall(f, 1)[1].headers).get('Content-Type')).toBe('application/json');
    expect(lastCall(f, 1)[1].credentials).toBeUndefined();   // 일반 API 요청 옵션 불변
  });

  it('빈 문자열 토큰은 없는 것으로 취급', async () => {
    setBackupCsrfToken('');
    const f = vi.fn(async () => json({ status: 'ok' }));
    vi.stubGlobal('fetch', f);
    await previewBackup(new File([new Uint8Array([80, 75, 3, 4])], 'a.zip')).catch(() => undefined);
    expect(new Headers(lastCall(f)[1].headers).get('X-CSRF-Token')).toBeNull();
  });
});
