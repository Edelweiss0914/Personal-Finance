import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { OwnerAuthPanel, type OwnerAuthGuard } from '../components/manage/OwnerAuthPanel';
import { api, setBackupCsrfToken } from '../api/client';

// 모든 값은 가상 합성 예시. fetch 만 가짜로 바꾸고 실제 ownerAuth API 코드를 그대로 통과시킨다. 실브라우저·실서버·실메일 시험이 아니다.
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString().replace(/\.\d{3}Z$/, 'Z');
const mkState = (over: Record<string, unknown> = {}) => ({
  enabled: true, authenticated: false, code_sent: false, recipient: 'zo***@naver.com',
  expires_at: null, retry_after_seconds: 0, csrf_token: 'csrf-synthetic-1', ...over,
});
const sent = (over: Record<string, unknown> = {}) => mkState({ code_sent: true, expires_at: '2099-12-19T03:05:00Z', ...over });
const authed = (over: Record<string, unknown> = {}) => mkState({ authenticated: true, expires_at: '2099-12-19T03:10:00Z', csrf_token: 'csrf-synthetic-2', ...over });
const off = () => ({ enabled: false, authenticated: false, code_sent: false, recipient: null, expires_at: null, retry_after_seconds: 0, csrf_token: null });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const errRes = (status: number, code: string, headers: Record<string, string> = {}) =>
  json({ detail: { code, message: `서버:${code}` } }, status, headers);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type Handler = ReturnType<typeof vi.fn<() => Response | Promise<Response>>>;
function setup() {
  const routes: Record<'status' | 'request' | 'verify' | 'logout' | 'other', Handler> = {
    status: vi.fn(), request: vi.fn(), verify: vi.fn(), logout: vi.fn(), other: vi.fn(() => json({ status: 'ok' })),
  };
  const f = vi.fn(async (url: string) => {
    const tail = String(url).split('/owner-auth/')[1];
    const key = tail === undefined ? 'other' : tail === 'status' ? 'status' : tail === 'request-code' ? 'request' : tail === 'verify-code' ? 'verify' : 'logout';
    const res = routes[key]();
    if (!res) throw new Error(`테스트에서 ${key} 응답을 지정하지 않음`);
    return res;
  });
  vi.stubGlobal('fetch', f);
  const posts = () => f.mock.calls.filter(c => ((c as unknown as [string, RequestInit])[1]?.method) === 'POST').map(c => c[0] as string);
  const init = (i: number) => f.mock.calls[i] as unknown as [string, RequestInit];
  return { routes, f, posts, init };
}

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); setBackupCsrfToken(null); });

const requestBtn = () => screen.getByRole('button', { name: /인증번호.*받기/ });
const verifyBtn = () => screen.getByRole('button', { name: /인증 확인/ });
const logoutBtn = () => screen.getByRole('button', { name: /로그아웃/ });
const codeInput = () => screen.getByLabelText('인증번호 6자리') as HTMLInputElement;
const typeCode = (v: string) => fireEvent.change(codeInput(), { target: { value: v } });
const notice = () => screen.findByTestId('owner-auth-notice');
// 최초 조회가 이제 unknown→recovered 를 부모에 알린다(이유는 파일 끝 describe 참고). 기존 '알림 없음/1번' 단언은 그 두 알림을 앞에 둔 정확한 순서 단언으로 바꿔 더 엄격히 유지한다.
const seen = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map(c => (c[0] as { reason: string }).reason);

