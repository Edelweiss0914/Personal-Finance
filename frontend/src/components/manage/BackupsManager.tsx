import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Input, Typography } from 'antd';
import { downloadBackup, previewBackup, previewLedgerReset, resetLedger, restoreBackup } from '../../api';
import { BinaryApiError } from '../../api/client';
import type { BackupPreview, BackupRestoreResult, LedgerResetPreview, LedgerResetResult } from '../../api/types';
import { OwnerAuthPanel, type OwnerAuthGuard, type OwnerSessionReason } from './OwnerAuthPanel';

const { Text } = Typography;

const TABLE_LABELS: Record<string, string> = {
  accounts: '계좌', categories: '카테고리', transactions: '거래', ledger_entries: '원장',
  cards: '카드', card_statements: '카드 명세서', card_statement_items: '카드 명세서 항목',
  budget_periods: '예산 기간', budget_allocations: '예산 배분', budget_movements: '예산 이동',
  budget_close_snapshots: '예산 마감 스냅샷', budget_correction_operations: '예산 정정 작업',
  budget_correction_events: '예산 정정 이벤트', budget_correction_entries: '예산 정정 항목',
  subscriptions: '구독', payment_plans: '납부 예정', purchase_goals: '구매 목표',
  purpose_funds: '목적자금', obligations: '납부 의무', ingestion_events: '알림 수신 이벤트',
  account_reconciliations: '계좌 대조·조정 이력',
};

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

type Phase = 'download' | 'preview' | 'restore';
interface Notice { title: string; detail?: string; hint?: string; unknown?: boolean }
/** 진행 중인 요청 종류(하나만 가능). reset_preview/reset 은 전체 장부 삭제의 미리보기/실행. */
type BusyKind = 'preview' | 'restore' | 'reset_preview' | 'reset';
/** 서버(backend/app/api/v1/backups.py)가 요구하는 입력 문구. */
const RESET_PHRASE = '전체 장부 삭제';

/** 서버가 쓰기 전에 거절한 것이 확실한 코드. */
const NOTHING_WRITTEN = new Set([
  'confirm_required', 'bad_token', 'token_file_mismatch', 'token_expired', 'not_empty', 'state_changed', 'busy',
  'schema_mismatch', 'unsupported_db', 'too_large', 'invalid_api_key', 'backup_disabled',
  'owner_auth_required', 'owner_auth_expired', 'owner_csrf_failed', 'owner_origin_forbidden',
  'bad_zip', 'bad_manifest', 'bad_tables', 'bad_csv', 'bad_value', 'bad_reference', 'checksum', 'duplicate', 'unsupported_version',
  'phrase_required', 'already_empty', 'unsupported_structure',
]);
const FILE_ERRORS = new Set(['bad_zip', 'bad_manifest', 'bad_tables', 'bad_csv', 'bad_value', 'bad_reference', 'checksum', 'duplicate', 'unsupported_version']);

const AUTH_HINT = '이 화면에는 키를 입력하는 곳이 없습니다. 접속 경로(프록시/로그인) 쪽 인증 설정을 확인해 주세요.';
const REPREVIEW = '이 미리보기 확인은 사용이 끝났습니다. 다시 하려면 새로 미리보기를 해 주세요.';
const OWNER_HINT = '위 "이메일 인증"에서 인증번호를 받아 인증한 뒤 다시 시도해 주세요.';
const SECURITY_HINT = '인증 상태를 다시 읽었습니다. 필요하면 다시 인증한 뒤 시도해 주세요(자동으로 다시 보내지 않습니다).';
/** 이 코드를 받으면 인증 패널이 서버 상태를 다시 읽는다(GET 만. 백업 요청은 재전송하지 않는다). */
const OWNER_REFRESH = new Set(['owner_auth_required', 'owner_auth_expired', 'owner_csrf_failed']);

