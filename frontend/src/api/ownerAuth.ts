import { API_BASE } from './client';

/**
 * 소유자 이메일 인증 API(/api/v1/owner-auth). 서버 계약은 backend/app/api/v1/owner_auth.py.
 * - 같은 출처 쿠키(credentials same-origin)만 쓰고 캐시하지 않는다. Origin 은 브라우저가 붙이며 여기서 설정/위조하지 않는다.
 * - 성공 응답은 정확히 7개 필드를 런타임 검증한다. 어긋나면 malformed 로 던져 인증/발송 성공으로 쓰지 않는다.
 * - 자동 재시도·자동 재발송이 없다. CSRF 토큰은 호출자가 메모리에서 넘긴다(여기서 저장하지 않는다).
 */
export interface OwnerAuthState {
  enabled: boolean;
  authenticated: boolean;
  code_sent: boolean;
  /** 서버가 마스킹한 고정 수신자. 브라우저가 지정할 수 없다. */
  recipient: string | null;
  /** UTC YYYY-MM-DDTHH:mm:ssZ. 인증됨이면 세션 만료, 번호 발송 상태면 번호 만료. */
  expires_at: string | null;
  retry_after_seconds: number;
  csrf_token: string | null;
}

/** kind: http=서버가 오류 응답, network=응답을 받지 못함, malformed=성공 응답이 계약과 다르거나 보낼 수 없는 입력. */
export class OwnerAuthError extends Error {
  kind: 'http' | 'network' | 'malformed';
  status: number;
  code: string | null;
  /** 서버 Retry-After(초). 없거나 이상하면 null. */
  retryAfter: number | null;
  constructor(kind: 'http' | 'network' | 'malformed', status: number, code: string | null, message: string, retryAfter: number | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const FIELDS = ['enabled', 'authenticated', 'code_sent', 'recipient', 'expires_at', 'retry_after_seconds', 'csrf_token'] as const;
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function validIsoZ(s: string): boolean {
  if (!ISO_Z.test(s)) return false;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return false;
  // 2026-02-31 같은 값이 다음 달로 넘어가 계산되지 않았는지 되돌려 확인한다.
  return new Date(t).toISOString().slice(0, 19) === s.slice(0, 19);
}

const bad = (status: number, why: string) => new OwnerAuthError('malformed', status, null, `인증 응답 형식 오류: ${why}`);

/** 성공 응답(unknown)을 정확한 7필드 상태로 검증한다. 어긋나면 malformed. */
export function parseOwnerAuthState(raw: unknown, status = 200): OwnerAuthState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw bad(status, '객체가 아님');
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== FIELDS.length || !FIELDS.every(k => Object.prototype.hasOwnProperty.call(o, k))) throw bad(status, '필드 구성');
  const { enabled, authenticated, code_sent, recipient, expires_at, retry_after_seconds, csrf_token } = o;
  if (typeof enabled !== 'boolean' || typeof authenticated !== 'boolean' || typeof code_sent !== 'boolean') throw bad(status, '불리언 필드');
  if (recipient !== null && typeof recipient !== 'string') throw bad(status, 'recipient');
  if (expires_at !== null && (typeof expires_at !== 'string' || !validIsoZ(expires_at))) throw bad(status, 'expires_at');
  if (typeof retry_after_seconds !== 'number' || !Number.isInteger(retry_after_seconds) || retry_after_seconds < 0) throw bad(status, 'retry_after_seconds');
  if (csrf_token !== null && (typeof csrf_token !== 'string' || csrf_token.length === 0)) throw bad(status, 'csrf_token');
  // 서로 모순되는 조합은 성공으로 쓰지 않는다.
  if (authenticated && code_sent) throw bad(status, '인증됨과 번호 발송 동시');
  if (!enabled && (authenticated || code_sent || expires_at !== null)) throw bad(status, '꺼짐 상태의 모순');
  if ((authenticated || code_sent) !== (expires_at !== null)) throw bad(status, 'expires_at 와 상태 불일치');
  if (authenticated && csrf_token === null) throw bad(status, '인증됨인데 csrf_token 없음');
  return { enabled, authenticated, code_sent, recipient, expires_at, retry_after_seconds, csrf_token };
}

/** 서버 오류 본문 {detail:{code,message}} 읽기. 읽을 수 없으면 code=null. */
function parseErrorBody(text: string): { code: string | null; message: string } {
  try {
    const d = (JSON.parse(text) as { detail?: unknown }).detail;
    if (typeof d === 'string') return { code: null, message: d };
    if (d && typeof d === 'object') {
      const { code, message } = d as { code?: unknown; message?: unknown };
      return { code: typeof code === 'string' ? code : null, message: typeof message === 'string' ? message : '' };
    }
  } catch { /* JSON 이 아님(프록시 HTML 등) */ }
  return { code: null, message: '' };
}

function readRetryAfter(res: Response): number | null {
  const v = res.headers.get('Retry-After');
  return v !== null && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;
}

async function call(path: string, init: RequestInit, headers: Record<string, string> = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/owner-auth${path}`, { ...init, headers, cache: 'no-store', credentials: 'same-origin' });
  } catch {
    throw new OwnerAuthError('network', 0, null, '서버 응답을 받지 못했습니다.');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const { code, message } = parseErrorBody(text);
    throw new OwnerAuthError('http', res.status, code, message || res.statusText || `HTTP ${res.status}`, readRetryAfter(res));
  }
  try { return await res.json(); } catch { throw bad(res.status, '본문을 읽을 수 없음'); }
}

const needCsrf = (csrf: string) => {
  if (typeof csrf !== 'string' || csrf.length === 0) throw new OwnerAuthError('malformed', 0, null, '보안 확인값이 없어 요청을 보내지 않았습니다.');
};

export async function getOwnerAuthStatus(): Promise<OwnerAuthState> {
  return parseOwnerAuthState(await call('/status', { method: 'GET' }));
}

/** 고정 소유자 주소로 번호 발송 요청. 본문 없음(수신자를 보낼 수 없다). 성공은 code_sent=true 여야 한다. */
export async function requestOwnerCode(csrf: string): Promise<OwnerAuthState> {
  needCsrf(csrf);
  const s = parseOwnerAuthState(await call('/request-code', { method: 'POST' }, { 'X-CSRF-Token': csrf }));
  if (!s.code_sent || s.authenticated) throw bad(200, '번호 발송 성공 응답이 아님');
  return s;
}

/** 6자리 숫자만 보낸다. 성공은 authenticated=true + 새 csrf_token 이어야 한다. */
export async function verifyOwnerCode(code: string, csrf: string): Promise<OwnerAuthState> {
  needCsrf(csrf);
  if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) throw new OwnerAuthError('malformed', 0, null, '인증번호는 숫자 6자리여야 합니다.');
  const s = parseOwnerAuthState(await call('/verify-code', { method: 'POST', body: JSON.stringify({ code }) }, { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }));
  if (!s.authenticated || !s.csrf_token) throw bad(200, '인증 성공 응답이 아님');
  return s;
}

/** 성공은 인증 해제 상태여야 한다. 이후 새 context 의 토큰은 status 를 다시 읽어 받는다. */
export async function logoutOwner(csrf: string): Promise<OwnerAuthState> {
  needCsrf(csrf);
  const s = parseOwnerAuthState(await call('/logout', { method: 'POST' }, { 'X-CSRF-Token': csrf }));
  if (s.authenticated) throw bad(200, '로그아웃 성공 응답이 아님');
  return s;
}