describe('OwnerAuthPanel 상태 표시', () => {
  it('조회 중 안내 → 기능 꺼짐 안내(인증 입력창·단추 없음)', async () => {
    const d = deferred<Response>();
    const { routes } = setup();
    routes.status.mockReturnValue(d.promise);
    render(<OwnerAuthPanel />);
    expect(screen.getByTestId('owner-auth-panel')).toHaveTextContent('인증 상태를 확인하는 중');
    d.resolve(json(off()));
    expect(await screen.findByTestId('owner-auth-disabled')).toHaveTextContent('이메일 인증이 꺼져 있습니다');
    expect(screen.queryByRole('button', { name: /인증번호/ })).toBeNull();
    expect(screen.queryByLabelText('인증번호 6자리')).toBeNull();
  });

  it('인증 전: 고정된 마스킹 수신자만 보이고 수신자 입력칸은 없다. 상태 조회만 하고 메일 요청은 보내지 않는다', async () => {
    const { routes, posts, init } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    render(<OwnerAuthPanel />);
    const p = await screen.findByTestId('owner-auth-panel');
    await waitFor(() => expect(p).toHaveTextContent('인증이 필요합니다'));
    expect(p).toHaveTextContent('zo***@naver.com');
    expect(document.querySelector('input[type="email"]')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(requestBtn()).toBeEnabled();
    expect(posts()).toHaveLength(0);
    expect(init(0)[1].credentials).toBe('same-origin');
    expect(p.textContent).not.toContain('csrf-synthetic-1');
  });

  it('상태 조회 실패(네트워크/형식 오류/HTML)는 인증된 것으로 보이지 않고 다시 확인할 수 있다', async () => {
    const { routes, f } = setup();
    routes.status.mockImplementationOnce(() => { throw new TypeError('Failed to fetch'); });
    render(<OwnerAuthPanel />);
    expect(await screen.findByTestId('owner-auth-error')).toHaveTextContent('인증 상태를 확인하지 못했습니다');
    expect(screen.queryByRole('button', { name: /로그아웃/ })).toBeNull();
    routes.status.mockImplementationOnce(() => json({ ...authed(), extra: 1 }));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('owner-auth-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /로그아웃/ })).toBeNull();
    routes.status.mockImplementationOnce(() => new Response('<html>502</html>', { status: 502 }));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(3));
    routes.status.mockImplementationOnce(() => json(mkState()));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await waitFor(() => expect(screen.queryByTestId('owner-auth-error')).toBeNull());
    expect(requestBtn()).toBeEnabled();
  });
});

describe('OwnerAuthPanel 번호 요청·확인', () => {
  it('요청 연타는 POST 1번, CSRF 전달, 성공 시 번호 입력칸·만료시각·재발송 대기를 서버 값 그대로 보여 준다', async () => {
    const d = deferred<Response>();
    const { routes, posts, init, f } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    routes.request.mockReturnValue(d.promise);
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    fireEvent.click(requestBtn()); fireEvent.click(requestBtn());
    expect(posts()).toEqual(['/api/v1/owner-auth/request-code']);
    const reqCall = f.mock.calls.findIndex(c => (c as unknown as [string, RequestInit])[1]?.method === 'POST');
    expect(new Headers(init(reqCall)[1].headers).get('X-CSRF-Token')).toBe('csrf-synthetic-1');
    expect(init(reqCall)[1].body).toBeUndefined();
    d.resolve(json(sent({ retry_after_seconds: 60 })));
    const p = screen.getByTestId('owner-auth-panel');
    await waitFor(() => expect(p).toHaveTextContent('인증번호를 보냈습니다'));
    expect(p).toHaveTextContent('2099-12-19 03:05:00 UTC');
    expect(p).toHaveTextContent('zo***@naver.com');
    expect(screen.getByTestId('owner-auth-retry')).toHaveTextContent('60초');
    expect(requestBtn()).toBeDisabled();
    expect(codeInput()).toBeEnabled();
    expect(posts()).toHaveLength(1);
  });

  it('입력은 숫자만 6자리까지, 6자리가 되기 전에는 확인 단추가 비활성', async () => {
    const { routes } = setup();
    routes.status.mockImplementation(() => json(sent()));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    expect(codeInput().type).toBe('text');
    expect(verifyBtn()).toBeDisabled();
    typeCode('12a-3 4567');
    expect(codeInput().value).toBe('123456');
    expect(verifyBtn()).toBeEnabled();
    typeCode('12345');
    expect(verifyBtn()).toBeDisabled();
  });

  it('확인 성공: JSON code + CSRF 로 1번, 인증됨 화면(만료시각·로그아웃), 번호 칸 비움, 부모에 started 알림, 비밀은 화면·저장소에 없다', async () => {
    const d = deferred<Response>();
    const onSessionChange = vi.fn();
    const { routes, posts, init, f } = setup();
    routes.status.mockImplementation(() => json(sent()));
    routes.verify.mockReturnValue(d.promise);
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('012345');
    fireEvent.click(verifyBtn()); fireEvent.click(verifyBtn());
    expect(posts()).toEqual(['/api/v1/owner-auth/verify-code']);
    const i = f.mock.calls.findIndex(c => (c as unknown as [string, RequestInit])[1]?.method === 'POST');
    expect(JSON.parse(init(i)[1].body as string)).toEqual({ code: '012345' });
    expect(new Headers(init(i)[1].headers).get('X-CSRF-Token')).toBe('csrf-synthetic-1');
    d.resolve(json(authed()));
    const ok = await screen.findByTestId('owner-auth-authed');
    expect(ok).toHaveTextContent('인증되었습니다');
    expect(ok).toHaveTextContent('2099-12-19 03:10:00 UTC');
    expect(logoutBtn()).toBeEnabled();
    expect(screen.queryByLabelText('인증번호 6자리')).toBeNull();
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered', 'started']);   // 최초 조회 unknown→recovered 뒤 started 1번만
    expect(onSessionChange).toHaveBeenCalledWith({ reason: 'started' });
    const all = document.body.textContent ?? '';
    expect(all).not.toContain('012345');
    expect(all).not.toContain('csrf-synthetic');
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
  });

  it('성공 응답이어도 인증 상태가 아니면 인증 성공으로 처리하지 않는다(형식 오류 안내, 부모 알림 없음)', async () => {
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockImplementation(() => json(sent()));
    routes.verify.mockImplementation(() => json(mkState()));
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('123456');
    fireEvent.click(verifyBtn());
    expect(await notice()).toHaveTextContent('응답 형식이 올바르지 않아');
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered']);   // 최초 조회 알림 외 세션 변경 알림 없음
  });

  it.each([
    [400, 'owner_code_invalid', '인증번호가 맞지 않습니다', false],
    [410, 'owner_code_expired', '인증번호 시간이 지났습니다', true],
    [409, 'owner_code_consumed', '이미 사용된 인증번호입니다', true],
    [403, 'owner_attempts_exceeded', '입력 횟수를 초과했습니다', true],
    [403, 'owner_origin_forbidden', '허용되지 않은 접속 주소', false],
  ])('확인 오류 %i %s: 구분 안내, 자동 재전송 없음(POST 1번)', async (status, code, text, refresh) => {
    const { routes, posts, f } = setup();
    routes.status.mockImplementation(() => json(sent()));
    routes.verify.mockImplementation(() => errRes(status, code));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('123456');
    fireEvent.click(verifyBtn());
    expect(await notice()).toHaveTextContent(text);
    if (refresh) await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBe(2));
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toHaveLength(1);
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();
  });

  it('오입력 뒤에도 같은 칸에서 다시 입력해 확인할 수 있다(번호 칸은 비워짐)', async () => {
    const { routes, posts } = setup();
    routes.status.mockImplementation(() => json(sent()));
    routes.verify.mockImplementationOnce(() => errRes(400, 'owner_code_invalid'));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('111111'); fireEvent.click(verifyBtn());
    await notice();
    expect(codeInput().value).toBe('');
    expect(verifyBtn()).toBeDisabled();
    routes.verify.mockImplementationOnce(() => json(authed()));
    typeCode('222222'); fireEvent.click(verifyBtn());
    await screen.findByTestId('owner-auth-authed');
    expect(posts()).toHaveLength(2);
  });

  it.each([
    ['429 제한', () => errRes(429, 'owner_rate_limited', { 'Retry-After': '90' }), '요청이 너무 많습니다', /(89|90)초/],
    ['502 메일 불가(결과 불명)', () => errRes(502, 'owner_mail_unavailable', { 'Retry-After': '60' }), '메일 발송에 실패했거나 결과를 확인하지 못했습니다', /(59|60)초/],
  ])('요청 오류 %s: 안내 + 서버 Retry-After 그대로 대기 + 자동 재발송 없음', async (_n, res, text, wait) => {
    // This tests Retry-After mapping, not elapsed wall time; keep the response instant deterministic.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T00:00:00Z'));
    const { routes, posts } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    routes.request.mockImplementation(res as () => Response);
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    fireEvent.click(requestBtn());
    expect(await notice()).toHaveTextContent(text);
    await waitFor(() => expect(screen.getByTestId('owner-auth-retry')).toHaveTextContent(wait));
    expect(requestBtn()).toBeDisabled();
    fireEvent.click(requestBtn());
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toHaveLength(1);
  });

  it('메일 불가 안내는 메일이 안 갔다고 단정하지 않는다', async () => {
    const { routes } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    routes.request.mockImplementation(() => errRes(502, 'owner_mail_unavailable', { 'Retry-After': '60' }));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    fireEvent.click(requestBtn());
    const n = await notice();
    expect(n).toHaveTextContent('받은 편지함');
    expect(n.textContent).not.toMatch(/발송되지 않았|보내지 않았|전송되지 않/);
  });

  it('요청 응답 유실(네트워크)은 발송 여부 불명으로 안내하고 상태만 다시 읽는다(POST 재전송 없음)', async () => {
    const { routes, posts, f } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    routes.request.mockImplementation(() => { throw new TypeError('Failed to fetch'); });
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    fireEvent.click(requestBtn());
    const n = await notice();
    expect(n).toHaveTextContent('서버 응답을 받지 못했습니다');
    expect(n).toHaveTextContent('받은 편지함');
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBe(2));
    expect(posts()).toHaveLength(1);
  });

  it('owner_csrf_failed: 상태를 다시 준비(GET)하되 요청을 자동 재전송하지 않고, 새 토큰으로 사용자가 다시 눌러야 한다', async () => {
    const { routes, posts, f, init } = setup();
    routes.status.mockImplementationOnce(() => json(mkState()));
    routes.request.mockImplementationOnce(() => errRes(403, 'owner_csrf_failed'));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    routes.status.mockImplementation(() => json(mkState({ csrf_token: 'csrf-synthetic-NEW' })));
    fireEvent.click(requestBtn());
    expect(await notice()).toHaveTextContent('보안 확인에 실패');
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBe(2));
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toHaveLength(1);
    routes.request.mockImplementationOnce(() => json(sent()));
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    fireEvent.click(requestBtn());
    await waitFor(() => expect(posts()).toHaveLength(2));
    const i = f.mock.calls.map((c, k) => [c, k] as const).filter(([c]) => (c as unknown as [string, RequestInit])[1]?.method === 'POST')[1][1];
    expect(new Headers(init(i)[1].headers).get('X-CSRF-Token')).toBe('csrf-synthetic-NEW');
  });

  it('요청/확인 POST 가 403 owner_auth_disabled 이면 꺼짐 안내로 바뀐다', async () => {
    const { routes } = setup();
    routes.status.mockImplementationOnce(() => json(mkState()));
    routes.request.mockImplementation(() => errRes(403, 'owner_auth_disabled'));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    routes.status.mockImplementation(() => json(off()));
    fireEvent.click(requestBtn());
    expect(await screen.findByTestId('owner-auth-disabled')).toBeInTheDocument();
  });
});