/** 오류를 화면용 안내로 바꾼다. 복원에서 결과를 알 수 없는 경우(unknown)는 실패/변경 없음으로 단정하지 않는다. */
function explainError(e: unknown, phase: Phase): Notice {
  const err = e instanceof BinaryApiError ? e : null;
  const code = err?.code ?? null;
  const status = err?.status ?? 0;
  const server = err?.kind === 'http' && err.message ? err.message : undefined;
  const hint = phase === 'restore' ? REPREVIEW : undefined;

  if (phase === 'download') {
    if (code === 'owner_auth_required') return { title: '이메일 인증이 필요합니다. 백업 파일을 받지 못했습니다.', detail: server, hint: OWNER_HINT };
    if (code === 'owner_auth_expired') return { title: '인증 시간이 지났습니다. 백업 파일을 받지 못했습니다.', detail: server, hint: OWNER_HINT };
    if (code === 'owner_csrf_failed' || code === 'owner_origin_forbidden') return { title: '보안 확인에 실패해 백업 파일을 받지 못했습니다.', detail: server, hint: SECURITY_HINT };
    if (status === 401 || code === 'invalid_api_key') return { title: '인증이 필요합니다. 백업 파일을 받지 못했습니다.', detail: server, hint: AUTH_HINT };
    if (code === 'backup_disabled') return { title: '백업 기능이 꺼져 있습니다. 백업 파일을 받지 못했습니다.', detail: server };
    return { title: '백업 파일을 받지 못했습니다.', detail: server ?? err?.message ?? '알 수 없는 오류입니다.', hint: '잠시 후 다시 시도해 주세요.' };
  }

  // 복원에서 응답 유실·형식 오류·결과 불명 코드·코드 없는 서버 오류는 저장 여부를 알 수 없다.
  if (phase === 'restore') {
    const knownNoWrite = (code !== null && NOTHING_WRITTEN.has(code)) || status === 401 || status === 403 || status === 413;
    const rolledBack = code === 'restore_failed' || code === 'verify_failed';
    if (!err || !(knownNoWrite || rolledBack)) {
      return {
        unknown: true,
        title: '저장 여부를 알 수 없습니다.',
        detail: '복원 요청의 결과를 확인하지 못했습니다. 저장이 끝났을 수도, 되지 않았을 수도 있습니다.',
        hint: '같은 파일로 바로 다시 시도하지 말고, 먼저 페이지를 새로고침해 데이터가 들어와 있는지 확인하세요.',
      };
    }
  }

  if (!err) return { title: '알 수 없는 오류가 났습니다.', hint };
  if (err.kind === 'malformed') return { title: '서버 응답 형식이 올바르지 않아 결과를 사용하지 않았습니다.', detail: '미리보기는 아무것도 저장하지 않습니다. 잠시 후 다시 시도해 주세요.' };
  if (err.kind === 'network') return { title: '서버에 연결하지 못했습니다.', detail: '미리보기는 아무것도 저장하지 않습니다.' };
  if (code === 'owner_auth_required') return { title: '이메일 인증이 필요합니다.', detail: server, hint: [OWNER_HINT, hint].filter(Boolean).join(' ') };
  if (code === 'owner_auth_expired') return { title: '인증 시간이 지났습니다.', detail: server, hint: [OWNER_HINT, hint].filter(Boolean).join(' ') };
  if (code === 'owner_csrf_failed' || code === 'owner_origin_forbidden') return { title: '보안 확인에 실패해 요청하지 않았습니다.', detail: server, hint: [SECURITY_HINT, hint].filter(Boolean).join(' ') };
  if (status === 401 || code === 'invalid_api_key') return { title: '인증이 필요합니다.', detail: server, hint: [AUTH_HINT, hint].filter(Boolean).join(' ') };
  if (code === 'backup_disabled') return { title: '백업 기능이 꺼져 있습니다.', detail: server ?? '서버에 API 키가 설정되지 않았습니다.', hint };
  if (status === 403) return { title: '이 작업을 할 권한이 없습니다.', detail: server, hint };
  if (status === 413 || code === 'too_large') return { title: '파일이 너무 큽니다. 16 MiB 이하의 백업 파일만 올릴 수 있습니다.', hint };
  if (status === 501 || code === 'unsupported_db') return { title: '이 서버의 DB에서는 복원을 지원하지 않습니다. PostgreSQL에서만 지원합니다.', detail: server, hint };
  if (code === 'not_empty') return { title: '기존 데이터가 있어 복원할 수 없습니다.', detail: server, hint: hint ? `${hint} 이미 복원이 끝났다면 페이지를 새로고침해 확인하세요.` : undefined };
  if (code === 'state_changed') return { title: '미리보기 이후 장부 상태가 바뀌었습니다.', detail: server, hint };
  if (code === 'token_expired') return { title: '미리보기 확인 시간이 지났습니다(만료).', detail: server, hint };
  if (code === 'busy') return { title: '다른 쓰기 또는 복원이 진행 중이라 시작하지 못했습니다.', detail: server, hint };
  if (code === 'schema_mismatch') return { title: '이 서버의 DB 구성이 백업 형식과 맞지 않습니다.', detail: server, hint };
  if (code === 'bad_token' || code === 'token_file_mismatch' || code === 'confirm_required') return { title: '미리보기 확인 정보가 맞지 않아 복원하지 않았습니다.', detail: server, hint };
  if (code && FILE_ERRORS.has(code)) return { title: '백업 파일 오류: 이 파일은 복원에 쓸 수 없습니다.', detail: server, hint };
  return { title: phase === 'restore' ? '복원 중 오류가 나서 취소되었습니다.' : '미리보기를 하지 못했습니다.', detail: server ?? err.message, hint };
}

const RESET_REPREVIEW = '이 확인은 사용이 끝났습니다. 다시 하려면 "삭제 대상 건수 확인"부터 새로 해 주세요.';
const RESET_UNKNOWN: Notice = {
  unknown: true,
  title: '삭제 여부를 알 수 없습니다.',
  detail: '삭제 요청의 결과를 확인하지 못했습니다. 삭제가 끝났을 수도, 되지 않았을 수도 있습니다.',
  hint: '같은 요청을 자동으로 다시 보내지 않았고 보내지도 않습니다. 먼저 페이지를 새로 고침하거나 "삭제 대상 건수 확인"으로 장부 상태를 확인하세요.',
};

