import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input, InputNumber, Modal, Radio, Select, Table, Tag, Typography } from 'antd';
import { PlusCircle } from 'lucide-react';
import {
  getCards, createCard, getAccounts,
  getCardStatements, getCardCandidates, createCardStatement, payCardStatement,
} from '../../api';
import type {
  ApiCard, ApiAccount, CardCreate, ApiCardStatement, ApiStatementCandidates,
  ApiApprovalCandidate, ApiPaymentCandidate, ApiInstallmentCandidate, ApiRefundCandidate,
  ChargeKind, StatementItemInput,
} from '../../api/types';

const KIND_LABEL: Record<ChargeKind, string> = {
  lump_sum: '일시불',
  installment_principal: '할부 회차 원금',
  installment_fee: '할부수수료',
  annual_fee: '연회비',
  refund_deduction: '환불 차감',
};
type PlainKind = 'lump_sum' | 'installment_fee' | 'annual_fee';

const { Text } = Typography;

const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;
const signedWon = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${won(Math.abs(n))}`;

function isIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** 서버 오류 본문({"detail": "..."})에서 사용자에게 보여줄 문장만 꺼낸다. */
function errText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  try {
    const body = JSON.parse(raw) as { detail?: unknown };
    if (typeof body.detail === 'string') return body.detail;
    if (body.detail !== undefined) return JSON.stringify(body.detail);
  } catch { /* 본문이 JSON이 아니면 그대로 */ }
  return raw;
}

const STATUS_LABEL: Record<ApiCardStatement['status'], { text: string; color: string }> = {
  pending: { text: '임시(미확정)', color: 'default' },
  billed: { text: '미납', color: 'orange' },
  partial: { text: '부분납부', color: 'blue' },
  paid: { text: '완납', color: 'green' },
};

type PayTarget = { statementId: number; remaining: number; version: string; due: string | null };

function StatementsPanel({ card, accounts, onChanged }: { card: ApiCard; accounts: ApiAccount[]; onChanged?: () => void }) {
  const [statements, setStatements] = useState<ApiCardStatement[] | null>(null);
  const [cands, setCands] = useState<ApiStatementCandidates | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = useRef(false);
  const [saving, setSaving] = useState(false);

  // 새 명세서 입력
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [due, setDue] = useState('');
  const [billed, setBilled] = useState<number | null>(null);
  const [rangeApprovals, setRangeApprovals] = useState<ApiApprovalCandidate[] | null>(null);
  const [rangeInstallments, setRangeInstallments] = useState<ApiInstallmentCandidate[]>([]);
  const [rangeRefunds, setRangeRefunds] = useState<ApiRefundCandidate[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [kindOf, setKindOf] = useState<Record<number, PlainKind>>({});
  const [originOf, setOriginOf] = useState<Record<number, number>>({});
  const [principal, setPrincipal] = useState<Record<number, number | null>>({});
  const [refundSel, setRefundSel] = useState<number[]>([]);

  // 납부
  const [pay, setPay] = useState<PayTarget | null>(null);
  const [payMode, setPayMode] = useState<'create' | 'link'>('create');
  const [paidOn, setPaidOn] = useState('');
  const [payAmount, setPayAmount] = useState<number | null>(null);
  const [linkId, setLinkId] = useState<number | null>(null);

  const accountName = (id: number | null) => accounts.find(a => a.id === id)?.name ?? (id === null ? '-' : String(id));

  const applyLoaded = (r: { s: ApiCardStatement[]; c: ApiStatementCandidates } | { error: string }) => {
    if ('error' in r) {
      // 못 읽은 자료를 '없음/0원'으로 보이지 않게 한다.
      setStatements(null);
      setCands(null);
      setLoadError(r.error);
    } else {
      setStatements(r.s);
      setCands(r.c);
      setLoadError(null);
    }
  };

  const fetchLoaded = () =>
    Promise.all([getCardStatements(card.id), getCardCandidates(card.id)])
      .then(([s, c]) => ({ s, c }))
      .catch((e: unknown) => ({ error: errText(e) }));

  async function refresh() {
    applyLoaded(await fetchLoaded());
  }

  useEffect(() => {
    let alive = true;
    Promise.all([getCardStatements(card.id), getCardCandidates(card.id)])
      .then(([s, c]) => ({ s, c }))
      .catch((e: unknown) => ({ error: errText(e) }))
      .then(r => { if (alive) applyLoaded(r); });
    return () => { alive = false; };
  }, [card.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function run(label: string, fn: () => Promise<unknown>): Promise<boolean> {
    if (busy.current) return false;
    busy.current = true;
    setSaving(true);
    setActionError(null);
    setNotice(null);
    try {
      await fn();
      await refresh();
      onChanged?.();
      setNotice(`${label} 완료`);
      return true;
    } catch (e) {
      setActionError(`${label} 실패: ${errText(e)}`);
      return false;
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  async function loadRange() {
    setActionError(null);
    if (!isIsoDate(start) || !isIsoDate(end) || start > end) {
      setActionError('명세서 시작일·마감일을 YYYY-MM-DD 형식으로 올바르게 입력하세요.');
      return;
    }
    try {
      const c = await getCardCandidates(card.id, { cycle_start: start, cycle_end: end });
      setRangeApprovals(c.approvals);
      setRangeInstallments(c.installments ?? []);
      setRangeRefunds(c.refund_candidates ?? []);
      setSelected([]);
      setKindOf({});
      setOriginOf({});
      setPrincipal({});
      setRefundSel([]);
      if (c.mapping_error) setActionError(c.mapping_error);
    } catch (e) {
      setRangeApprovals(null);
      setActionError(`승인 거래를 불러오지 못했습니다: ${errText(e)}`);
    }
  }

  // 청구 구성: 일시불·비용은 장부 금액, 할부는 명세서에 적힌 이번 회차 원금, 환불 차감은 음수.
  const kindFor = (id: number): PlainKind => kindOf[id] ?? 'lump_sum';
  const principalRows = rangeInstallments.filter(i => (principal[i.transaction_id] ?? 0) > 0);
  const principalSum = principalRows.reduce((s, i) => s + (principal[i.transaction_id] ?? 0), 0);
  const plainRows = (rangeApprovals ?? []).filter(a => selected.includes(a.transaction_id));
  const plainSum = plainRows.reduce((s, a) => s + a.amount, 0);
  const refundRows = rangeRefunds.filter(r => refundSel.includes(r.transaction_id));
  const refundSum = refundRows.reduce((s, r) => s + r.amount, 0);
  const selectedTotal = plainSum + principalSum - refundSum;
  const diff = billed === null ? null : billed - selectedTotal;
  const principalInvalid = principalRows.some(i => {
    const v = principal[i.transaction_id] ?? 0;
    return !Number.isInteger(v) || v > (i.unbilled_principal ?? i.amount);
  });
  const feeInvalid = plainRows.some(a => kindFor(a.transaction_id) === 'installment_fee'
    && !principalRows.some(i => i.transaction_id === originOf[a.transaction_id]));
  const dupInvalid = plainRows.some(a => principalRows.some(i => i.transaction_id === a.transaction_id));
  const itemCount = plainRows.length + principalRows.length + refundRows.length;
  const canConfirm = rangeApprovals !== null && itemCount > 0 && !principalInvalid && !feeInvalid && !dupInvalid
    && billed !== null && billed > 0 && diff === 0 && isIsoDate(due) && due >= end;

  async function confirmStatement() {
    if (!canConfirm || billed === null) return;
    const items: StatementItemInput[] = [
      ...principalRows.map(i => ({ transaction_id: i.transaction_id, charge_kind: 'installment_principal' as const, amount: principal[i.transaction_id] ?? 0 })),
      ...plainRows.map((a): StatementItemInput => {
        const k = kindFor(a.transaction_id);
        return k === 'installment_fee'
          ? { transaction_id: a.transaction_id, charge_kind: k, installment_origin_id: originOf[a.transaction_id] }
          : { transaction_id: a.transaction_id, charge_kind: k };
      }),
      ...refundRows.map(r => ({ transaction_id: r.transaction_id, charge_kind: 'refund_deduction' as const })),
    ];
    const ok = await run('명세서 확정', () => createCardStatement({
      card_id: card.id, cycle_start: start, cycle_end: end, due_date: due,
      billed_amount: billed, items,
    }));
    if (ok) {
      setRangeApprovals(null);
      setRangeInstallments([]);
      setRangeRefunds([]);
      setSelected([]);
      setPrincipal({});
      setRefundSel([]);
      setBilled(null);
    }
  }

  function openPay(s: ApiCardStatement) {
    setPay({ statementId: s.id, remaining: s.remaining_amount, version: s.payment_link_version, due: s.due_date });
    setPayMode('create');
    setPaidOn('');
    setPayAmount(null);
    setLinkId(null);
    setActionError(null);
  }

  const payValid = payAmount !== null && Number.isInteger(payAmount) && payAmount > 0 && pay !== null && payAmount <= pay.remaining && isIsoDate(paidOn);
  const sameCandidates: ApiPaymentCandidate[] = (cands?.payments ?? []).filter(p =>
    (payAmount !== null && p.amount === payAmount) || (isIsoDate(paidOn) && p.occurred_on === paidOn));

  async function submitPay() {
    if (!pay) return;
    const target = pay;
    let ok = false;
    if (payMode === 'create') {
      if (!payValid || payAmount === null) return;
      ok = await run('새 납부 기록', () => payCardStatement(target.statementId, {
        mode: 'create', amount: payAmount, paid_on: paidOn, from_account_id: card.settlement_account_id,
        expected_remaining: target.remaining, expected_payment_version: target.version,
      }));
    } else {
      if (linkId === null) return;
      ok = await run('기존 납부 연결', () => payCardStatement(target.statementId, { mode: 'link', payment_transaction_id: linkId }));
    }
    if (ok) setPay(null);
  }

  const approvalCols = [
    { title: '날짜', dataIndex: 'occurred_on', key: 'd' },
    { title: '가맹점', dataIndex: 'merchant', key: 'm', render: (v: string | null) => v ?? '-' },
    { title: '원금', dataIndex: 'amount', key: 'a', align: 'right' as const, render: (v: number) => won(v) },
    {
      title: '환불', key: 'r',
      render: (_: unknown, a: ApiApprovalCandidate) => a.refunds.length === 0 ? '-'
        : a.refunds.map(r => `${r.occurred_on} ${won(r.amount)}`).join(', '),
    },
    {
      title: '구분', key: 'k',
      render: (_: unknown, a: ApiApprovalCandidate) => {
        if (!selected.includes(a.transaction_id)) return '-';
        const id = a.transaction_id;
        return (
          <span>
            <select aria-label={`구분 #${id}`} value={kindFor(id)}
              onChange={e => setKindOf({ ...kindOf, [id]: e.target.value as PlainKind })}>
              <option value="lump_sum">{KIND_LABEL.lump_sum}</option>
              <option value="installment_fee">{KIND_LABEL.installment_fee}</option>
              <option value="annual_fee">{KIND_LABEL.annual_fee}</option>
            </select>
            {kindFor(id) === 'installment_fee' && (
              <select aria-label={`원승인 #${id}`} value={originOf[id] ?? ''}
                onChange={e => setOriginOf({ ...originOf, [id]: Number(e.target.value) })}>
                <option value="">원승인 선택</option>
                {principalRows.map(i => <option key={i.transaction_id} value={i.transaction_id}>#{i.transaction_id} {i.merchant ?? ''}</option>)}
              </select>
            )}
          </span>
        );
      },
    },
  ];

  const installmentCols = [
    { title: '원승인', key: 'o', render: (_: unknown, i: ApiInstallmentCandidate) => `#${i.transaction_id} ${i.occurred_on} ${i.merchant ?? ''}` },
    { title: '원승인 총액', dataIndex: 'amount', key: 'amt', align: 'right' as const, render: (v: number) => won(v) },
    { title: '이미 연결한 원금', dataIndex: 'linked_principal', key: 'lp', align: 'right' as const, render: (v: number) => won(v) },
    {
      title: '이번 회차 원금(명세서 기재)', key: 'in',
      render: (_: unknown, i: ApiInstallmentCandidate) => (
        <InputNumber aria-label={`이번 회차 원금 #${i.transaction_id}`} min={0} style={{ width: 140 }}
          value={principal[i.transaction_id] ?? null}
          onChange={v => setPrincipal({ ...principal, [i.transaction_id]: v === null ? null : Number(v) })} />
      ),
    },
    {
      title: '저장 후 미청구 원금', key: 'rest',
      render: (_: unknown, i: ApiInstallmentCandidate) => {
        const v = principal[i.transaction_id] ?? 0;
        if (v <= 0) return '-';
        if (i.unbilled_principal === null) return '남은 원금 미확인(환불 처리 방식 불명확)';
        return `저장 후 미청구 원금 ${won(i.unbilled_principal - v)}`;
      },
    },
  ];

  const refundCols = [
    { title: '환불', key: 'rf', render: (_: unknown, r: ApiRefundCandidate) => `#${r.transaction_id} ${r.occurred_on} ${r.merchant ?? ''} (원승인 #${r.original_transaction_id})` },
    { title: '환불 금액', dataIndex: 'amount', key: 'ra', align: 'right' as const, render: (v: number) => won(v) },
  ];

  const statementCols = [
    { title: '기간', key: 'p', render: (_: unknown, s: ApiCardStatement) => `${s.cycle_start} ~ ${s.cycle_end}` },
    { title: '결제일(입력)', dataIndex: 'due_date', key: 'due', render: (v: string | null) => v ?? '-' },
    { title: '확정 청구액', dataIndex: 'billed_amount', key: 'b', align: 'right' as const, render: (v: number) => won(v) },
    { title: '납부', dataIndex: 'paid_amount', key: 'pd', align: 'right' as const, render: (v: number) => won(v) },
    { title: '미납', dataIndex: 'remaining_amount', key: 'rem', align: 'right' as const, render: (v: number) => won(v) },
    { title: '출금 계좌', key: 'acc', render: (_: unknown, s: ApiCardStatement) => accountName(s.settlement_account_id) },
    {
      title: '상태', key: 'st',
      render: (_: unknown, s: ApiCardStatement) => (
        <span>
          <Tag color={STATUS_LABEL[s.status].color}>{STATUS_LABEL[s.status].text}</Tag>
          {!s.reconciled && <Tag color="orange">대조 미확인</Tag>}
          {s.payment_unconfirmed && <Tag color="orange">납부 연결 미확인</Tag>}
          {s.refund_recheck_required && <Tag color="gold">환불 재대조 필요</Tag>}
        </span>
      ),
    },
    {
      title: '', key: 'act',
      render: (_: unknown, s: ApiCardStatement) => {
        const can = s.reconciled && !s.payment_unconfirmed && s.remaining_amount > 0;
        return <Button size="small" disabled={!can} onClick={() => openPay(s)}>납부 기록·연결</Button>;
      },
    },
  ];

  return (
    <div>
      {loadError && (
        <Alert type="error" showIcon style={{ marginBottom: 12 }}
          message={`카드 명세서 자료를 불러오지 못했습니다 (미납 0원이 아님): ${loadError}`}
          action={<Button size="small" onClick={() => void refresh()}>다시 조회</Button>} />
      )}
      {actionError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={actionError} />}
      {notice && <Alert type="success" showIcon style={{ marginBottom: 12 }} message={notice} />}

      {cands && (
        <div style={{ marginBottom: 12 }}>
          {cands.mapping_error && <Alert type="warning" showIcon message={cands.mapping_error} style={{ marginBottom: 8 }} />}
          <div>
            청구 전 사용액 <b>{won(cands.unlinked_approval_total)}</b>
            <Text type="secondary" style={{ fontSize: 12 }}> (명세서에 아직 넣지 않은 승인 원금입니다. 실제 다음 청구액 예상이 아닙니다)</Text>
          </div>
          {cands.notes.map(n => <Text key={n} type="secondary" style={{ display: 'block', fontSize: 12 }}>{n}</Text>)}
          <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
            등록값 ‘매월 {card.payment_day}일’은 참고용입니다. 실제 결제일은 명세서에 직접 입력합니다.
          </Text>
        </div>
      )}

      <Table
        size="small" rowKey="id" pagination={false}
        locale={{ emptyText: statements === null ? '자료를 읽지 못했습니다' : '확정한 명세서가 없습니다' }}
        dataSource={statements ?? []} columns={statementCols}
        expandable={{
          expandedRowRender: (s: ApiCardStatement) => (
            <div>
              <div>청구 구성 {s.approval_items.length}건 합계 {won(s.approval_total)} · 청구액과 차액 {signedWon(s.difference)}</div>
              {Object.entries(s.charge_totals ?? {}).length > 0 && (
                <div style={{ fontSize: 12 }}>
                  {(Object.entries(s.charge_totals) as [ChargeKind, number][]).map(([k, v]) => `${KIND_LABEL[k]} ${signedWon(v)}`).join(' · ')}
                </div>
              )}
              {s.approval_items.map(i => (
                <div key={i.id} style={{ fontSize: 12 }}>
                  {i.charge_kind ? KIND_LABEL[i.charge_kind] : '승인'} #{i.transaction_id} {i.occurred_on} {i.merchant ?? ''} {signedWon(i.amount)}
                </div>
              ))}
              {(s.installment_origins ?? []).map(o => (
                <div key={`o${o.transaction_id}`} style={{ fontSize: 12, marginTop: 4 }}>
                  할부 #{o.transaction_id} {o.merchant ?? ''}: 원승인 {won(o.amount)} · 이번 회차 {won(o.statement_principal)} · 연결한 원금 {won(o.linked_principal)} ·{' '}
                  {o.unbilled_principal === null ? '남은 원금 미확인(환불 처리 방식 불명확)' : `미청구 원금 ${won(o.unbilled_principal)}`}
                  <Text type="secondary" style={{ fontSize: 12 }}> (다음 청구 예상액·미납액이 아니며 카드채무에 다시 더하지 않습니다)</Text>
                </div>
              ))}
              <div style={{ marginTop: 6 }}>납부 이력</div>
              {s.payment_items.length === 0 && <div style={{ fontSize: 12 }}>연결된 납부 없음</div>}
              {s.payment_items.map(i => (
                <div key={i.id} style={{ fontSize: 12 }}>
                  납부 #{i.transaction_id} {i.occurred_on} {won(i.amount)}{i.active ? '' : ' (취소됨 · 이력만 보존)'}
                </div>
              ))}
              {s.refund_events.length > 0 && (
                <Alert type="warning" showIcon style={{ marginTop: 8 }}
                  message={`승인 거래에 환불이 있습니다: ${s.refund_events.map(e => `${e.occurred_on} ${won(e.amount)}${e.after_confirmation ? '(확정 후)' : ''}`).join(', ')}. 확정 청구액은 바꾸지 않았으니 카드사 명세서와 다시 대조하세요.`} />
              )}
              {s.payment_unconfirmed && (
                <Alert type="warning" showIcon style={{ marginTop: 8 }}
                  message="이 명세서의 납부액은 거래와 연결되어 확인되지 않았습니다. 추정해 복원하거나 같은 납부를 다시 더하지 않습니다." />
              )}
            </div>
          ),
        }}
      />

      <div style={{ marginTop: 16, padding: 12, border: '1px solid #e5e7eb', borderRadius: 8 }}>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>새 명세서 확정</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          <Input aria-label="명세서 시작일" placeholder="시작일 YYYY-MM-DD" style={{ width: 160 }} value={start} onChange={e => setStart(e.target.value)} />
          <Input aria-label="명세서 마감일" placeholder="마감일 YYYY-MM-DD" style={{ width: 160 }} value={end} onChange={e => setEnd(e.target.value)} />
          <Input aria-label="실제 결제일" placeholder="결제일 YYYY-MM-DD" style={{ width: 160 }} value={due} onChange={e => setDue(e.target.value)} />
          <InputNumber aria-label="실제 청구액" placeholder="실제 청구액" style={{ width: 160 }} min={1} value={billed} onChange={v => setBilled(v === null ? null : Number(v))} />
          <Button onClick={() => void loadRange()}>승인 거래 불러오기</Button>
        </div>
        {rangeApprovals !== null && (
          <>
            <Table
              size="small" rowKey="transaction_id" pagination={false}
              locale={{ emptyText: '이 기간에 연결할 수 있는 승인이 없습니다' }}
              dataSource={rangeApprovals} columns={approvalCols}
              rowSelection={{ selectedRowKeys: selected, onChange: keys => setSelected(keys.map(Number)) }}
            />
            <div style={{ marginTop: 12, fontWeight: 500 }}>할부 원승인 (이전 기간 구매 포함)</div>
            <Table
              size="small" rowKey="transaction_id" pagination={false}
              locale={{ emptyText: '연결할 수 있는 할부 원승인이 없습니다' }}
              dataSource={rangeInstallments} columns={installmentCols}
            />
            <div style={{ marginTop: 12, fontWeight: 500 }}>명세서에 차감으로 적힌 기존 환불</div>
            <Table
              size="small" rowKey="transaction_id" pagination={false}
              locale={{ emptyText: '이 기간에 연결할 수 있는 기존 환불이 없습니다' }}
              dataSource={rangeRefunds} columns={refundCols}
              rowSelection={{ selectedRowKeys: refundSel, onChange: keys => setRefundSel(keys.map(Number)) }}
            />
            <div style={{ marginTop: 8 }}>
              구성 합계 <b>{won(selectedTotal)}</b> · 실제 청구액 <b>{billed === null ? '-' : won(billed)}</b> · 차액 <b>{diff === null ? '-' : signedWon(diff)}</b>
            </div>
            <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
              일시불 {won(plainRows.filter(a => kindFor(a.transaction_id) === 'lump_sum').reduce((s, a) => s + a.amount, 0))} · 할부 회차 원금 {won(principalSum)} ·
              {' '}할부수수료 {won(plainRows.filter(a => kindFor(a.transaction_id) === 'installment_fee').reduce((s, a) => s + a.amount, 0))} ·
              {' '}연회비 {won(plainRows.filter(a => kindFor(a.transaction_id) === 'annual_fee').reduce((s, a) => s + a.amount, 0))} · 환불 차감 -{won(refundSum)}
            </Text>
            {(principalInvalid || feeInvalid || dupInvalid) && (
              <Alert type="warning" showIcon style={{ marginTop: 8 }}
                message={principalInvalid ? '회차 원금은 1원 이상의 정수이고 미청구 원금을 넘을 수 없습니다.'
                  : feeInvalid ? '할부수수료는 이번 회차 원금을 입력한 원승인을 함께 선택해야 합니다.'
                    : '같은 거래를 일시불·비용과 할부 원금으로 동시에 쓸 수 없습니다.'} />
            )}
            {diff !== null && diff !== 0 && (
              <Alert type="warning" showIcon style={{ marginTop: 8 }}
                message={`차액 ${signedWon(diff)}: 차액·사유를 확인하기 전에는 확정할 수 없습니다. 금액을 임의로 맞추지 않습니다.`} />
            )}
          </>
        )}
        <Button type="primary" style={{ marginTop: 8 }} disabled={!canConfirm || saving} onClick={() => void confirmStatement()}>명세서 확정</Button>
        {rangeApprovals !== null && due !== '' && end !== '' && !(isIsoDate(due) && due >= end) && (
          <Text type="danger" style={{ marginLeft: 8, fontSize: 12 }}>결제일은 마감일 이후의 올바른 날짜여야 합니다.</Text>
        )}
      </div>

      <Modal
        open={pay !== null} title="납부 기록·연결" onCancel={() => setPay(null)}
        okText={payMode === 'create' ? '납부 기록' : '연결'} cancelText="취소"
        onOk={() => void submitPay()}
        okButtonProps={{ disabled: saving || (payMode === 'create' ? !payValid : linkId === null) }}
        confirmLoading={saving}
      >
        {pay && (
          <div>
            <div style={{ marginBottom: 8 }}>
              미납 <b>{won(pay.remaining)}</b> · 결제일(입력) {pay.due ?? '-'} · 출금 계좌 <b>{accountName(card.settlement_account_id)}</b>
            </div>
            <Radio.Group value={payMode} onChange={e => setPayMode(e.target.value as 'create' | 'link')} style={{ marginBottom: 12 }}>
              <Radio.Button value="create">새 납부 기록</Radio.Button>
              <Radio.Button value="link">기존 납부 연결</Radio.Button>
            </Radio.Group>
            {payMode === 'create' ? (
              <div>
                <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                  <Input aria-label="실제 납부일" placeholder="납부일 YYYY-MM-DD" value={paidOn} onChange={e => setPaidOn(e.target.value)} />
                  <InputNumber aria-label="납부 금액" placeholder="납부 금액" style={{ width: '100%' }} min={1} max={pay.remaining} value={payAmount}
                    onChange={v => setPayAmount(v === null ? null : Number(v))} />
                </div>
                {sameCandidates.length > 0 && (
                  <Alert type="info" showIcon style={{ marginBottom: 8 }}
                    message="같은 날짜 또는 금액으로 이미 기록된 납부가 있습니다. 중복 기록을 피하려면 ‘기존 납부 연결’에서 직접 선택하세요."
                    description={sameCandidates.map(p => <div key={p.transaction_id}>#{p.transaction_id} {p.occurred_on} {won(p.amount)}</div>)} />
                )}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  이 앱에 기록만 합니다. 실제 출금·결제는 하지 않습니다.
                </Text>
              </div>
            ) : (
              <Table
                size="small" rowKey="transaction_id" pagination={false}
                locale={{ emptyText: '연결할 수 있는 기존 납부가 없습니다' }}
                dataSource={(cands?.payments ?? []).filter(p => p.amount <= pay.remaining)}
                columns={[
                  { title: '날짜', dataIndex: 'occurred_on', key: 'd' },
                  { title: '금액', dataIndex: 'amount', key: 'a', align: 'right' as const, render: (v: number) => won(v) },
                  { title: '출금 계좌', dataIndex: 'from_account_id', key: 'f', render: (v: number) => accountName(v) },
                ]}
                rowSelection={{ type: 'radio', selectedRowKeys: linkId === null ? [] : [linkId], onChange: keys => setLinkId(keys.length ? Number(keys[0]) : null) }}
              />
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}

export function CardsManager({ onChanged }: { onChanged?: () => void }) {
  const [cards, setCards] = useState<ApiCard[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [stmtCard, setStmtCard] = useState<ApiCard | null>(null);
  const [form] = Form.useForm<CardCreate>();
  const [submitting, setSubmitting] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const [c, a] = await Promise.all([getCards(), getAccounts()]);
      setCards(c);
      setAccounts(a);
    } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  async function handleSubmit(values: CardCreate) {
    setSubmitting(true);
    try {
      await createCard(values);
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  const accountName = (id: number) => accounts.find(a => a.id === id)?.name ?? String(id);

  const columns = [
    { title: '카드명', dataIndex: 'name', key: 'name' },
    { title: '채무 계좌', dataIndex: 'liability_account_id', key: 'liability', render: (v: number) => accountName(v) },
    { title: '출금 계좌', dataIndex: 'settlement_account_id', key: 'settlement', render: (v: number) => accountName(v) },
    { title: '결제일', dataIndex: 'payment_day', key: 'payment_day', render: (v: number) => `매월 ${v}일` },
    { title: '상태', dataIndex: 'active', key: 'active', render: (v: boolean) => <Tag color={v ? 'green' : 'default'}>{v ? '활성' : '비활성'}</Tag> },
    { title: '', key: 'stmt', render: (_: unknown, c: ApiCard) => <Button size="small" onClick={() => setStmtCard(c)}>명세서 관리</Button> },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setModalOpen(true); }}>카드 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={cards.map(c => ({ ...c, key: c.id }))} columns={columns} pagination={false} />

      <Modal
        open={stmtCard !== null}
        title={stmtCard ? `${stmtCard.name} 명세서 관리` : '명세서 관리'}
        onCancel={() => setStmtCard(null)}
        footer={null}
        width={900}
        destroyOnHidden
      >
        {stmtCard && <StatementsPanel card={stmtCard} accounts={accounts} onChanged={onChanged} />}
      </Modal>

      <Modal
        open={modalOpen}
        title="카드 추가"
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText="추가"
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="name" label="카드명" rules={[{ required: true }]}>
            <Input placeholder="삼성카드" />
          </Form.Item>
          <Form.Item name="liability_account_id" label="채무 계좌 (카드 계좌)" rules={[{ required: true }]}>
            <Select placeholder="선택">
              {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="settlement_account_id" label="출금 계좌 (대금 출금)" rules={[{ required: true }]}>
            <Select placeholder="선택">
              {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="payment_day" label="결제일 (일)" rules={[{ required: true }]}>
            <InputNumber min={1} max={31} style={{ width: '100%' }} placeholder="13" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