describe('OwnerAuthPanel 재발송 대기·만료(실제 타이머, 짧은 합성 시간)', () => {
  it('재발송 대기는 서버 초를 그대로 보여 주고 시간이 지나면 줄다가 0이 되면 다시 받기가 열린다', async () => {
    const { routes } = setup();
    routes.status.mockImplementation(() => json(sent({ retry_after_seconds: 2 })));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(screen.getByTestId('owner-auth-retry')).toHaveTextContent('2초'));
    expect(requestBtn()).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('owner-auth-retry')).toHaveTextContent('1초'), { timeout: 2500 });
    await waitFor(() => expect(requestBtn()).toBeEnabled(), { timeout: 3000 });
    expect(screen.queryByTestId('owner-auth-retry')).toBeNull();
  }, 9000);

  it('번호 만료 시각이 지나면 입력을 막고 다시 받으라고 안내한다', async () => {
    const { routes } = setup();
    routes.status.mockImplementation(() => json(sent({ expires_at: iso(1500) })));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(codeInput()).toBeEnabled());
    await waitFor(() => expect(screen.getByTestId('owner-auth-panel')).toHaveTextContent('인증번호 시간이 지났습니다'), { timeout: 3000 });
    expect(codeInput()).toBeDisabled();
    expect(verifyBtn()).toBeDisabled();
  }, 9000);

  it('인증 세션 만료 시각이 지나면 인증 해제로 보이고 부모에 ended 알림 + 서버 상태 재조회(GET). POST 는 없다', async () => {
    const onSessionChange = vi.fn();
    const { routes, posts, f } = setup();
    routes.status.mockImplementationOnce(() => json(authed({ expires_at: iso(1500) })));
    routes.status.mockImplementation(() => json(mkState({ csrf_token: 'csrf-synthetic-3' })));
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    await waitFor(() => expect(onSessionChange).toHaveBeenCalledWith({ reason: 'ended' }), { timeout: 3500 });
    expect(await notice()).toHaveTextContent('인증 시간이 지났습니다');
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBe(2));
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered', 'ended']);
    expect(posts()).toHaveLength(0);
    // 만료 뒤에는 CSRF 토큰이 백업 요청에 붙지 않는다.
    await api.postBinary('/backups/preview', new Blob(['x']));
    const last = f.mock.calls[f.mock.calls.length - 1] as unknown as [string, RequestInit];
    expect(new Headers(last[1].headers).get('X-CSRF-Token')).toBeNull();
  }, 9000);
});