/** 전체 장부 삭제의 오류 안내. 실행에서 결과를 알 수 없는 경우(응답 유실·형식 오류·불명 코드)는 삭제/미삭제로 단정하지 않는다. */
function explainResetError(e: unknown, phase: 'preview' | 'reset'): Notice {
  const err = e instanceof BinaryApiError ? e : null;
  const code = err?.code ?? null;
  const status = err?.status ?? 0;
  const server = err?.kind === 'http' && err.message ? err.message : undefined;
  const hint = phase === 'reset' ? RESET_REPREVIEW : undefined;

  if (phase === 'reset') {
    const knownNoWrite = (code !== null && NOTHING_WRITTEN.has(code)) || status === 401 || status === 403 || status === 413;
    const rolledBack = code === 'reset_failed' || code === 'verify_failed';
    if (!err || !(knownNoWrite || rolledBack)) return RESET_UNKNOWN;
  }
  if (!err) return { title: '알 수 없는 오류가 났습니다.', hint };
  if (err.kind === 'malformed') return { title: '서버 응답 형식이 올바르지 않아 결과를 사용하지 않았습니다.', detail: '삭제 미리보기는 아무것도 삭제하지 않습니다. 잠시 후 다시 시도해 주세요.' };
  if (err.kind === 'network') return { title: '서버에 연결하지 못했습니다.', detail: '삭제 미리보기는 아무것도 삭제하지 않습니다.' };
  if (code === 'owner_auth_required') return { title: '이메일 인증이 필요합니다. 삭제하지 않았습니다.', detail: server, hint: [OWNER_HINT, hint].filter(Boolean).join(' ') };
  if (code === 'owner_auth_expired') return { title: '인증 시간이 지났습니다. 삭제하지 않았습니다.', detail: server, hint: [OWNER_HINT, hint].filter(Boolean).join(' ') };
  if (code === 'owner_csrf_failed' || code === 'owner_origin_forbidden') return { title: '보안 확인에 실패해 삭제하지 않았습니다.', detail: server, hint: [SECURITY_HINT, hint].filter(Boolean).join(' ') };
  if (status === 401 || code === 'invalid_api_key') return { title: '인증이 필요합니다. 삭제하지 않았습니다.', detail: server, hint: [AUTH_HINT, hint].filter(Boolean).join(' ') };
  if (code === 'backup_disabled') return { title: '백업·삭제 기능이 꺼져 있습니다.', detail: server ?? '서버에 API 키나 이메일 인증이 설정되지 않았습니다.', hint };
  if (status === 403) return { title: '이 작업을 할 권한이 없습니다. 삭제하지 않았습니다.', detail: server, hint };
  if (code === 'state_changed') return { title: '미리보기 이후 장부 상태가 바뀌었습니다. 삭제하지 않았습니다.', detail: server, hint };
  if (code === 'token_expired') return { title: '삭제 확인 시간이 지났습니다(만료). 삭제하지 않았습니다.', detail: server, hint };
  if (code === 'bad_token' || code === 'phrase_required' || code === 'confirm_required') return { title: '삭제 확인 정보가 맞지 않아 삭제하지 않았습니다.', detail: server, hint };
  if (code === 'already_empty') return { title: '삭제할 장부 데이터가 없습니다.', detail: server, hint };
  if (code === 'busy') return { title: '다른 쓰기 또는 작업이 진행 중이라 시작하지 못했습니다. 삭제하지 않았습니다.', detail: server, hint };
  if (code === 'unsupported_structure' || code === 'schema_mismatch' || code === 'unsupported_db') {
    return { title: '이 서버는 안전하게 삭제할 수 없는 DB 구조입니다. 삭제하지 않았습니다.', detail: server, hint };
  }
  if (code === 'reset_failed' || code === 'verify_failed') return { title: '삭제 중 오류가 나서 모두 취소되었습니다.', detail: server, hint };
  return { title: phase === 'reset' ? '삭제 요청이 거절되었습니다.' : '삭제 미리보기를 하지 못했습니다.', detail: server ?? err.message, hint };
}

