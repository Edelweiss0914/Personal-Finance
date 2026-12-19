const BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1';
/** 인증 API 모듈이 같은 기준 경로를 쓰도록 노출한다(요청 로직은 공유하지 않는다). */
export const API_BASE = BASE;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 쓰기 요청 재시도용 키(서버는 1~100자 문자열). 같은 쓰기 재시도에는 같은 키를, 새 쓰기에는 새 키를 쓴다. */
export function newRequestKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `rk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** 서버 오류 본문의 detail 문자열(없으면 null). */
export function apiErrorDetail(e: unknown): string | null {
  if (!(e instanceof ApiError)) return null;
  try {
    const d = (JSON.parse(e.message) as { detail?: unknown }).detail;
    return typeof d === 'string' ? d : null;
  } catch { return null; }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new ApiError(res.status, text);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/** 바이너리(ZIP) 요청 오류. kind: http=서버가 오류 응답, network=응답을 받지 못함, malformed=성공 응답이 계약과 다름. */
export class BinaryApiError extends ApiError {
  kind: 'http' | 'network' | 'malformed';
  code: string | null;
  constructor(kind: 'http' | 'network' | 'malformed', status: number, code: string | null, message: string) {
    super(status, message);
    this.kind = kind;
    this.code = code;
  }
}

/** 서버 오류 본문에서 {detail:{code,message}} 또는 {detail:"문자열"}을 읽는다. 읽을 수 없으면 code=null. */
function parseErrorBody(text: string): { code: string | null; message: string } {
  try {
    const d = (JSON.parse(text) as { detail?: unknown }).detail;
    if (typeof d === 'string') return { code: null, message: d };
    if (d && typeof d === 'object') {
      const { code, message } = d as { code?: unknown; message?: unknown };
      return { code: typeof code === 'string' ? code : null, message: typeof message === 'string' ? message : '' };
    }
  } catch { /* JSON이 아님(프록시 HTML 등) */ }
  return { code: null, message: '' };
}

/** 같은 origin으로 보내고(키·헤더 주입 없음) 캐시하지 않는다. 오류는 BinaryApiError로 통일한다. */
async function binaryRequest(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...init, cache: 'no-store', credentials: 'same-origin' });
  } catch {
    throw new BinaryApiError('network', 0, null, '서버 응답을 받지 못했습니다.');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const { code, message } = parseErrorBody(text);
    throw new BinaryApiError('http', res.status, code, message || res.statusText || `HTTP ${res.status}`);
  }
  return res;
}

/** 이메일 인증 세션의 CSRF 토큰(메모리에만 둔다. 저장소·쿠키에 쓰지 않는다). 백업 바이너리 POST 에만 붙는다. */
let backupCsrfToken: string | null = null;
export function setBackupCsrfToken(token: string | null): void {
  backupCsrfToken = token ? token : null;
}

const DEFAULT_ZIP_NAME = 'finance-backup.zip';

/** Content-Disposition의 filename을 읽어 경로 조각·제어문자를 제거한다. 안전한 .zip 이름이 아니면 기본 이름. */
function zipFilename(header: string | null): string {
  const m = header?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (!m) return DEFAULT_ZIP_NAME;
  let raw = m[1];
  try { raw = decodeURIComponent(raw); } catch { /* 그대로 사용 */ }
  // eslint-disable-next-line no-control-regex
  const name = (raw.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/^\.+/, '').trim();
  return /\.zip$/i.test(name) && name.length > 4 ? name : DEFAULT_ZIP_NAME;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body) }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  delete: (path: string) => request<void>(path, { method: 'DELETE' }),
  /** ZIP 등 바이너리 내려받기. 빈 본문은 계약 위반(malformed), 본문 수신 중 끊김은 network. */
  getBlob: async (path: string): Promise<{ blob: Blob; filename: string }> => {
    const res = await binaryRequest(path);
    // 최소 신뢰검증(MIME application/zip + 'PK\x03\x04' 시그니처)만 한다. 백업 내용의 완전한 무결성 검증은 서버 preview의 몫이다.
    const mime = (res.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    let bytes: ArrayBuffer;
    try { bytes = await res.arrayBuffer(); } catch { throw new BinaryApiError('network', 0, null, '파일을 끝까지 받지 못했습니다.'); }
    if (bytes.byteLength === 0) throw new BinaryApiError('malformed', res.status, null, '빈 파일이 응답되었습니다.');
    const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
    if (mime !== 'application/zip' || head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) {
      throw new BinaryApiError('malformed', res.status, null, 'ZIP 파일이 아닌 응답입니다.');
    }
    return { blob: new Blob([bytes], { type: 'application/zip' }), filename: zipFilename(res.headers.get('Content-Disposition')) };
  },
  /** ZIP 원본을 본문으로 보내고 JSON 성공 응답(검증 전 unknown)을 돌려준다. 자동 재시도 없음. */
  postBinary: async (path: string, body: Blob, headers?: Record<string, string>): Promise<unknown> => {
    const res = await binaryRequest(path, { method: 'POST', body, headers: { 'Content-Type': 'application/zip', ...headers, ...(backupCsrfToken ? { 'X-CSRF-Token': backupCsrfToken } : {}) } });
    try { return await res.json(); } catch { throw new BinaryApiError('malformed', res.status, null, '응답을 읽을 수 없습니다.'); }
  },
};