describe('OwnerAuthPanel 로그아웃·세대·잠금', () => {
  it('로그아웃: CSRF POST 1번 → ended 알림 → 상태 재조회(GET) 후 새 context 의 토큰으로 인증 전 화면', async () => {
    const onSessionChange = vi.fn();
    const { routes, posts, f, init } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    routes.logout.mockImplementation(() => json(mkState({ csrf_token: null })));
    routes.status.mockImplementation(() => json(mkState({ csrf_token: 'csrf-synthetic-after-logout' })));
    fireEvent.click(logoutBtn()); fireEvent.click(logoutBtn());
    await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    expect(posts()).toEqual(['/api/v1/owner-auth/logout']);
    const i = f.mock.calls.findIndex(c => (c as unknown as [string, RequestInit])[1]?.method === 'POST');
    expect(new Headers(init(i)[1].headers).get('X-CSRF-Token')).toBe('csrf-synthetic-2');
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered', 'ended']);
    expect(onSessionChange).toHaveBeenCalledWith({ reason: 'ended' });
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBe(2));
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    routes.request.mockImplementation(() => json(sent()));
    fireEvent.click(requestBtn());
    await waitFor(() => expect(posts()).toHaveLength(2));
    const j = f.mock.calls.map((c, k) => [c, k] as const).filter(([c]) => (c as unknown as [string, RequestInit])[1]?.method === 'POST')[1][1];
    expect(new Headers(init(j)[1].headers).get('X-CSRF-Token')).toBe('csrf-synthetic-after-logout');
  });

  it('로그아웃 실패(403 CSRF)는 로그아웃됐다고 말하지 않고 상태를 다시 읽는다', async () => {
    const onSessionChange = vi.fn();
    const { routes, f } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    routes.logout.mockImplementation(() => errRes(403, 'owner_csrf_failed'));
    routes.status.mockImplementation(() => json(authed()));
    fireEvent.click(logoutBtn());
    expect(await notice()).toHaveTextContent('로그아웃하지 못했습니다');
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length).toBe(2));
    expect(screen.getByTestId('owner-auth-authed')).toBeInTheDocument();
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered']);
  });

  it('로그아웃 성공 응답이어도 인증 상태가 남아 있으면 로그아웃으로 처리하지 않는다', async () => {
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockImplementation(() => json(authed()));
    routes.logout.mockImplementation(() => json(authed()));
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    fireEvent.click(logoutBtn());
    expect(await notice()).toHaveTextContent('응답 형식이 올바르지 않아');
    expect(screen.getByTestId('owner-auth-authed')).toBeInTheDocument();
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered']);
  });

  it('인증됨 동안에만 백업 POST 에 CSRF 토큰이 연결되고 로그아웃·언마운트하면 사라진다(메모리만)', async () => {
    const { routes, f } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    const { unmount } = render(<OwnerAuthPanel />);
    await screen.findByTestId('owner-auth-authed');
    await api.postBinary('/backups/preview', new Blob(['x']));
    const hdr = (n: number) => new Headers(((f.mock.calls[n] as unknown as [string, RequestInit])[1]).headers).get('X-CSRF-Token');
    expect(hdr(f.mock.calls.length - 1)).toBe('csrf-synthetic-2');
    unmount();
    await api.postBinary('/backups/preview', new Blob(['x']));
    expect(hdr(f.mock.calls.length - 1)).toBeNull();
  });

  it('인증 전(미인증) 상태의 토큰은 백업 POST 에 붙지 않는다', async () => {
    const { routes, f } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    await api.postBinary('/backups/preview', new Blob(['x']));
    const last = f.mock.calls[f.mock.calls.length - 1] as unknown as [string, RequestInit];
    expect(new Headers(last[1].headers).get('X-CSRF-Token')).toBeNull();
  });

  it('오래된 상태 응답(세대)은 새 상태를 덮어쓰지 못한다', async () => {
    const d1 = deferred<Response>();
    const { routes } = setup();
    routes.status.mockReturnValueOnce(d1.promise);
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} />);
    routes.status.mockImplementationOnce(() => json(authed({ csrf_token: 'csrf-synthetic-NEW' })));
    rerender(<OwnerAuthPanel refreshSignal={1} />);
    await screen.findByTestId('owner-auth-authed');
    d1.resolve(json(mkState()));   // 먼저 보낸 요청의 늦은 응답
    await new Promise(r => setTimeout(r, 30));
    expect(screen.getByTestId('owner-auth-authed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /인증번호.*받기/ })).toBeNull();
  });

  it('확인 요청이 진행 중일 때 들어온 상태 새로고침은 확인 결과를 덮어쓰지 못하고 끝난 뒤에 실행된다', async () => {
    const d = deferred<Response>();
    const onSessionChange = vi.fn();
    const { routes, f } = setup();
    routes.status.mockImplementationOnce(() => json(sent()));
    routes.verify.mockReturnValue(d.promise);
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} onSessionChange={onSessionChange} />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('123456'); fireEvent.click(verifyBtn());
    routes.status.mockImplementation(() => json(authed()));
    rerender(<OwnerAuthPanel refreshSignal={1} onSessionChange={onSessionChange} />);
    await new Promise(r => setTimeout(r, 30));
    expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status')).toHaveLength(1);
    d.resolve(json(authed()));
    await screen.findByTestId('owner-auth-authed');
    await waitFor(() => expect(f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status')).toHaveLength(2));
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered', 'started']);
  });

  it('다른 탭에서 세션이 바뀌어 CSRF 가 달라졌으면 replaced 로 알린다', async () => {
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    routes.status.mockImplementationOnce(() => json(authed({ csrf_token: 'csrf-synthetic-OTHER-TAB' })));
    rerender(<OwnerAuthPanel refreshSignal={1} onSessionChange={onSessionChange} />);
    await waitFor(() => expect(onSessionChange).toHaveBeenCalledWith({ reason: 'replaced' }));
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered', 'replaced']);
  });

  it('같은 세션을 다시 읽기만 하면 알림이 없다', async () => {
    const onSessionChange = vi.fn();
    const { routes, f } = setup();
    routes.status.mockImplementation(() => json(authed()));
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    rerender(<OwnerAuthPanel refreshSignal={1} onSessionChange={onSessionChange} />);
    await waitFor(() => expect(f).toHaveBeenCalledTimes(2));
    await new Promise(r => setTimeout(r, 30));
    expect(seen(onSessionChange)).toEqual(['unknown', 'recovered']);
  });

  it('locked(복원 처리 중)이면 번호 요청·확인·로그아웃이 모두 막히고 POST 가 나가지 않는다', async () => {
    const { routes, posts } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    const { unmount } = render(<OwnerAuthPanel locked />);
    await screen.findByTestId('owner-auth-authed');
    expect(logoutBtn()).toBeDisabled();
    fireEvent.click(logoutBtn());
    expect(screen.getByTestId('owner-auth-panel')).toHaveTextContent('복원 처리 중');
    unmount();
    routes.status.mockImplementation(() => json(sent()));
    render(<OwnerAuthPanel locked />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('123456');
    expect(codeInput()).toBeDisabled();
    expect(verifyBtn()).toBeDisabled();
    fireEvent.click(verifyBtn());
    expect(requestBtn()).toBeDisabled();
    fireEvent.click(requestBtn());
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toHaveLength(0);
  });

  it('StrictMode(효과 이중 실행)에서도 최종 상태가 맞고 번호 요청 POST 는 클릭당 1번이다', async () => {
    const { routes, posts } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    routes.request.mockImplementation(() => json(sent({ retry_after_seconds: 60 })));
    render(<StrictMode><OwnerAuthPanel /></StrictMode>);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    expect(posts()).toHaveLength(0);
    fireEvent.click(requestBtn()); fireEvent.click(requestBtn());
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    expect(posts()).toEqual(['/api/v1/owner-auth/request-code']);
  });

  it('조회 중 언마운트되어도 늦은 응답이 화면/CSRF 에 반영되지 않는다', async () => {
    const d = deferred<Response>();
    const { routes, f } = setup();
    routes.status.mockReturnValue(d.promise);
    const { unmount } = render(<OwnerAuthPanel />);
    unmount();
    d.resolve(json(authed()));
    await new Promise(r => setTimeout(r, 30));
    await api.postBinary('/backups/preview', new Blob(['x']));
    const last = f.mock.calls[f.mock.calls.length - 1] as unknown as [string, RequestInit];
    expect(new Headers(last[1].headers).get('X-CSRF-Token')).toBeNull();
  });
});

