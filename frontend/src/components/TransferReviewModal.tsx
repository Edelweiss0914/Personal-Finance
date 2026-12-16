import { useRef, useState } from 'react';
import { Alert, Button, Modal, Typography } from 'antd';
import { confirmTransfer } from '../api';
import type { ExistingTransferCandidate } from '../api';

const { Text } = Typography;

export interface TransferReviewEvent {
  id: number;
  source: string;
  merchant: string | null;
  amount: number | null;
  approved_at: string | null;
}

export interface TransferReviewAccount {
  id: number;
  name: string;
  active?: boolean;
}

interface Props {
  event: TransferReviewEvent;
  accounts: TransferReviewAccount[];
  onClose: () => void;
  onDone: () => void;
}

const fmt = (n: number) => n.toLocaleString('ko-KR') + '원';

function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// 서버 오류 본문({"detail": ...})에서 안내 문구 또는 기존 이체 후보를 꺼낸다.
function parseError(e: unknown): { message: string; candidates?: ExistingTransferCandidate[] } {
  const raw = e instanceof Error ? e.message : String(e);
  try {
    const body = JSON.parse(raw) as { detail?: unknown };
    const d = body.detail;
    if (typeof d === 'string') return { message: d };
    if (d && typeof d === 'object') {
      const o = d as { code?: string; message?: string; candidates?: ExistingTransferCandidate[] };
      if (o.code === 'existing_transfer' && Array.isArray(o.candidates) && o.candidates.length > 0) {
        return { message: o.message ?? '같은 조건의 기존 이체가 있습니다', candidates: o.candidates };
      }
      if (o.message) return { message: o.message };
    }
    if (Array.isArray(d)) return { message: '입력값을 확인하세요 (계좌·금액·발생일)' };
  } catch { /* 본문이 JSON이 아니면 아래 기본 문구 */ }
  return { message: '저장하지 못했습니다. 입력값은 그대로 두었으니 다시 시도하세요' };
}

const fieldStyle: React.CSSProperties = {
  width: '100%', padding: '4px 8px', border: '1px solid rgba(17,24,39,0.2)', borderRadius: 6,
  fontSize: 14, boxSizing: 'border-box',
};

/** 두 검토 화면(재정현황·알림 수신 관리)이 함께 쓰는 내부이체 확정 창. 저장 결과 반영은 호출 화면(onDone)이 한다. */
export function TransferReviewModal({ event, accounts, onClose, onDone }: Props) {
  const usable = accounts.filter(a => a.active !== false);
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [amount, setAmount] = useState(event.amount != null ? String(event.amount) : '');
  const [date, setDate] = useState(event.approved_at ? event.approved_at.slice(0, 10) : '');
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ExistingTransferCandidate[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);

  function edit(setter: (v: string) => void) {
    return (v: string) => { setter(v); setCandidates([]); setError(null); };
  }

  const name = (id: string) => usable.find(a => String(a.id) === id)?.name ?? '';
  const amountNum = amount.trim() === '' ? NaN : Number(amount);
  const amountOk = Number.isInteger(amountNum) && amountNum > 0;

  function validate(): string | null {
    if (!fromId || !toId) return '출금계좌와 입금계좌를 선택하세요';
    if (fromId === toId) return '출금계좌와 입금계좌는 서로 달라야 합니다';
    if (!amountOk) return '금액은 0보다 큰 원 단위 정수여야 합니다';
    if (!date) return '발생일을 입력하세요';
    if (!isValidDate(date)) return '발생일이 올바른 날짜가 아닙니다 (예: 2026-12-12)';
    return null;
  }

  async function submit(extra: { mode: 'create'; allow_duplicate: boolean } | { mode: 'link'; existing_transaction_id: number }) {
    if (inFlight.current) return;
    const problem = validate();
    if (problem) { setError(problem); return; }
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await confirmTransfer(event.id, {
        from_account_id: Number(fromId), to_account_id: Number(toId),
        amount: amountNum, occurred_on: date, ...extra,
      });
      onDone();
    } catch (e) {
      const p = parseError(e);
      setError(p.message);
      setCandidates(p.candidates ?? []);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  const summary = fromId && toId && fromId !== toId && amountOk
    ? `${name(fromId)} → ${name(toId)}, ${fmt(amountNum)}` : null;

  return (
    <Modal
      open
      title="내부이체 확정"
      onCancel={() => { if (!inFlight.current) onClose(); }}
      maskClosable={false}
      footer={[
        <Button key="cancel" onClick={onClose} disabled={submitting}>취소</Button>,
        <Button
          key="create" type="primary" loading={submitting} disabled={candidates.length > 0}
          onClick={() => submit({ mode: 'create', allow_duplicate: false })}
        >
          새 이체로 기록
        </Button>,
      ]}
    >
      <div style={{ marginBottom: 12, fontSize: 13 }}>
        <div><Text type="secondary">알림</Text> {event.merchant ?? '가맹점 미확인'} · {event.amount != null ? fmt(event.amount) : '금액 미확인'}</div>
        <Text type="secondary" style={{ fontSize: 12 }}>계좌 방향은 문구로 추정하지 않습니다. 직접 선택해 주세요.</Text>
      </div>
      <div style={{ display: 'grid', gap: 10 }}>
        <label>
          <div>출금계좌</div>
          <select aria-label="출금계좌" style={fieldStyle} value={fromId} disabled={submitting} onChange={e => edit(setFromId)(e.target.value)}>
            <option value="">선택</option>
            {usable.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>
          <div>입금계좌</div>
          <select aria-label="입금계좌" style={fieldStyle} value={toId} disabled={submitting} onChange={e => edit(setToId)(e.target.value)}>
            <option value="">선택</option>
            {usable.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>
          <div>금액</div>
          <input aria-label="금액" style={fieldStyle} inputMode="numeric" value={amount} disabled={submitting} onChange={e => edit(setAmount)(e.target.value)} />
        </label>
        <label>
          <div>발생일</div>
          <input aria-label="발생일" style={fieldStyle} type="date" value={date} disabled={submitting} onChange={e => edit(setDate)(e.target.value)} />
        </label>
      </div>
      {summary && <div style={{ marginTop: 12, fontWeight: 600 }}>{summary}</div>}
      {error && <Alert type="error" showIcon={false} message={error} role="alert" style={{ marginTop: 12, fontSize: 12 }} />}
      {candidates.length > 0 && (
        <div style={{ marginTop: 12 }}>
          {candidates.map(c => (
            <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '6px 0', borderTop: '1px solid rgba(17,24,39,0.08)' }}>
              <span style={{ fontSize: 12 }}>
                거래 #{c.id} · {name(String(c.from_account_id))} → {name(String(c.to_account_id))} · {fmt(c.amount)} · {c.occurred_on}
                {c.memo ? ` · ${c.memo}` : ''}
              </span>
              <Button size="small" type="primary" loading={submitting} onClick={() => submit({ mode: 'link', existing_transaction_id: c.id })}>
                기존 이체에 연결
              </Button>
            </div>
          ))}
          <Button style={{ marginTop: 8 }} size="small" danger loading={submitting} onClick={() => submit({ mode: 'create', allow_duplicate: true })}>
            별개의 이체로 새로 기록
          </Button>
        </div>
      )}
    </Modal>
  );
}