function fmtUtc(s: string): string {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : `${d.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

type Outcome =
  | { kind: 'restored'; result: BackupRestoreResult; refreshFailed: boolean }
  | { kind: 'no_change'; result: BackupRestoreResult };

interface Armed { token: string; file: File; gen: number }
interface ResetArmed { token: string; gen: number }
type ResetOutcome = { result: LedgerResetResult; refreshFailed: boolean };

export function BackupsManager({ onRestored, onLedgerReset }: {
  onRestored?: () => void | Promise<unknown>;
  /** 전체 장부 삭제가 확정되면 1회 알린다(상위 대시보드·이미 열린 관리 화면 다시 조회). */
  onLedgerReset?: () => void | Promise<unknown>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [busy, setBusy] = useState<BusyKind | null>(null);
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [armed, setArmed] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadNotice, setDownloadNotice] = useState<Notice | null>(null);
  // 인증 패널 연동: 서버 상태 재조회 요청 신호, 복원 요청 처리 중 인증 상태가 바뀌었는지 여부.
  const [authRefresh, setAuthRefresh] = useState(0);
  const [sessionChangedDuringRestore, setSessionChangedDuringRestore] = useState(false);
  // 인증 상태를 알 수 없음(상태 GET 실패): 성공한 재확인 전에는 새 미리보기·복원을 시작하지 않는다.
  const [authUnknown, setAuthUnknown] = useState(false);
  // 전체 장부 삭제(위험 영역) 상태. 미리보기·입력 문구·확인 체크는 어떤 결과/인증 변화 뒤에도 되살리지 않는다.
  const [resetPreview, setResetPreview] = useState<LedgerResetPreview | null>(null);
  const [resetPhrase, setResetPhrase] = useState('');
  const [resetAck, setResetAck] = useState(false);
  const [resetNotice, setResetNotice] = useState<Notice | null>(null);
  const [resetOutcome, setResetOutcome] = useState<ResetOutcome | null>(null);
  const [sessionChangedDuringReset, setSessionChangedDuringReset] = useState(false);

  // 동기 guard: state 갱신 전의 연속 클릭도 막는다.
  const busyRef = useRef<BusyKind | null>(null);
  const authUnknownRef = useRef(false);
  // 인증 패널과 공유하는 동기 guard: 먼저 눌린 쪽(복원 또는 로그아웃/인증 작업)이 렌더 전에도 상대를 막는다.
  const authGuardRef = useRef<OwnerAuthGuard>({ restoring: false, authBusy: null, checking: 0 });
  const downloadingRef = useRef(false);
  // 세대 번호: 파일 교체/취소/새 미리보기/언마운트 때 올려서 늦게 온 응답을 버린다.
  const genRef = useRef(0);
  // 복원에 쓸 토큰·원본 File. 복원 요청을 보내는 순간 비워서 한 번만 쓰이게 한다.
  const armedRef = useRef<Armed | null>(null);
  // 삭제 전용 세대 번호·토큰(복원 것과 섞이지 않는다). 삭제 요청을 보내는 순간 토큰을 비워 한 번만 쓰이게 한다.
  const resetGenRef = useRef(0);
  const resetArmedRef = useRef<ResetArmed | null>(null);
  const mountedRef = useRef(true);
  const onRestoredRef = useRef(onRestored);
  const onLedgerResetRef = useRef(onLedgerReset);
  useEffect(() => { onRestoredRef.current = onRestored; onLedgerResetRef.current = onLedgerReset; });

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; genRef.current += 1; armedRef.current = null; resetGenRef.current += 1; resetArmedRef.current = null; };
  }, []);

  function invalidate() {
    genRef.current += 1;
    armedRef.current = null;
    setArmed(false);
    setPreview(null);
    setAgreed(false);
    setNotice(null);
    setOutcome(null);
  }

  /** 삭제 미리보기·입력·확인·토큰을 버린다(늦게 온 응답도 세대 번호로 버려진다). clearResult 면 이전 안내·영수증도 지운다. */
  function invalidateReset(clearResult = false) {
    resetGenRef.current += 1;
    resetArmedRef.current = null;
    setResetPreview(null);
    setResetPhrase('');
    setResetAck(false);
    if (clearResult) { setResetNotice(null); setResetOutcome(null); }
  }

  /** 인증 코드 오류를 받으면 패널이 서버 상태를 GET 으로 다시 읽게 한다. 백업 요청은 재전송하지 않는다. */
  function askAuthRefresh(e: unknown) {
    if (e instanceof BinaryApiError && e.code && OWNER_REFRESH.has(e.code) && mountedRef.current) setAuthRefresh(n => n + 1);
  }

  /** 인증 세션이 시작·교체·종료되면 이전 미리보기/확인을 폐기한다. 복원 요청 처리 중이면 이미 보낸 요청은 건드리지 않고 알림만 둔다. */
  function handleSessionChange(e: { reason: OwnerSessionReason }) {
    if (!mountedRef.current) return;
    if (e.reason === 'recovered') {                       // 상태 조회에 성공: 이제 새 미리보기를 시작할 수 있다(폐기된 이전 것은 되살리지 않는다).
      authUnknownRef.current = false;
      setAuthUnknown(false);
      return;
    }
    if (e.reason === 'unknown') { authUnknownRef.current = true; setAuthUnknown(true); }
    // 전체 장부 삭제: 이미 보낸 삭제 요청은 건드리지 않고 알림만 둔다. 미리보기(진행 중 포함)·입력·확인은 폐기한다.
    if (busyRef.current === 'reset') { setSessionChangedDuringReset(true); return; }
    if (resetArmedRef.current !== null || busyRef.current === 'reset_preview') {
      const wasPreviewing = busyRef.current === 'reset_preview';
      invalidateReset();
      if (wasPreviewing) { busyRef.current = null; setBusy(null); }
      setResetNotice(e.reason === 'unknown' ? {
        title: '인증 상태를 확인하지 못해 삭제 미리보기와 최종 확인을 폐기했습니다.',
        detail: '삭제 요청은 보내지 않았습니다.',
        hint: '위 "다시 확인"으로 인증 상태를 확인한 뒤 "삭제 대상 건수 확인"부터 새로 해 주세요.',
      } : {
        title: '인증 상태가 바뀌어 삭제 미리보기와 최종 확인을 폐기했습니다.',
        detail: '삭제 요청은 보내지 않았습니다.',
        hint: '인증을 마친 뒤 "삭제 대상 건수 확인"부터 새로 해 주세요.',
      });
    }
    if (busyRef.current === 'restore') { setSessionChangedDuringRestore(true); return; }
    if (armedRef.current === null && busyRef.current !== 'preview') return; // 버릴 미리보기/확인이 없으면 기존 화면(오류·결과)을 그대로 둔다.
    invalidate();
    busyRef.current = null;
    setBusy(null);
    setNotice(e.reason === 'unknown' ? {
      title: '인증 상태를 확인하지 못해 이전 미리보기와 최종 확인을 폐기했습니다.',
      detail: '복원 요청은 보내지 않았습니다.',
      hint: '위 "다시 확인"으로 인증 상태를 확인한 뒤 새로 미리보기를 해 주세요. 선택한 파일은 그대로 남아 있습니다.',
    } : {
      title: '인증 상태가 바뀌어 이전 미리보기와 최종 확인을 폐기했습니다.',
      detail: '복원 요청은 보내지 않았습니다.',
      hint: '인증을 마친 뒤 새로 미리보기를 해 주세요. 선택한 파일은 그대로 남아 있습니다.',
    });
  }

  async function handleDownload() {
    if (downloadingRef.current || busyRef.current === 'reset') return; // 삭제 요청이 처리 중이면 시작하지 않는다
    downloadingRef.current = true;
    setDownloading(true);
    setDownloadNotice(null);
    try {
      const { blob, filename } = await downloadBackup();
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    } catch (e) {
      if (mountedRef.current) setDownloadNotice(explainError(e, 'download'));
      askAuthRefresh(e);
    } finally {
      downloadingRef.current = false;
      if (mountedRef.current) setDownloading(false);
    }
  }

  function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    if (busyRef.current) return; // 처리 중에는 파일을 바꿀 수 없다.
    const f = e.target.files?.[0] ?? null;
    invalidate();
    setFile(f);
  }

  function handleCancel() {
    if (busyRef.current === 'restore' || busyRef.current === 'reset' || busyRef.current === 'reset_preview') return; // 복원·삭제 요청 중에는 취소할 수 없다.
    invalidate();
    busyRef.current = null;
    setBusy(null);
    setFile(null);
    setInputKey(k => k + 1);
  }

  async function handlePreview() {
    if (busyRef.current || !file || authUnknownRef.current) return;
    invalidate();
    const gen = genRef.current;
    const target = file;
    busyRef.current = 'preview';
    setBusy('preview');
    try {
      const p = await previewBackup(target);
      if (gen !== genRef.current) return; // 취소·교체·새 미리보기 이후의 늦은 응답
      armedRef.current = { token: p.confirm_token, file: target, gen };
      setArmed(true);
      setPreview(p);
    } catch (e) {
      if (gen !== genRef.current) return;
      setNotice(explainError(e, 'preview'));
      askAuthRefresh(e);
    } finally {
      if (gen === genRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  }

  async function handleRestore() {
    const a = armedRef.current;
    if (busyRef.current || !a || !agreed || a.gen !== genRef.current || a.file !== file || authUnknownRef.current) return;
    // 인증 작업(로그아웃·번호 확인 등)이나 상태 재확인(GET)이 이미 진행 중이면 복원을 시작하지 않는다.
    // 미리보기·최종 확인은 그대로 두고(요청을 보내지 않았으므로) 사용자가 끝난 뒤 다시 누르게 한다.
    if (authGuardRef.current.authBusy !== null || authGuardRef.current.checking > 0) {
      setNotice({
        title: '인증 작업 또는 상태 확인이 진행 중이라 복원을 시작하지 않았습니다.',
        detail: '복원 요청은 보내지 않았습니다.',
        hint: '진행 중인 인증 작업이 끝난 뒤 다시 눌러 주세요. 인증 상태가 바뀌면 이전 미리보기는 자동으로 폐기됩니다.',
      });
      return;
    }
    armedRef.current = null; // 토큰은 한 번만: 어떤 결과든 이 토큰으로 다시 보내지 않는다.
    invalidateReset(true); // 복원이 시작되면 이미 받아 둔 삭제 미리보기·이전 삭제 안내는 더 이상 유효하지 않다.
    busyRef.current = 'restore';
    authGuardRef.current.restoring = true;       // 렌더 전에도 인증 패널의 로그아웃·번호 요청·확인을 막는다.
    setBusy('restore');
    setArmed(false);
    setNotice(null);
    let next: Outcome | null = null;
    let failure: Notice | null = null;
    let pendingRefresh: Promise<boolean> | null = null;
    try {
      const result = await restoreBackup(a.file, a.token);
      if (result.status === 'restored') {
        // 확정된 복원만 상위에 1회 알린다. 알림 쪽 오류는 복원 성공을 바꾸지 않는다.
        // 상위가 Promise를 돌려주면 기다리지 않고 완료 상태를 먼저 보이되, 나중에 거부되면 '조회 실패'로만 덧붙인다(복원 실패 아님, 쓰기 재요청 없음).
        let refreshFailed = false;
        try {
          const r = onRestoredRef.current?.();
          if (r && typeof (r as Promise<unknown>).then === 'function') {
            pendingRefresh = Promise.resolve(r).then(() => false, () => true);
          }
        } catch { refreshFailed = true; }
        next = { kind: 'restored', result, refreshFailed };
      } else {
        next = { kind: 'no_change', result };
      }
    } catch (e) {
      failure = explainError(e, 'restore');
      askAuthRefresh(e);
    } finally {
      busyRef.current = null;
      authGuardRef.current.restoring = false;
    }
    if (!mountedRef.current) return;
    setBusy(null);
    setSessionChangedDuringRestore(false);
    setPreview(null);
    setAgreed(false);
    setOutcome(next);
    setNotice(failure);
    if (pendingRefresh && next) {
      const shown = next;
      void pendingRefresh.then(failed => {
        if (failed && mountedRef.current) setOutcome(o => (o === shown ? { ...shown, refreshFailed: true } : o));
      });
    }
  }

  const restoring = busy === 'restore';
  const resetting = busy === 'reset';
  const canRestore = armed && agreed && busy === null && preview !== null && !authUnknown;
  const canReset = resetPreview !== null && !resetPreview.no_change && resetPhrase === RESET_PHRASE && resetAck && busy === null && !authUnknown && !downloading;

  async function handleResetPreview() {
    if (busyRef.current || downloadingRef.current || authUnknownRef.current) return;
    invalidateReset(true);
    const gen = resetGenRef.current;
    busyRef.current = 'reset_preview';
    setBusy('reset_preview');
    try {
      const p = await previewLedgerReset();
      if (gen !== resetGenRef.current) return; // 인증 변화·복원 시작·언마운트 이후의 늦은 응답은 버린다
      resetArmedRef.current = { token: p.confirm_token, gen };
      setResetPreview(p);
    } catch (e) {
      if (gen !== resetGenRef.current) return;
      setResetNotice(explainResetError(e, 'preview'));
      askAuthRefresh(e);
    } finally {
      if (gen === resetGenRef.current) {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  }

  async function handleReset() {
    const a = resetArmedRef.current;
    if (busyRef.current || downloadingRef.current || !a || a.gen !== resetGenRef.current || authUnknownRef.current) return;
    if (resetPreview === null || resetPreview.no_change || resetPhrase !== RESET_PHRASE || !resetAck) return;
    // 인증 작업(로그아웃·번호 확인 등)이나 상태 재확인(GET)이 이미 진행 중이면 삭제를 시작하지 않는다(미리보기·입력은 그대로).
    if (authGuardRef.current.authBusy !== null || authGuardRef.current.checking > 0) {
      setResetNotice({
        title: '인증 작업 또는 상태 확인이 진행 중이라 삭제를 시작하지 않았습니다.',
        detail: '삭제 요청은 보내지 않았습니다.',
        hint: '진행 중인 인증 작업이 끝난 뒤 다시 눌러 주세요. 인증 상태가 바뀌면 삭제 미리보기는 자동으로 폐기됩니다.',
      });
      return;
    }
    const phrase = resetPhrase;
    resetArmedRef.current = null; // 토큰은 한 번만: 어떤 결과든 이 토큰으로 다시 보내지 않는다.
    invalidate();                 // 장부가 바뀔 예정이므로 복원 미리보기·최종 확인도 폐기한다.
    busyRef.current = 'reset';
    authGuardRef.current.restoring = true;       // 렌더 전에도 인증 패널의 로그아웃·번호 요청·확인을 막는다.
    setBusy('reset');
    setResetNotice(null);
    setResetOutcome(null);
    let next: ResetOutcome | null = null;
    let failure: Notice | null = null;
    let pendingRefresh: Promise<boolean> | null = null;
    try {
      const result = await resetLedger(a.token, phrase, true);
      // 확정된 삭제만 상위에 1회 알린다. 알림 쪽 오류는 삭제 성공을 바꾸지 않는다(영수증 유지, 재삭제 안내 없음).
      let refreshFailed = false;
      try {
        const r = onLedgerResetRef.current?.();
        if (r && typeof (r as Promise<unknown>).then === 'function') pendingRefresh = Promise.resolve(r).then(() => false, () => true);
      } catch { refreshFailed = true; }
      next = { result, refreshFailed };
    } catch (e) {
      failure = explainResetError(e, 'reset');
      askAuthRefresh(e);
    } finally {
      busyRef.current = null;
      authGuardRef.current.restoring = false;
    }
    if (!mountedRef.current) return;
    setBusy(null);
    setSessionChangedDuringReset(false);
    setResetPreview(null);
    setResetPhrase('');
    setResetAck(false);
    setResetOutcome(next);
    setResetNotice(failure);
    if (pendingRefresh && next) {
      const shown = next;
      void pendingRefresh.then(failed => {
        if (failed && mountedRef.current) setResetOutcome(o => (o === shown ? { ...shown, refreshFailed: true } : o));
      });
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 720 }}>
      <OwnerAuthPanel locked={restoring || resetting} guard={authGuardRef} refreshSignal={authRefresh} onSessionChange={handleSessionChange} />

      <section>
        <Text strong>1. 백업 내려받기</Text>
        <div style={{ margin: '6px 0 8px' }}>
          <Text type="secondary">
            전체 장부(대조·조정 이력 포함)를 ZIP 파일 하나로 내려받습니다. 이 파일은 편집용이 아니며 민감한 재무정보를 담고 있으므로 비공개로 보관하세요.
          </Text>
        </div>
        <Button onClick={handleDownload} disabled={downloading} loading={downloading}>백업 ZIP 내려받기</Button>
        {downloadNotice && (
          <div data-testid="backup-download-error" style={{ marginTop: 8 }}>
            <NoticeView notice={downloadNotice} />
          </div>
        )}
      </section>

      <section>
        <Text strong>2. 백업에서 복원</Text>
        <div style={{ margin: '6px 0 8px' }}>
          <Text type="secondary">
            비어 있는 장부에만 복원할 수 있습니다. 파일을 고르고 미리보기(아무것도 저장하지 않음)로 내용을 확인한 뒤, 최종 확인을 해야 복원됩니다.
          </Text>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            key={inputKey}
            type="file"
            accept=".zip,application/zip"
            aria-label="백업 ZIP 파일 선택"
            onChange={handleFile}
            disabled={busy !== null}
          />
          <Button onClick={handlePreview} disabled={!file || busy !== null || authUnknown} loading={busy === 'preview'}>미리보기(저장 안 함)</Button>
          <Button onClick={handleCancel} disabled={!file || restoring}>선택 취소</Button>
        </div>
        {file && (
          <div data-testid="backup-selected-file" style={{ marginTop: 6 }}>
            <Text type="secondary">선택한 파일: {file.name}</Text>
          </div>
        )}

        {restoring && sessionChangedDuringRestore && (
          <div data-testid="backup-restore-session-note" style={{ marginTop: 10 }}>
            <Alert
              type="warning"
              showIcon
              title="복원 요청을 처리하는 동안 인증 상태가 바뀌었거나 확인되지 않았습니다(만료·로그아웃·교체·상태 확인 실패)."
              description="이미 보낸 복원 요청은 취소된 것이 아닙니다. 서버의 응답을 기다리는 중이며, 결과가 나오기 전에는 저장됐다고도 안 됐다고도 판단하지 마세요. 요청을 다시 보내지 않습니다."
            />
          </div>
        )}

        {notice && (
          <div data-testid="backup-error" style={{ marginTop: 10 }}>
            <NoticeView notice={notice} />
          </div>
        )}

        {outcome && (
          <div data-testid="backup-result" style={{ marginTop: 10 }}>
            {outcome.kind === 'restored' ? (
              <Alert
                type="success"
                showIcon
                title="복원이 끝났습니다."
                description={
                  <>
                    <div>총 {outcome.result.total_rows}건이 복원되었습니다. 이미 열어 둔 관리 화면은 다시 조회됩니다.</div>
                    {outcome.refreshFailed && (
                      <div style={{ marginTop: 4 }}>
                        다른 화면을 새로 고치는 중 오류가 있었습니다. 복원은 이미 끝났으니 다시 복원하지 마세요. 페이지를 새로고침하면 반영됩니다.
                      </div>
                    )}
                  </>
                }
              />
            ) : (
              <Alert type="info" showIcon title="변경 없음" description="모든 항목이 0건인 백업이라 장부에 바뀐 내용이 없습니다." />
            )}
          </div>
        )}

        {preview && (
          <div data-testid="backup-preview" style={{ marginTop: 10 }}>
            <PreviewView preview={preview} />
            <div style={{ marginTop: 10 }}>
              <Checkbox checked={agreed} onChange={e => setAgreed(e.target.checked)} disabled={busy !== null}>
                위 내용을 확인했고 이 파일로 복원에 동의합니다
              </Checkbox>
            </div>
            <div style={{ marginTop: 8 }}>
              <Button type="primary" danger onClick={handleRestore} disabled={!canRestore} loading={restoring}>복원 실행</Button>
            </div>
          </div>
        )}
      </section>

      <section data-testid="ledger-reset-section" style={{ border: '1px solid #ff4d4f', borderRadius: 6, padding: 12 }}>
        <Text strong type="danger">3. 전체 장부 삭제 (위험)</Text>
        <div style={{ margin: '6px 0 8px' }}>
          <Text type="secondary">
            계좌·카드·카테고리·거래·예산·목표·구독·알림 수신·대조 이력 등 장부 자료를 모두 삭제합니다. 되돌릴 수 없습니다.
            이메일 인증·설정·백업 설정·DB 구조는 그대로 남습니다.
            삭제 전에 위 "1. 백업 내려받기"로 내려받은 백업을 따로 안전하게 보관해 두세요.
            삭제하는 동안에는 알림 전달(휴대폰 알림 수신)을 잠시 멈춰 두는 것을 권장합니다.
          </Text>
        </div>
        <Button danger onClick={handleResetPreview} disabled={busy !== null || downloading || authUnknown} loading={busy === 'reset_preview'}>
          삭제 대상 건수 확인
        </Button>

        {resetting && sessionChangedDuringReset && (
          <div data-testid="ledger-reset-session-note" style={{ marginTop: 10 }}>
            <Alert
              type="warning"
              showIcon
              title="삭제 요청을 처리하는 동안 인증 상태가 바뀌었거나 확인되지 않았습니다."
              description="이미 보낸 삭제 요청은 취소된 것이 아닙니다. 서버의 응답을 기다리는 중이며, 결과가 나오기 전에는 삭제됐다고도 안 됐다고도 판단하지 마세요. 요청을 다시 보내지 않습니다."
            />
          </div>
        )}

        {resetNotice && (
          <div data-testid="ledger-reset-error" style={{ marginTop: 10 }}>
            <NoticeView notice={resetNotice} />
          </div>
        )}

        {resetOutcome && (
          <div data-testid="ledger-reset-result" style={{ marginTop: 10 }}>
            <Alert
              type="success"
              showIcon
              title="전체 장부를 삭제했습니다."
              description={
                <>
                  <div>총 {resetOutcome.result.total_rows}건이 삭제되었습니다. 이미 열어 둔 화면은 다시 조회됩니다.</div>
                  {(resetOutcome.result.cleanup_error || !resetOutcome.result.post_commit_verified) && (
                    <div style={{ marginTop: 4 }}>
                      삭제 뒤 확인 단계에서 오류가 있었습니다. 삭제 자체는 끝났으니 다시 삭제하지 마세요. 장부 상태는 "삭제 대상 건수 확인"으로 볼 수 있습니다.
                    </div>
                  )}
                  {resetOutcome.refreshFailed && (
                    <div style={{ marginTop: 4 }}>
                      다른 화면을 새로 고치는 중 오류가 있었습니다. 삭제는 이미 끝났으니 페이지를 새로고침하면 반영됩니다.
                    </div>
                  )}
                </>
              }
            />
          </div>
        )}

        {resetPreview && (
          <div data-testid="ledger-reset-preview" style={{ marginTop: 10 }}>
            <ResetPreviewView preview={resetPreview} />
            {!resetPreview.no_change && (
              <>
                <div style={{ marginTop: 10 }}>
                  <div><Text>계속하려면 아래 칸에 <Text strong code>{RESET_PHRASE}</Text> 를 그대로 입력하세요.</Text></div>
                  <Input
                    aria-label="삭제 확인 문구 입력"
                    value={resetPhrase}
                    onChange={e => setResetPhrase(e.target.value)}
                    disabled={busy !== null}
                    autoComplete="off"
                    style={{ maxWidth: 280, marginTop: 4 }}
                  />
                </div>
                <div style={{ marginTop: 8 }}>
                  <Checkbox checked={resetAck} onChange={e => setResetAck(e.target.checked)} disabled={busy !== null}>
                    위 건수를 확인했고 되돌릴 수 없는 전체 장부 삭제에 동의합니다
                  </Checkbox>
                </div>
                <div style={{ marginTop: 8 }}>
                  <Button type="primary" danger onClick={handleReset} disabled={!canReset} loading={resetting}>전체 장부 삭제 실행</Button>
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function ResetPreviewView({ preview }: { preview: LedgerResetPreview }) {
  const minutes = Math.max(1, Math.ceil(preview.expires_in_seconds / 60));
  return (
    <div>
      <div>총 <Text strong>{preview.total_rows}건</Text> · 아직 아무것도 삭제되지 않았습니다. 약 {minutes}분 안에 진행해야 합니다.</div>
      {preview.no_change && (
        <div style={{ marginTop: 6 }}>
          <Alert type="info" showIcon title="삭제할 장부 데이터가 없습니다." description="장부 항목이 모두 0건이라 삭제 단계는 열리지 않습니다." />
        </div>
      )}
      <table style={{ marginTop: 8, borderCollapse: 'collapse', fontSize: 13 }}>
        <tbody>
          {Object.entries(TABLE_LABELS).filter(([name]) => hasOwn(preview.tables, name) && typeof preview.tables[name] === 'number').map(([name, label]) => (
            <tr key={name} data-testid="ledger-reset-table-row">
              <td style={{ padding: '2px 16px 2px 0' }}>{label}</td>
              <td style={{ padding: '2px 0', textAlign: 'right' }}>{preview.tables[name]}건</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NoticeView({ notice }: { notice: Notice }) {
  return (
    <Alert
      type={notice.unknown ? 'warning' : 'error'}
      showIcon
      title={notice.title}
      description={(notice.detail || notice.hint) ? (
        <>
          {notice.detail && <div>{notice.detail}</div>}
          {notice.hint && <div style={{ marginTop: 4 }}>{notice.hint}</div>}
        </>
      ) : undefined}
    />
  );
}

function PreviewView({ preview }: { preview: BackupPreview }) {
  const minutes = Math.max(1, Math.ceil(preview.expires_in_seconds / 60));
  return (
    <div>
      <div>백업 생성 시각: <Text strong>{fmtUtc(preview.created_at)}</Text></div>
      <div>총 <Text strong>{preview.total_rows}건</Text> · 아직 아무것도 저장되지 않았습니다. 약 {minutes}분 안에 복원해야 합니다.</div>
      {preview.no_change && (
        <div style={{ marginTop: 6 }}>
          <Alert
            type="info"
            showIcon
            title="이 백업은 장부 항목이 모두 0건입니다."
            description="복원해도 장부에 바뀌는 내용이 없습니다(결과는 '변경 없음'으로 끝납니다)."
          />
        </div>
      )}
      <table style={{ marginTop: 8, borderCollapse: 'collapse', fontSize: 13 }}>
        <tbody>
          {/* 서버 응답의 키가 아니라 고정 라벨 목록을 순회한다(상속 속성·임의 키를 화면에 내지 않음). */}
          {Object.entries(TABLE_LABELS).filter(([name]) => hasOwn(preview.tables, name) && typeof preview.tables[name] === 'number').map(([name, label]) => (
            <tr key={name} data-testid="backup-table-row">
              <td style={{ padding: '2px 16px 2px 0' }}>{label}</td>
              <td style={{ padding: '2px 0', textAlign: 'right' }}>{preview.tables[name]}건</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