// ── 보완: 상태 조회 실패 = 별개의 '알 수 없음', 결과 불명 5xx/응답 유실, 부모-자식 동기 guard ─────────────────
describe('OwnerAuthPanel 상태 알 수 없음(unknown)', () => {
  const statusCalls = (f: { mock: { calls: unknown[][] } }) => f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length;
  const csrfHeader = async (f: { mock: { calls: unknown[][] } }) => {
    await api.postBinary('/backups/preview', new Blob(['x']));
    const last = f.mock.calls[f.mock.calls.length - 1] as unknown as [string, RequestInit];
    return new Headers(last[1].headers).get('X-CSRF-Token');
  };

  it('인증됨 화면에서 상태 재조회가 실패하면 인증됨/미인증과 별개로 알 수 없음으로 바뀌고 백업 CSRF 가 끊기며 부모에 unknown 이 알려진다. 성공해야 다시 준비된다', async () => {
    const onSessionChange = vi.fn();
    const { routes, f } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    expect(await csrfHeader(f)).toBe('csrf-synthetic-2');
    routes.status.mockImplementationOnce(() => { throw new TypeError('Failed to fetch'); });
    rerender(<OwnerAuthPanel refreshSignal={1} onSessionChange={onSessionChange} />);
    const err = await screen.findByTestId('owner-auth-error');
    expect(err).toHaveTextContent('알 수 없');
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();           // 인증됨으로 계속 보이지 않는다
    expect(screen.queryByTestId('owner-auth-status')).toBeNull();           // 미인증(번호 요청 가능)으로도 보이지 않는다
    expect(screen.queryByRole('button', { name: /로그아웃/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /인증번호/ })).toBeNull();
    expect(await csrfHeader(f)).toBeNull();                                  // 백업 쓰기에 이전 CSRF 를 쓰지 않는다
    expect(onSessionChange).toHaveBeenCalledWith({ reason: 'unknown' });
    routes.status.mockImplementationOnce(() => json(authed()));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await screen.findByTestId('owner-auth-authed');
    expect(screen.queryByTestId('owner-auth-error')).toBeNull();
    expect(await csrfHeader(f)).toBe('csrf-synthetic-2');                    // 상태 확인에 성공한 뒤에만 재연결
    expect(onSessionChange).toHaveBeenLastCalledWith({ reason: 'recovered' });
    expect(statusCalls(f)).toBe(3);
  });

  it('번호 입력 대기 화면에서 상태 조회가 실패하면 요청·확인 단추가 사라지고 POST 가 나가지 않는다', async () => {
    const { routes, posts } = setup();
    routes.status.mockImplementationOnce(() => json(sent()));
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    routes.status.mockImplementationOnce(() => new Response('<html>502</html>', { status: 502 }));
    rerender(<OwnerAuthPanel refreshSignal={1} />);
    await screen.findByTestId('owner-auth-error');
    expect(screen.queryByLabelText('인증번호 6자리')).toBeNull();
    expect(screen.queryByRole('button', { name: /인증번호|인증 확인/ })).toBeNull();
    expect(posts()).toHaveLength(0);
  });
});

