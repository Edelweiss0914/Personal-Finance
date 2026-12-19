import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Typography } from 'antd';
import {
  OwnerAuthError, getOwnerAuthStatus, logoutOwner, requestOwnerCode, verifyOwnerCode,
  type OwnerAuthState,
} from '../../api/ownerAuth';
import { setBackupCsrfToken } from '../../api/client';

const { Text } = Typography;

/** unknown: 상태 조회(GET)가 실패해 인증됨/아님을 알 수 없음. recovered: 조회에 다시 성공함(이전 미리보기는 이미 폐기됐다). */
export type OwnerSessionReason = 'started' | 'replaced' | 'ended' | 'unknown' | 'recovered';

type Action = 'request' | 'verify' | 'logout';

/**
 * 부모-자식 동기 guard(렌더·state 전파를 기다리지 않는 ref). 첫 요청이 먼저 잠근다.
 * restoring: 부모가 복원 요청을 시작했다 → 자식은 인증 작업을 시작하지 않는다.
 * authBusy/checking: 자식이 인증 POST 를 진행 중 / 상태 GET 을 진행 중 → 부모는 복원을 시작하지 않는다.
 */
export interface OwnerAuthGuard { restoring: boolean; authBusy: Action | null; checking: number }

interface Props {
  /** 복원 처리 중: 번호 요청·확인·로그아웃을 막는다(이미 보낸 복원 요청과 충돌하지 않도록). */
  locked?: boolean;
  /** 부모와 공유하는 동기 guard(위 설명). 없으면 locked prop 만 쓴다. */
  guard?: { current: OwnerAuthGuard };
  /** 값이 바뀔 때마다 서버 상태를 다시 읽는다(GET 만. 발송·확인·복원은 절대 자동 재전송하지 않는다). */
  refreshSignal?: number;
  /** 인증 세션이 시작/교체/종료될 때 알린다. 부모는 이전 미리보기·확인 상태를 폐기한다. */
  onSessionChange?: (e: { reason: OwnerSessionReason }) => void;
}

interface Snap { s: OwnerAuthState; at: number }
interface NoticeState { text: string; kind: 'error' | 'warning' | 'info' }

