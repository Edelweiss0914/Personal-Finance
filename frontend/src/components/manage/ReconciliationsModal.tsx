
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Divider, Input, List, Modal, Radio, Space, Spin, Typography } from 'antd';
import type { ApiAccount, ApiReconciliation, ApiReconciliationPreview, ReconciliationCreate } from '../../api/types';
import { getAccounts, getReconciliations, previewReconciliation, createReconciliation } from '../../api';
import { apiErrorDetail, ApiError, newRequestKey } from '../../api/client';

const { Text } = Typography;

function krw(n: number) { return n.toLocaleString('ko-KR') + '원'; }
function fmtDate(s: string) {
  return new Date(s).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function parseSafeInt(s: string): number | null {
  if (!/^-?\d+$/.test(s.trim())) return null;
  const v = Number(s.trim());
  return Number.isSafeInteger(v) ? v : null;
}
function validateRead(r: unknown): r is ApiReconciliation {
  if (!r || typeof r !== 'object') return false;
  const o = r as ApiReconciliation;
  if (!Number.isSafeInteger(o.id) || o.id <= 0 || !Number.isSafeInteger(o.account_id) || o.account_id <= 0 ||
      !Number.isSafeInteger(o.book_balance_before) || !Number.isSafeInteger(o.delta) ||
      !Number.isSafeInteger(o.book_balance_before + o.delta) || typeof o.reason !== 'string' ||
      typeof o.request_key !== 'string' || !o.request_key || typeof o.created_at !== 'string' || !Number.isFinite(Date.parse(o.created_at))) return false;
  if (o.kind === 'reverse') return o.observed_balance === null && Number.isSafeInteger(o.reverses_id) && o.reverses_id! > 0 && o.delta !== 0;
  if (!Number.isSafeInteger(o.observed_balance) || o.reverses_id !== null) return false;
  return o.kind === 'check' ? o.delta === 0 : o.kind === 'adjust' && o.delta !== 0 && o.delta === o.observed_balance! - o.book_balance_before;
}
function matchesRead(r: unknown, body: ReconciliationCreate, accountId: number, expectedDelta: number | null): r is ApiReconciliation {
  return validateRead(r) && r.account_id === accountId && r.request_key === body.request_key && r.kind === body.kind &&
    r.observed_balance === body.observed_balance && r.reverses_id === body.reverses_id && r.reason === body.reason.trim() &&
    r.book_balance_before === body.expected_balance && r.delta === expectedDelta;
}
const DEFINITIVE = new Set([400, 401, 403, 404, 409, 422]);
const KIND_LABEL: Record<string, string> = { check: '확인', adjust: '조정', reverse: '취소' };

export function ReconciliationsModal({ account, onClose, onChanged }: {
  account: ApiAccount;
  onClose: () => void;
  onChanged: () => Promise<unknown>;
}) {
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const busyRef = useRef(false);
  const pSeqRef = useRef(0);
  const pendingDeltaRef = useRef<number | null>(null);

  const [freshAccount, setFreshAccount] = useState<ApiAccount | null>(null);
  const [acctErr, setAcctErr] = useState<string | null>(null);
  const [history, setHistory] = useState<ApiReconciliation[]>([]);
  const [histErr, setHistErr] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);

  const [kind, setKind] = useState<'check' | 'adjust' | 'reverse'>('check');
  const [observedStr, setObservedStr] = useState('');
  const [reason, setReason] = useState('');
  const [reversesId, setReversesId] = useState<number | null>(null);

  const [preview, setPreview] = useState<ApiReconciliationPreview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [pendingBody, setPendingBody] = useState<ReconciliationCreate | null>(null);
  const [savedPending, setSavedPending] = useState(false);
  const [savedPendingMsg, setSavedPendingMsg] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ApiReconciliation | null>(null);

  const readonly = !freshAccount?.active || !['checking', 'savings', 'other'].includes(freshAccount.kind);
  const reversedIds = new Set(history.filter(r => r.reverses_id != null).map(r => r.reverses_id!));

  const invalidatePreview = () => { setPreview(null); setPreviewErr(null); setConfirmed(false); setPreviewLoading(false); pSeqRef.current++; };
  const resetForm = () => { setObservedStr(''); setReason(''); setReversesId(null); setKind('check'); invalidatePreview(); };

  const refreshAfterSave = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const [accts, recs] = await Promise.all([
        getAccounts({ includeInactive: true }),
        getReconciliations(account.id, { limit: 50 }),
      ]);
      if (!mountedRef.current || seqRef.current !== seq) return;
      const fresh = accts.find(a => a.id === account.id);
      if (!fresh) throw new Error('Account missing after save');
      setFreshAccount(fresh);
      setAcctErr(null); setHistErr(null);
      setHistory(recs);
      setHasMore(recs.length === 50);
      await onChanged();
      if (!mountedRef.current || seqRef.current !== seq) return;
      setSavedPending(false); setSavedPendingMsg(null);
      setPendingKey(null); setPendingBody(null);
      setUncertain(false); setSaveErr(null);
      resetForm();
    } catch {
      if (!mountedRef.current || seqRef.current !== seq) return;
      setSavedPending(true);
      setSavedPendingMsg('저장은 완료됐습니다. 조회만 다시 시도하세요.');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.id, onChanged]);

  const loadInitial = useCallback(async () => {
    invalidatePreview();
    const seq = ++seqRef.current;
    setInitialLoading(true); setAcctErr(null); setHistErr(null);
    try {
      const [accts, recs] = await Promise.all([
        getAccounts({ includeInactive: true }),
        getReconciliations(account.id, { limit: 50 }),
      ]);
      if (!mountedRef.current || seqRef.current !== seq) return;
      const fresh = accts.find(a => a.id === account.id) ?? null;
      setFreshAccount(fresh);
      if (!fresh) setAcctErr('계좌를 찾을 수 없습니다.');
      setHistory(recs); setHasMore(recs.length === 50);
    } catch (e) {
      if (!mountedRef.current || seqRef.current !== seq) return;
      const msg = apiErrorDetail(e) ?? '불러오기 실패';
      setAcctErr(msg); setHistErr(msg);
    } finally {
      if (mountedRef.current && seqRef.current === seq) setInitialLoading(false);
    }
  }, [account.id]);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    const loadSeq = seqRef, previewSeq = pSeqRef;
    queueMicrotask(() => { if (active) void loadInitial(); });
    return () => { active = false; mountedRef.current = false; loadSeq.current++; previewSeq.current++; };
  }, [loadInitial]);

  const handleLoadMore = async () => {
    if (busyRef.current || loadingMore || savedPending || uncertain || !hasMore || history.length === 0) return;
    const seq = seqRef.current;
    setLoadingMore(true);
    try {
      const more = await getReconciliations(account.id, { limit: 50, before_id: history[history.length - 1].id });
      if (!mountedRef.current || seqRef.current !== seq) return;
      setHistory(prev => { const ids = new Set(prev.map(r => r.id)); return [...prev, ...more.filter(r => !ids.has(r.id))]; });
      setHasMore(more.length === 50);
    } catch (e) {
      if (mountedRef.current && seqRef.current === seq) setHistErr(apiErrorDetail(e) ?? '더 불러오기 실패');
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  };

  const handlePreview = async () => {
    if (busyRef.current || previewLoading || !canPreview) return;
    const pSeq = ++pSeqRef.current;
    setPreviewLoading(true); setPreviewErr(null); setPreview(null); setConfirmed(false);
    try {
      const p = await previewReconciliation(account.id, {
        kind, observed_balance: kind !== 'reverse' ? parseSafeInt(observedStr) : null,
        reverses_id: kind === 'reverse' ? reversesId : null,
      });
      if (!mountedRef.current || pSeqRef.current !== pSeq) return;
      const observed = kind !== 'reverse' ? parseSafeInt(observedStr) : null;
      const reverseDelta = history.find(r => r.id === reversesId)?.delta;
      if (!p || p.kind !== kind || p.observed_balance !== observed || p.reverses_id !== (kind === 'reverse' ? reversesId : null) ||
          ![p.current_balance, p.delta, p.balance_after].every(Number.isSafeInteger) || p.balance_after !== p.current_balance + p.delta ||
          (kind === 'reverse' ? p.difference !== null || p.delta === 0 || p.delta !== -(reverseDelta ?? 0) :
            !Number.isSafeInteger(p.difference) || p.difference !== observed! - p.current_balance ||
            (kind === 'check' ? p.delta !== 0 : p.delta === 0 || p.delta !== p.difference))) throw new Error('Invalid preview');
      setPreview(p);
    } catch (e) {
      if (!mountedRef.current || pSeqRef.current !== pSeq) return;
      setPreviewErr(apiErrorDetail(e) ?? '미리보기 실패');
    } finally {
      if (mountedRef.current && pSeqRef.current === pSeq) setPreviewLoading(false);
    }
  };

  const finishSuccess = async (row: ApiReconciliation) => {
    setReceipt(row); setSavedPending(true); setSaveErr(null); setUncertain(false);
    setPendingKey(null); setPendingBody(null); pendingDeltaRef.current = null;
    invalidatePreview();
    await refreshAfterSave();
  };
  const retryRead = async () => {
    if (busyRef.current) return;
    busyRef.current = true; setSaving(true);
    try { await refreshAfterSave(); } finally { busyRef.current = false; if (mountedRef.current) setSaving(false); }
  };

  const doPost = async (key: string, body: ReconciliationCreate) => {
    try {
      const row = await createReconciliation(account.id, body);
      if (!mountedRef.current) { busyRef.current = false; return; }
      if (key !== body.request_key || !matchesRead(row, body, account.id, pendingDeltaRef.current)) {
        setUncertain(true); setSaveErr('응답 형식이 예상과 다릅니다. 저장 결과를 확인하세요.');
      } else {
        await finishSuccess(row);
      }
    } catch (e) {
      if (!mountedRef.current) { busyRef.current = false; return; }
      if (!uncertain && e instanceof ApiError && DEFINITIVE.has(e.status)) {
        const detail = apiErrorDetail(e) ?? e.message;
        if (e.status === 409) { setSaveErr(`충돌: 미리보기를 다시 해주세요. ${detail}`); invalidatePreview(); }
        else setSaveErr(detail);
        setPendingKey(null); setPendingBody(null); pendingDeltaRef.current = null;
        setUncertain(false); invalidatePreview();
      } else {
        setUncertain(true); setSaveErr('네트워크/서버 오류. 저장 결과를 확인하세요.');
      }
    } finally {
      if (mountedRef.current) { setSaving(false); busyRef.current = false; }
    }
  };

  const handleSave = async () => {
    if (busyRef.current || !canSave) return;
    busyRef.current = true; setSaving(true); setSaveErr(null);
    let key = pendingKey, body = pendingBody;
    if (!key || !body) {
      key = newRequestKey();
      body = { kind, observed_balance: kind !== 'reverse' ? parseSafeInt(observedStr) : null,
        reverses_id: kind === 'reverse' ? reversesId : null,
        expected_balance: preview!.current_balance, reason: reason.trim(), request_key: key };
      pendingDeltaRef.current = preview!.delta;
      setPendingKey(key); setPendingBody(body);
    }
    await doPost(key, body);
  };

  const handleVerify = async () => {
    if (!pendingKey || !pendingBody || busyRef.current || verifying) return;
    busyRef.current = true; setVerifying(true);
    try {
      const rows = await getReconciliations(account.id, { request_key: pendingKey, limit: 1 });
      if (!mountedRef.current) return;
      if (rows.length === 0) { setSaveErr('저장 결과를 찾을 수 없습니다. 불확실한 상태 유지.'); return; }
      const row = rows[0];
      if (!matchesRead(row, pendingBody, account.id, pendingDeltaRef.current)) { setSaveErr('조회된 행이 예상과 다릅니다.'); return; }
      await finishSuccess(row);
    } catch (e) {
      if (mountedRef.current) setSaveErr(apiErrorDetail(e) ?? '확인 조회 실패');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setVerifying(false);
    }
  };

  const handleRetryPost = async () => {
    if (!pendingKey || !pendingBody || busyRef.current || saving) return;
    busyRef.current = true; setSaving(true); setSaveErr(null);
    await doPost(pendingKey, pendingBody);
  };

  const canClose = !saving && !verifying && !uncertain && !savedPending;
  const canWrite = !!freshAccount && !initialLoading && !readonly && !acctErr && !histErr && !savedPending && !savedPendingMsg && !uncertain && !saving && !verifying;
  const canPreview = canWrite && !uncertain && !saving && (kind === 'reverse' ? reversesId != null : parseSafeInt(observedStr) !== null);
  const reasonOk = reason.trim().length <= 500 && (kind === 'check' || reason.trim().length > 0);
  const targetCanceled = kind === 'reverse' && reversesId != null && reversedIds.has(reversesId);
  const canSave = canWrite && preview != null && confirmed && reasonOk && !saving && !uncertain && !targetCanceled;

  return (
    <Modal open title={`${account.name} — 대조 내역`}
      onCancel={canClose ? onClose : undefined}
      closable={canClose} maskClosable={canClose} keyboard={canClose} footer={null} width={620}>
      {initialLoading ? <Spin /> : (
        <Space direction="vertical" style={{ width: '100%' }}>
          {acctErr && <Alert type="error" message={acctErr} />}
          {freshAccount && (
            <Text>현재 잔액: <strong>{krw(freshAccount.balance)}</strong>
              {freshAccount.reconciliation_adjustment_total != null &&
                ` (조정 누계: ${krw(freshAccount.reconciliation_adjustment_total)})`}
            </Text>
          )}

          {receipt && <Alert type="success" message={`${KIND_LABEL[receipt.kind]} 기록을 저장했습니다. 변동액: ${krw(receipt.delta)}`} />}
          {histErr && <Alert type="warning" message={`내역 오류: ${histErr}`}
            action={<Button size="small" disabled={saving || verifying || uncertain || savedPending} onClick={loadInitial}>새로고침</Button>} />}

          {history.length > 0 && (
            <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid #d9d9d9', borderRadius: 4, padding: 8 }}>
              <List size="small" dataSource={history} renderItem={row => {
                const canceled = reversedIds.has(row.id);
                return (
                  <List.Item style={canceled ? { opacity: 0.5 } : undefined}
                    actions={row.kind === 'adjust' && !canceled && canWrite ? [
                      <Button key="rev" size="small" onClick={() => {
                        setKind('reverse'); setReversesId(row.id); invalidatePreview();
                      }}>조정 취소</Button>
                    ] : undefined}>
                    <Space direction="vertical" size={0}>
                      <Text strong>{KIND_LABEL[row.kind] ?? row.kind}{canceled ? ' (취소됨)' : ''}</Text>
                      <Text type="secondary">{fmtDate(row.created_at)}</Text>
                      <Text>기록 당시 잔액: {krw(row.book_balance_before)} / 변동: {krw(row.delta)} / 기록 당시 반영 후: {krw(row.book_balance_before + row.delta)}</Text>
                      {row.reason && <Text type="secondary">{row.reason}</Text>}
                    </Space>
                  </List.Item>
                );
              }} />
              {hasMore && <Button block size="small" loading={loadingMore} disabled={saving || verifying || uncertain || savedPending} onClick={handleLoadMore}>더 보기</Button>}
            </div>
          )}

          <Divider style={{ margin: '8px 0' }} />

          {savedPendingMsg ? (
            <Alert type="warning" message={savedPendingMsg}
              action={<Button size="small" disabled={saving} onClick={retryRead}>조회 재시도</Button>} />
          ) : readonly ? (
            <Alert type="info" message="이 계좌는 조회 전용입니다." />
          ) : (
            <>
              <Space align="center">
                <label htmlFor="rec-kind"><Text>종류</Text></label>
                <Radio.Group id="rec-kind" value={kind}
                  onChange={e => { setKind(e.target.value as typeof kind); if (e.target.value !== 'reverse') setReversesId(null); invalidatePreview(); }}
                  disabled={uncertain || saving}>
                  <Radio value="check">확인</Radio>
                  <Radio value="adjust">조정</Radio>
                  <Radio value="reverse">취소</Radio>
                </Radio.Group>
              </Space>

              {kind !== 'reverse' ? (
                <Space direction="vertical" size={2} style={{ width: '100%' }}>
                  <label htmlFor="rec-observed"><Text>실제 잔액 (원, 음수 허용)</Text></label>
                  <Input id="rec-observed" value={observedStr} placeholder="예: -50000" maxLength={32}
                    disabled={uncertain || saving || previewLoading}
                    onChange={e => { setObservedStr(e.target.value); invalidatePreview(); }} />
                  {observedStr && parseSafeInt(observedStr) === null && <Text type="danger">처리 가능한 범위의 원 단위 정수를 입력해주세요.</Text>}
                </Space>
              ) : (
                <Space direction="vertical" size={2}>
                  {reversesId != null
                    ? <><Text>취소 대상 ID: {reversesId}</Text>
                        {targetCanceled && <Alert type="warning" message="이미 취소된 항목입니다." />}
                        <Alert type="info" showIcon message="원래 조정액만 반대로 적용합니다. 이후 거래는 영향받지 않습니다." /></>
                    : <Alert type="info" message='위 내역에서 "조정 취소"를 눌러 대상을 선택하세요.' />}
                </Space>
              )}

              <Space direction="vertical" size={2} style={{ width: '100%' }}>
                <label htmlFor="rec-reason"><Text>사유{kind !== 'check' ? ' (필수)' : ''}</Text></label>
                <Input.TextArea id="rec-reason" value={reason} rows={2} maxLength={500}
                  disabled={uncertain || saving}
                  onChange={e => { setReason(e.target.value); invalidatePreview(); }} />
              </Space>

              <Button onClick={handlePreview} loading={previewLoading} disabled={!canPreview}>비교하기</Button>

              {previewErr && <Alert type="error" message={previewErr} />}
              {preview && (
                <Alert type="info" message={
                  <Space direction="vertical" size={0}>
                    <Text>현재 잔액: {krw(preview.current_balance)}</Text>
                    {preview.observed_balance != null && <Text>실제 잔액: {krw(preview.observed_balance)}</Text>}
                    {preview.difference != null && <Text>차이: {krw(preview.difference)}</Text>}
                    <Text>변동액: {krw(preview.delta)}</Text>
                    <Text>조정 후: <strong>{krw(preview.balance_after)}</strong></Text>
                  </Space>
                } />
              )}
              {preview && (
                <Checkbox checked={confirmed} disabled={saving || uncertain}
                  onChange={e => setConfirmed(e.target.checked)}>
                  내용을 확인했습니다
                </Checkbox>
              )}

              {saveErr && <Alert type="error" message={saveErr} />}

              {uncertain ? (
                <Space>
                  <Button loading={verifying} onClick={handleVerify}>저장 결과 확인</Button>
                  <Button loading={saving} onClick={handleRetryPost}>같은 요청 재시도</Button>
                </Space>
              ) : (
                <Button type="primary" onClick={handleSave} disabled={!canSave} loading={saving}>저장</Button>
              )}
            </>
          )}
        </Space>
      )}
    </Modal>
  );
}

export default ReconciliationsModal;