describe('OwnerAuthPanel 결과 불명(코드 없는 5xx·응답 유실·잘못된 성공 응답)', () => {
  const statusCalls = (f: { mock: { calls: unknown[][] } }) => f.mock.calls.filter(c => c[0] === '/api/v1/owner-auth/status').length;
  const html5xx = (status = 500) => new Response('<html>proxy error</html>', { status });
  type Op = 'request' | 'verify' | 'logout';
  const cases: Array<[string, Op, () => Response | never, RegExp]> = [
    ['request 502(코드 없음)', 'request', () => html5xx(502), /받은 편지함/],
    ['request 500(코드 없음)', 'request', () => html5xx(500), /받은 편지함/],
    ['verify 500(코드 없음)', 'verify', () => html5xx(500), /인증/],
    ['verify 504(코드 없음)', 'verify', () => html5xx(504), /인증/],
    ['logout 500(코드 없음)', 'logout', () => html5xx(500), /로그아웃/],
    ['logout 응답 유실', 'logout', () => { throw new TypeError('Failed to fetch'); }, /로그아웃/],
    ['verify 응답 유실', 'verify', () => { throw new TypeError('Failed to fetch'); }, /인증/],
    ['request 잘못된 성공 응답', 'request', () => json({ ...sent(), extra: 1 }), /받은 편지함/],
    ['verify 잘못된 성공 응답', 'verify', () => json({ ...authed(), extra: 1 }), /인증/],
    ['logout 잘못된 성공 응답', 'logout', () => json({ ...mkState(), extra: 1 }), /로그아웃/],
  ];

  async function arrange(op: Op) {
    const h = setup();
    h.routes.status.mockImplementationOnce(() => json(op === 'logout' ? authed() : op === 'verify' ? sent() : mkState()));
    render(<OwnerAuthPanel />);
    if (op === 'logout') await screen.findByTestId('owner-auth-authed');
    else if (op === 'verify') { await waitFor(() => expect(codeInput()).toBeInTheDocument()); typeCode('123456'); }
    else await waitFor(() => expect(requestBtn()).toBeEnabled());
    return h;
  }
  const act1 = (op: Op) => fireEvent.click(op === 'logout' ? logoutBtn() : op === 'verify' ? verifyBtn() : requestBtn());

  it.each(cases)('%s: "이미 처리됐을 수 있다"고 안내하고 GET status 만 재조회한다(쓰기 재전송 없음). 재조회 결과를 그대로 반영한다', async (_n, op, make, topic) => {
    const { routes, posts, f } = await arrange(op);
    routes[op].mockImplementation(make);
    // 서버는 실제로 처리를 끝낸 상태라고 가정(합성): 재조회 응답이 처리 결과를 보여 준다.
    routes.status.mockImplementation(() => json(op === 'logout' ? mkState({ csrf_token: 'csrf-synthetic-AFTER' }) : op === 'verify' ? authed({ csrf_token: 'csrf-synthetic-AFTER' }) : sent()));
    act1(op);
    const n = await notice();
    expect(n).toHaveTextContent('이미 처리됐을 수 있습니다');
    expect(n).toHaveTextContent(topic);
    expect(n.textContent).not.toMatch(/처리하지 않았습니다|저장되지 않|발송되지 않|보내지 않았/);
    await waitFor(() => expect(statusCalls(f)).toBe(2));
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toEqual([`/api/v1/owner-auth/${op === 'request' ? 'request-code' : op === 'verify' ? 'verify-code' : 'logout'}`]);   // 자동 재전송 없음
    if (op === 'verify') await screen.findByTestId('owner-auth-authed');
    if (op === 'logout') await waitFor(() => expect(screen.queryByTestId('owner-auth-authed')).toBeNull());
    if (op === 'request') await waitFor(() => expect(codeInput()).toBeInTheDocument());
  });

  it.each([['request' as Op], ['verify' as Op], ['logout' as Op]])('%s 결과 불명 뒤 GET 재조회마저 실패하면 알 수 없음 상태를 유지하고 단추를 막는다', async (op) => {
    const { routes, posts, f } = await arrange(op);
    routes[op].mockImplementation(() => html5xx(500));
    routes.status.mockImplementation(() => { throw new TypeError('Failed to fetch'); });
    act1(op);
    expect(await notice()).toHaveTextContent('이미 처리됐을 수 있습니다');
    await screen.findByTestId('owner-auth-error');
    await waitFor(() => expect(statusCalls(f)).toBe(2));
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();
    expect(screen.queryByTestId('owner-auth-status')).toBeNull();
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toHaveLength(1);
  });

  it('확정된 거절(코드 있는 4xx)·발송 한도·재입력 안내는 그대로이고 불필요하게 결과 불명으로 말하지 않는다', async () => {
    const { routes, posts } = setup();
    routes.status.mockImplementation(() => json(sent()));
    routes.verify.mockImplementation(() => errRes(400, 'owner_code_invalid'));
    render(<OwnerAuthPanel />);
    await waitFor(() => expect(codeInput()).toBeInTheDocument());
    typeCode('123456'); fireEvent.click(verifyBtn());
    const n = await notice();
    expect(n).toHaveTextContent('인증번호가 맞지 않습니다');
    expect(n.textContent).not.toContain('이미 처리됐을 수 있습니다');
    expect(codeInput().value).toBe('');
    expect(posts()).toHaveLength(1);
  });
});