function fmtUtc(s: string): string {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** 오류를 화면 안내로 바꾼다. refresh=서버 상태를 GET 으로 다시 읽을지, clearCode=입력한 번호를 비울지. 자동 재전송은 어느 경우에도 없다. */
function explain(e: unknown, op: Action): { notice: NoticeState; refresh: boolean; clearCode: boolean; cooldown: number | null } {
  const err = e instanceof OwnerAuthError ? e : null;
  const code = err?.code ?? null;
  const server = err?.kind === 'http' && err.message ? ` (${err.message})` : '';
  const opName = op === 'request' ? '인증번호 요청' : op === 'verify' ? '인증번호 확인' : '로그아웃';
  const fail = (text: string, refresh: boolean, kind: NoticeState['kind'] = 'error', clearCode = false, cooldown: number | null = null) =>
    ({ notice: { text, kind }, refresh, clearCode, cooldown });

  // 결과 불명: 요청이 서버에서 이미 처리됐을 수 있다. 어느 쪽도 단정하지 않고 상태 GET 만 다시 읽는다(쓰기 자동 재전송 없음).
  const maybeDone = op === 'request'
    ? '인증번호 요청이 이미 처리됐을 수 있습니다(메일이 이미 발송됐을 수 있으니 받은 편지함을 확인해 주세요). 번호를 자동으로 다시 보내지 않고 화면 상태만 다시 읽습니다.'
    : op === 'verify'
      ? '인증번호 확인이 이미 처리됐을 수 있습니다(인증이 됐을 수도 있고 번호가 이미 사용됐을 수도 있습니다). 번호를 다시 보내지 않고 화면 상태만 다시 읽습니다.'
      : '로그아웃이 이미 처리됐을 수 있습니다. 요청을 다시 보내지 않고 화면 상태만 다시 읽습니다.';
  if (!err || err.kind === 'network') {
    if (op === 'request') return fail(`서버 응답을 받지 못했습니다. 인증번호 메일이 이미 발송됐을 수도 있으니 받은 편지함을 확인해 주세요. 화면 상태는 다시 읽습니다. ${maybeDone}`, true, 'warning');
    if (op === 'verify') return fail(`서버 응답을 받지 못했습니다. 인증이 됐는지 알 수 없어 화면 상태를 다시 읽습니다. 번호를 다시 보내지는 않습니다. ${maybeDone}`, true, 'warning');
    return fail(`로그아웃하지 못했습니다. 서버 응답을 받지 못해 결과를 알 수 없어 화면 상태를 다시 읽습니다. ${maybeDone}`, true, 'warning');
  }
  if (err.kind === 'malformed') {
    if (err.status === 0) return fail(`${err.message}`, false); // 보내기 전에 막은 입력 오류(번호 형식·토큰 없음)
    return fail(`서버 응답 형식이 올바르지 않아 결과를 사용하지 않았습니다. ${opName} 결과를 알 수 없어 화면 상태를 다시 읽습니다. ${maybeDone}`, true, 'warning');
  }
  // 코드 없는 5xx(프록시 HTML·서버 오류): 서버가 처리했는지 알 수 없다. 발송 불가/결과 불명 코드(owner_mail_unavailable)는 아래에서 따로 안내한다.
  if (err.status >= 500 && code !== 'owner_mail_unavailable') {
    return fail(`서버가 오류(${err.status})를 돌려줬지만 처리 결과를 알 수 없습니다. ${maybeDone}`, true, 'warning');
  }
  switch (code) {
    case 'owner_code_invalid': return fail('인증번호가 맞지 않습니다. 메일의 6자리 번호를 다시 확인해 주세요.', false, 'error', true);
    case 'owner_code_expired': return fail('인증번호 시간이 지났습니다. 새 인증번호를 받아 주세요.', true, 'error', true);
    case 'owner_code_consumed': return fail('이미 사용된 인증번호입니다. 새 인증번호를 받아 주세요.', true, 'error', true);
    case 'owner_attempts_exceeded': return fail('입력 횟수를 초과했습니다. 이 번호는 더 쓸 수 없으니 새 인증번호를 받아 주세요.', true, 'error', true);
    case 'owner_rate_limited': {
      const wait = err.retryAfter;
      return fail(`요청이 너무 많습니다. ${wait !== null ? `${wait}초 뒤에` : '잠시 후'} 다시 시도해 주세요.`, false, 'warning', false, wait);
    }
    case 'owner_mail_unavailable': {
      const wait = err.retryAfter;
      return fail(`메일 발송에 실패했거나 결과를 확인하지 못했습니다. 받은 편지함도 확인해 보시고, ${wait !== null ? `${wait}초 뒤` : '잠시 뒤'} 다시 요청해 주세요.`, true, 'warning', false, wait);
    }
    case 'owner_csrf_failed': return fail(`보안 확인에 실패해 ${opName}을(를) 처리하지 않았습니다${op === 'logout' ? '(로그아웃하지 못했습니다)' : ''}. 화면 상태를 다시 읽었으니, 필요하면 다시 눌러 주세요(자동으로 다시 보내지 않습니다).`, true);
    case 'owner_origin_forbidden': return fail('허용되지 않은 접속 주소에서 보낸 요청이라 거절되었습니다. 평소 사용하는 주소(HTTPS)로 접속했는지 확인해 주세요.', false);
    case 'owner_auth_disabled': return fail('이메일 인증이 꺼져 있습니다.', true);
    case 'owner_auth_required':
    case 'owner_auth_expired': return fail('인증 시간이 지났거나 인증이 필요합니다. 화면 상태를 다시 읽습니다.', true);
    default: return fail(`${op === 'logout' ? '로그아웃하지 못했습니다. ' : ''}${opName}을(를) 처리하지 못했습니다${server}.`, op === 'logout');
  }
}

export function OwnerAuthPanel({ locked = false, guard, refreshSignal = 0, onSessionChange }: Props) {
  const [snap, setSnap] = useState<Snap | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<Action | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);

  const snapRef = useRef<Snap | null>(null);
  const mountedRef = useRef(true);
  // 세대 번호: 요청을 시작할 때마다 올려서 늦게 온 오래된 응답이 새 상태를 덮어쓰지 못하게 한다.
  const seqRef = useRef(0);
  // 동기 guard: state 갱신 전의 연속 클릭도 막는다.
  const actionRef = useRef<Action | null>(null);
  const pendingRefreshRef = useRef(false);
  const lastExpiredRef = useRef<string | null>(null);
  const lockedRef = useRef(locked);
  const onChangeRef = useRef(onSessionChange);
  const guardRef = useRef(guard);
  // 상태 조회 실패 중(인증됨/아님을 모름). 성공한 조회만 이 상태를 푼다.
  const unknownRef = useRef(false);
  useEffect(() => { lockedRef.current = locked; onChangeRef.current = onSessionChange; guardRef.current = guard; });

  function emit(reason: OwnerSessionReason) { onChangeRef.current?.({ reason }); }

  /** 서버가 준 상태를 반영한다. CSRF 토큰은 인증된 동안만 백업 POST 용으로 메모리에 연결한다. */
  function applyState(s: OwnerAuthState) {
    const prev = snapRef.current?.s ?? null;
    if (unknownRef.current) { unknownRef.current = false; emit('recovered'); }
    const next: Snap = { s, at: Date.now() };
    snapRef.current = next;
    setSnap(next);
    setNow(next.at);
    setLoadError(null);
    setBackupCsrfToken(s.authenticated ? s.csrf_token : null);
    if (!prev) return;
    if (prev.authenticated && !s.authenticated) emit('ended');
    else if (prev.authenticated && s.authenticated && prev.csrf_token !== s.csrf_token) emit('replaced');
    else if (!prev.authenticated && s.authenticated) emit('started');
  }

  async function refresh() {
    if (actionRef.current) { pendingRefreshRef.current = true; return; } // 진행 중인 쓰기 요청의 결과를 덮어쓰지 않도록 끝난 뒤에 읽는다.
    const seq = ++seqRef.current;
    const g = guardRef.current;
    if (g) g.current.checking += 1;
    // 알려진 상태가 아직 없으면(최초 조회 진행 중·실패 뒤 재확인) 인증됨/아님을 모르는 상태다. 첫 응답 전에 부모에 unknown 을 알려
    // 성공한 조회(recovered) 전에는 새 미리보기·복원이 시작되지 않게 한다. refresh 는 effect/클릭 핸들러에서만 불리므로 렌더 중 부모 setState 가 아니다.
    // unknownRef 로 한 번만 알리므로 StrictMode 이중 effect·연속 재확인에도 callback 이 중복되지 않는다.
    if (snapRef.current === null && !unknownRef.current) { unknownRef.current = true; emit('unknown'); }
    try {
      const s = await getOwnerAuthStatus();
      if (!mountedRef.current || seq !== seqRef.current) return;
      applyState(s);
    } catch (e) {
      if (!mountedRef.current || seq !== seqRef.current) return;
      const err = e instanceof OwnerAuthError ? e : null;
      // 조회 실패 = 인증됨도 아님도 아닌 '알 수 없음'. 이전 상태·백업 CSRF 를 버리고 부모가 미리보기·최종 확인을 폐기하게 알린다.
      // 최초 조회 실패는 refresh 시작 때 이미 unknown 을 알렸으므로(unknownRef) 중복 알림 없이 같은 상태를 유지한다.
      snapRef.current = null;
      setSnap(null);
      setBackupCsrfToken(null);
      if (!unknownRef.current) { unknownRef.current = true; emit('unknown'); }
      setLoadError(err?.kind === 'malformed' ? '서버 응답 형식이 올바르지 않아 결과를 사용하지 않았습니다.' : err?.kind === 'http' ? `서버가 오류를 돌려줬습니다(${err.status}).` : '서버에 연결하지 못했습니다.');
    } finally {
      if (g) g.current.checking = Math.max(0, g.current.checking - 1);
    }
  }

  function begin(a: Action): number | null {
    if (actionRef.current || lockedRef.current || guardRef.current?.current.restoring) return null;
    actionRef.current = a;
    if (guardRef.current) guardRef.current.current.authBusy = a;
    setBusy(a);
    setNotice(null);
    return ++seqRef.current;
  }
  function finish() {
    actionRef.current = null;
    if (guardRef.current) guardRef.current.current.authBusy = null;
    if (mountedRef.current) setBusy(null);
    if (pendingRefreshRef.current && mountedRef.current) { pendingRefreshRef.current = false; void refresh(); }
  }
  function onFailure(e: unknown, op: Action) {
    const r = explain(e, op);
    setNotice(r.notice);
    if (r.clearCode) setCode('');
    if (r.cooldown !== null) setCooldownUntil(Date.now() + r.cooldown * 1000);
    if (r.refresh) pendingRefreshRef.current = true; // finish() 가 상태 GET 을 한 번 실행한다.
  }

  async function doRequest() {
    const cur = snapRef.current?.s;
    if (!cur || !cur.enabled || cur.authenticated || !cur.csrf_token) return;
    const left = Math.max(Math.ceil((snapRef.current!.at + cur.retry_after_seconds * 1000 - Date.now()) / 1000), Math.ceil((cooldownUntil - Date.now()) / 1000), 0);
    if (left > 0) return;
    if (begin('request') === null) return;
    try {
      const s = await requestOwnerCode(cur.csrf_token);
      if (!mountedRef.current) return;
      setCode('');
      applyState(s);
    } catch (e) {
      if (mountedRef.current) onFailure(e, 'request');
    } finally { finish(); }
  }

  async function doVerify() {
    const cur = snapRef.current?.s;
    if (!cur || !cur.enabled || cur.authenticated || !cur.code_sent || !cur.csrf_token || !/^[0-9]{6}$/.test(code)) return;
    if (begin('verify') === null) return;
    try {
      const s = await verifyOwnerCode(code, cur.csrf_token);
      if (!mountedRef.current) return;
      setCode('');
      setCooldownUntil(0);
      applyState(s);
    } catch (e) {
      if (mountedRef.current) onFailure(e, 'verify');
    } finally { finish(); }
  }

  async function doLogout() {
    const cur = snapRef.current?.s;
    if (!cur || !cur.authenticated || !cur.csrf_token) return;
    if (begin('logout') === null) return;
    try {
      const s = await logoutOwner(cur.csrf_token);
      if (!mountedRef.current) return;
      setCode('');
      applyState(s);
      pendingRefreshRef.current = true; // 로그아웃 뒤에는 상태를 다시 읽어 새 인증 전 context 의 토큰을 받는다.
    } catch (e) {
      if (mountedRef.current) onFailure(e, 'logout');
    } finally { finish(); }
  }

  /** 서버 판정과 별개로, 만료 시각이 지나면 화면을 먼저 인증 해제로 바꾸고 서버 상태를 다시 읽어 확정한다. */
  function expireLocally() {
    const cur = snapRef.current?.s;
    if (!cur || !cur.authenticated) return;
    lastExpiredRef.current = cur.expires_at; // 서버가 같은 만료 시각으로 여전히 인증됨이라 하면(시계 차이) 반복하지 않고 서버 판정을 따른다.
    setNotice({ text: '인증 시간이 지났습니다. 백업 내려받기·복원을 계속하려면 다시 인증해 주세요.', kind: 'warning' });
    applyState({ ...cur, authenticated: false, expires_at: null, csrf_token: null });
    void refresh();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; seqRef.current += 1; setBackupCsrfToken(null); };
  }, []);

  useEffect(() => { void refresh(); }, [refreshSignal]);

  // 재발송 대기·만료 시각을 서버가 준 값 기준으로 줄여 가며 보여 준다. 다음 경계(최대 1초)에만 깨어난다.
  useEffect(() => {
    if (!snap) return;
    const t = Date.now();
    const expMs = snap.s.expires_at ? Date.parse(snap.s.expires_at) : null;
    if (snap.s.authenticated && expMs !== null && expMs <= t && snap.s.expires_at !== lastExpiredRef.current) { expireLocally(); return; }
    const targets: number[] = [];
    if (snap.s.retry_after_seconds > 0) targets.push(snap.at + snap.s.retry_after_seconds * 1000);
    if (cooldownUntil > 0) targets.push(cooldownUntil);
    if (expMs !== null) targets.push(expMs);
    const future = targets.filter(x => x > t);
    if (future.length === 0) return;
    const delay = Math.max(20, Math.min(1000, ...future.map(x => x - t + 5)));
    const id = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(id);
  }, [snap, now, cooldownUntil]);

  const s = snap?.s ?? null;
  const expMs = s?.expires_at ? Date.parse(s.expires_at) : null;
  const retryLeft = s && snap
    ? Math.max(0, Math.ceil((snap.at + s.retry_after_seconds * 1000 - now) / 1000), Math.ceil((cooldownUntil - now) / 1000))
    : 0;
  const codeExpired = !!s?.code_sent && expMs !== null && expMs <= now;
  const canAct = busy === null && !locked;
  const canRequest = !!s && s.enabled && !s.authenticated && !!s.csrf_token && retryLeft === 0 && canAct;
  const canVerify = !!s && s.code_sent && !codeExpired && !!s.csrf_token && /^[0-9]{6}$/.test(code) && canAct;

  return (
    <section data-testid="owner-auth-panel">
      <Text strong>이메일 인증</Text>
      <div style={{ margin: '6px 0 8px' }}>
        <Text type="secondary">
          백업 내려받기·복원은 소유자 이메일로 받은 6자리 인증번호로 인증한 뒤 사용할 수 있습니다. 번호는 서버에 설정된 소유자 주소로만 보내며 이 화면에서 주소를 바꿀 수 없습니다.
        </Text>
      </div>

      {loadError && (
        <div data-testid="owner-auth-error" style={{ marginBottom: 8 }}>
          <Alert
            type="error"
            showIcon
            title="인증 상태를 확인하지 못했습니다."
            description={<div>{loadError} 지금은 인증된 상태인지 아닌지 알 수 없어, 인증된 것으로도 아닌 것으로도 보지 않습니다. 확인에 성공하기 전에는 이전 미리보기·최종 확인을 쓰지 않고 새 미리보기도 시작하지 않습니다.</div>}
          />
          <Button style={{ marginTop: 6 }} onClick={() => { void refresh(); }}>다시 확인</Button>
        </div>
      )}

      {!s && !loadError && <Text type="secondary">인증 상태를 확인하는 중…</Text>}

      {s && !s.enabled && (
        <div data-testid="owner-auth-disabled">
          <Alert
            type="info"
            showIcon
            title="이메일 인증이 꺼져 있습니다."
            description="서버에서 이메일 인증을 켜지 않았습니다. 서버 쪽에서 별도 인증을 쓰는 경우에는 아래 백업 기능이 그대로 동작할 수 있습니다."
          />
        </div>
      )}

      {s && s.enabled && s.authenticated && (
        <div data-testid="owner-auth-authed">
          <div>
            <Text strong>인증되었습니다.</Text>{' '}
            <Text type="secondary">
              인증 만료: {s.expires_at ? fmtUtc(s.expires_at) : ''}
              {expMs !== null && expMs > now ? ` (남은 시간 약 ${Math.max(1, Math.ceil((expMs - now) / 60000))}분)` : ''}
            </Text>
          </div>
          <div style={{ marginTop: 6 }}>
            <Button onClick={() => { void doLogout(); }} disabled={!canAct} loading={busy === 'logout'}>로그아웃</Button>
          </div>
        </div>
      )}

      {s && s.enabled && !s.authenticated && (
        <div data-testid="owner-auth-status">
          <div>
            {codeExpired ? (
              <Text strong>인증번호 시간이 지났습니다. 새 인증번호를 받아 주세요.</Text>
            ) : s.code_sent ? (
              <>
                <Text strong>인증번호를 보냈습니다.</Text>{' '}
                <Text type="secondary">{s.recipient ?? '소유자 주소'}(으)로 보낸 6자리 번호를 입력하세요. 번호 유효 시각: {s.expires_at ? fmtUtc(s.expires_at) : ''}</Text>
              </>
            ) : (
              <>
                <Text strong>인증이 필요합니다.</Text>{' '}
                <Text type="secondary">인증번호는 {s.recipient ?? '소유자 주소'}(으)로만 발송됩니다.</Text>
              </>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 }}>
            <Button onClick={() => { void doRequest(); }} disabled={!canRequest} loading={busy === 'request'}>
              {s.code_sent ? '인증번호 다시 받기' : '인증번호 받기'}
            </Button>
            {retryLeft > 0 && <span data-testid="owner-auth-retry"><Text type="secondary">다시 받기까지 {retryLeft}초</Text></span>}
          </div>
          {s.code_sent && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
              <Input
                aria-label="인증번호 6자리"
                placeholder="6자리 숫자"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                style={{ width: 140 }}
                value={code}
                disabled={!canAct || codeExpired}
                onChange={e => setCode(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                onPressEnter={() => { void doVerify(); }}
              />
              <Button type="primary" onClick={() => { void doVerify(); }} disabled={!canVerify} loading={busy === 'verify'}>인증 확인</Button>
            </div>
          )}
        </div>
      )}

      {locked && s?.enabled && (
        <div style={{ marginTop: 6 }}>
          <Text type="secondary">복원 처리 중에는 인증 요청·확인·로그아웃을 할 수 없습니다.</Text>
        </div>
      )}

      {notice && (
        <div data-testid="owner-auth-notice" style={{ marginTop: 8 }}>
          <Alert type={notice.kind} showIcon title={notice.text} />
        </div>
      )}
    </section>
  );
}