describe('OwnerAuthPanel 부모 동기 guard', () => {
  it('부모가 복원 시작을 동기 guard 에 표시하면(렌더 전) 로그아웃 클릭은 POST 를 보내지 않는다', async () => {
    const { routes, posts } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    const guard: { current: OwnerAuthGuard } = { current: { restoring: false, authBusy: null, checking: 0 } };
    render(<OwnerAuthPanel guard={guard} />);
    await screen.findByTestId('owner-auth-authed');
    guard.current.restoring = true;               // locked prop 은 아직 false(렌더 전)
    fireEvent.click(logoutBtn());
    await new Promise(r => setTimeout(r, 30));
    expect(posts()).toHaveLength(0);
    expect(guard.current.authBusy).toBeNull();
  });

  it('인증 작업을 시작하는 즉시(렌더 전) guard.authBusy 가 켜지고 끝나면 꺼진다. 상태 조회 중에는 checking 이 켜진다', async () => {
    const d = deferred<Response>();
    const s = deferred<Response>();
    const { routes } = setup();
    routes.status.mockReturnValueOnce(s.promise);
    const guard: { current: OwnerAuthGuard } = { current: { restoring: false, authBusy: null, checking: 0 } };
    render(<OwnerAuthPanel guard={guard} />);
    expect(guard.current.checking).toBe(1);
    s.resolve(json(authed()));
    await screen.findByTestId('owner-auth-authed');
    expect(guard.current.checking).toBe(0);
    routes.logout.mockReturnValue(d.promise);
    routes.status.mockImplementation(() => json(mkState()));
    fireEvent.click(logoutBtn());
    expect(guard.current.authBusy).toBe('logout');
    d.resolve(json(mkState({ csrf_token: null })));
    await waitFor(() => expect(guard.current.authBusy).toBeNull());
  });
});

// ── 최초 상태 조회(알려진 상태가 아직 없을 때)도 부모에 unknown/recovered 로 알린다 ─────────────────────
// 이유: 기존에는 이전에 성공한 상태가 있었던 경우만 unknown 을 알려, 첫 GET 이 진행 중이거나 실패하면 화면은 '확인 못 함'인데
// 부모의 미리보기·복원 가드는 풀려 있었다. 기존 단언은 바꾸지 않고(기존 시험은 그대로 통과해야 한다) 새 시험만 추가한다.
describe('OwnerAuthPanel 최초 상태 조회 unknown/recovered', () => {
  const reasons = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(c => (c[0] as { reason: string }).reason);

  it('첫 GET 이 진행 중인 동안 부모에 unknown 이 정확히 1번 가고, 성공하면 recovered 가 그 뒤에 1번 간다(POST 없음)', async () => {
    const d = deferred<Response>();
    const onSessionChange = vi.fn();
    const { routes, posts } = setup();
    routes.status.mockReturnValueOnce(d.promise);
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    expect(screen.getByTestId('owner-auth-panel')).toHaveTextContent('인증 상태를 확인하는 중');
    expect(reasons(onSessionChange)).toEqual(['unknown']);
    d.resolve(json(mkState()));
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    expect(reasons(onSessionChange)).toEqual(['unknown', 'recovered']);
    expect(posts()).toHaveLength(0);
  });

  const failures: Array<[string, () => Response]> = [
    ['네트워크 실패', () => { throw new TypeError('Failed to fetch'); }],
    ['HTTP 502(HTML)', () => new Response('<html>502</html>', { status: 502 })],
    ['잘못된 응답(필드 추가)', () => json({ ...authed(), extra: 1 })],
  ];
  it.each(failures)('첫 GET %s: unknown 1번만 가고, 연속 재확인 실패에도 중복되지 않으며 성공해야 recovered 1번', async (_n, make) => {
    const onSessionChange = vi.fn();
    const { routes, posts } = setup();
    routes.status.mockImplementationOnce(make);
    render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    expect(await screen.findByTestId('owner-auth-error')).toHaveTextContent('인증 상태를 확인하지 못했습니다');
    expect(reasons(onSessionChange)).toEqual(['unknown']);
    routes.status.mockImplementationOnce(make);
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await waitFor(() => expect(routes.status).toHaveBeenCalledTimes(2));
    await new Promise(r => setTimeout(r, 30));
    expect(reasons(onSessionChange)).toEqual(['unknown']);
    routes.status.mockImplementationOnce(() => json(mkState()));
    fireEvent.click(screen.getByRole('button', { name: /다시 확인/ }));
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    expect(reasons(onSessionChange)).toEqual(['unknown', 'recovered']);
    expect(posts()).toHaveLength(0);
  });

  it('StrictMode(효과 이중 실행)에서도 unknown 1번·recovered 1번이고 순서가 뒤바뀌지 않는다', async () => {
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockImplementation(() => json(mkState()));
    render(<StrictMode><OwnerAuthPanel onSessionChange={onSessionChange} /></StrictMode>);
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    await new Promise(r => setTimeout(r, 30));
    expect(reasons(onSessionChange)).toEqual(['unknown', 'recovered']);
  });

  it('오래된 첫 응답(지연)이 나중에 와도 새 응답 결과를 덮지 못하고 callback 이 늘지 않는다', async () => {
    const d1 = deferred<Response>();
    const d2 = deferred<Response>();
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} onSessionChange={onSessionChange} />);
    rerender(<OwnerAuthPanel refreshSignal={1} onSessionChange={onSessionChange} />);
    d2.resolve(json(mkState()));
    await waitFor(() => expect(requestBtn()).toBeEnabled());
    expect(reasons(onSessionChange)).toEqual(['unknown', 'recovered']);
    d1.resolve(json(authed()));                                   // 늦게 온 오래된 응답(인증됨)
    await new Promise(r => setTimeout(r, 30));
    expect(screen.queryByTestId('owner-auth-authed')).toBeNull();
    expect(requestBtn()).toBeEnabled();
    expect(reasons(onSessionChange)).toEqual(['unknown', 'recovered']);
  });

  it('첫 GET 이 진행 중일 때 unmount 되면 늦은 응답이 와도 callback 이 더 가지 않는다', async () => {
    const d = deferred<Response>();
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockReturnValueOnce(d.promise);
    const { unmount } = render(<OwnerAuthPanel onSessionChange={onSessionChange} />);
    unmount();
    d.resolve(json(mkState()));
    await new Promise(r => setTimeout(r, 30));
    expect(reasons(onSessionChange)).toEqual(['unknown']);
  });

  it('알려진 상태 뒤의 조회 실패는 기존처럼 unknown(복구 후 recovered)이며 초기 unknown 과 중복 없이 이어진다', async () => {
    const onSessionChange = vi.fn();
    const { routes } = setup();
    routes.status.mockImplementationOnce(() => json(authed()));
    const { rerender } = render(<OwnerAuthPanel refreshSignal={0} onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-authed');
    routes.status.mockImplementationOnce(() => { throw new TypeError('Failed to fetch'); });
    rerender(<OwnerAuthPanel refreshSignal={1} onSessionChange={onSessionChange} />);
    await screen.findByTestId('owner-auth-error');
    expect(reasons(onSessionChange)).toEqual(['unknown', 'recovered', 'unknown']);
  });
});
