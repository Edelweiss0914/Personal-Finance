import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input, InputNumber, Modal, Popconfirm, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import {
  getSubscriptions, createSubscription, updateSubscription,
  getPaymentPlans, createPaymentPlan, updatePaymentPlan, deletePaymentPlan,
  linkPaymentPlan, unlinkPaymentPlan, getAllTransactions,
} from '../../api';
import { ApiError } from '../../api/client';
import RecurringPlansBuilder from './RecurringPlansBuilder';
import type { ApiPaymentPlan, ApiSubscription, ApiTransaction, PaymentPlanState } from '../../api/types';

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const STATE_LABELS: Record<PaymentPlanState, { text: string; color: string }> = {
  upcoming: { text: '예정', color: 'blue' },
  today: { text: '오늘', color: 'gold' },
  overdue: { text: '미납(거래 미연결)', color: 'red' },
  undated: { text: '날짜 미정', color: 'default' },
  linked: { text: '거래 연결됨', color: 'green' },
  refund_check: { text: '환불 확인 필요', color: 'orange' },
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseDetail(e: unknown): { text: string; mismatch?: Mismatch } {
  if (e instanceof ApiError) {
    try {
      const d = (JSON.parse(e.message) as { detail?: unknown }).detail;
      if (typeof d === 'string') return { text: `서버 응답 ${e.status}: ${d}` };
      if (d && typeof d === 'object' && (d as { code?: string }).code === 'mismatch') {
        return { text: '예정과 실제 거래가 다릅니다.', mismatch: d as Mismatch };
      }
    } catch { /* not JSON */ }
    return { text: `서버 응답 ${e.status}: ${e.message.slice(0, 200)}` };
  }
  return { text: '서버 처리 여부를 확인하지 못했습니다. 목록을 다시 불러와 확인한 뒤 필요할 때만 다시 시도하세요.' };
}

interface Mismatch {
  expected_amount: number; transaction_amount: number; due_date: string | null; occurred_on: string;
}

/** 회차별 납부 예정. 표시 전용: 거래·원장·예산·의무 합계를 만들거나 바꾸지 않는다. */
function PaymentPlansSection({ subs, onChanged }: { subs: ApiSubscription[]; onChanged?: () => void }) {
  const [plans, setPlans] = useState<ApiPaymentPlan[]>([]);
  const [asOf, setAsOf] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const seq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // 추가·수정 입력창
  const [editOpen, setEditOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiPaymentPlan | null>(null);
  const [fName, setFName] = useState('');
  const [fAmount, setFAmount] = useState('');
  const [fDate, setFDate] = useState('');
  const [fSub, setFSub] = useState<number | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  // 거래 연결 창
  const [linkTarget, setLinkTarget] = useState<ApiPaymentPlan | null>(null);
  const [txs, setTxs] = useState<ApiTransaction[] | null>(null);
  const [txError, setTxError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [mismatch, setMismatch] = useState<{ txId: number; info: Mismatch } | null>(null);
  const [linking, setLinking] = useState(false);

  async function load(): Promise<boolean> {
    const my = ++seq.current;
    setLoading(true);
    try {
      const r = await getPaymentPlans();
      if (!mounted.current || my !== seq.current) return true;
      setPlans(r.items);
      setAsOf(r.as_of);
      setLoadError(null);
      return true;
    } catch (e) {
      if (mounted.current && my === seq.current) setLoadError(parseDetail(e).text);
      return false;
    } finally {
      if (mounted.current && my === seq.current) setLoading(false);
    }
  }
  useEffect(() => { load(); }, []);

  function openCreate() {
    setEditTarget(null); setFName(''); setFAmount(''); setFDate(''); setFSub(null); setEditError(null); setEditOpen(true);
  }
  function openEdit(p: ApiPaymentPlan) {
    setEditTarget(p); setFName(p.name); setFAmount(String(p.expected_amount)); setFDate(p.due_date ?? '');
    setFSub(p.subscription_id); setEditError(null); setEditOpen(true);
  }
  function pickSubscription(id: number | null) {
    setFSub(id);
    const s = subs.find(x => x.id === id);
    if (s) { setFName(s.name); setFAmount(String(s.expected_amount)); }  // 이름·금액만 가져온다. 사용자가 확인·수정한다.
  }

  async function handleSave() {
    const name = fName.trim();
    const amount = Number(fAmount);
    const date = fDate.trim();
    if (!name) { setEditError('이름을 입력하세요.'); return; }
    if (!Number.isInteger(amount) || amount <= 0) { setEditError('예상 금액은 1원 이상의 정수로 입력하세요.'); return; }
    if (date && !validDate(date)) { setEditError('날짜는 YYYY-MM-DD 형식으로 입력하거나 비워 두세요.'); return; }
    setSaving(true);
    setEditError(null);
    try {
      if (editTarget) {
        await updatePaymentPlan(editTarget.id, { name, expected_amount: amount, due_date: date || null });
      } else {
        await createPaymentPlan({ name, expected_amount: amount, due_date: date || null, subscription_id: fSub });
      }
    } catch (e) {
      setEditError(parseDetail(e).text);   // 입력창 유지
      setSaving(false);
      return;
    }
    setSaving(false);
    setEditOpen(false);
    await afterWrite();   // 저장은 성공. 목록 갱신 실패는 loadError로 따로 보인다.
  }

  // 쓰기가 성공한 뒤에만 호출: 이 화면 목록을 다시 읽고, 대시보드에는 갱신만 알린다(쓰기는 다시 보내지 않음).
  async function afterWrite() {
    await load();
    onChanged?.();
  }

  async function handleUnlink(p: ApiPaymentPlan) {
    setRowError(null);
    try { await unlinkPaymentPlan(p.id); } catch (e) { setRowError(parseDetail(e).text); return; }
    await afterWrite();
  }
  async function handleDelete(p: ApiPaymentPlan) {
    setRowError(null);
    try { await deletePaymentPlan(p.id); } catch (e) { setRowError(parseDetail(e).text); return; }
    await afterWrite();
  }

  async function loadCandidates() {
    setTxs(null); setTxError(null);
    try {
      const all = await getAllTransactions(200);   // 기존 전체 페이지 조회. 실패를 빈 목록으로 바꾸지 않는다.
      if (mounted.current) setTxs(all);
    } catch {
      if (mounted.current) setTxError('거래 목록을 불러오지 못했습니다. 다시 시도하세요.');
    }
  }
  function openLink(p: ApiPaymentPlan) {
    setLinkTarget(p); setQuery(''); setLinkError(null); setMismatch(null);
    loadCandidates();
  }

  async function doLink(txId: number, confirm: boolean) {
    if (!linkTarget) return;
    setLinking(true); setLinkError(null);
    try {
      await linkPaymentPlan(linkTarget.id, { transaction_id: txId, confirm_mismatch: confirm });
    } catch (e) {
      const d = parseDetail(e);
      if (d.mismatch) setMismatch({ txId, info: d.mismatch });
      else { setMismatch(null); setLinkError(d.text); }   // 선택창 유지
      setLinking(false);
      return;
    }
    setLinking(false);
    setLinkTarget(null); setMismatch(null);
    await afterWrite();
  }

  const usedTx = new Set<number>([
    ...plans.map(p => p.transaction_id).filter((x): x is number => x != null),
    ...subs.map(s => s.linked_transaction_id).filter((x): x is number => x != null),
  ]);
  const q = query.trim().toLowerCase();
  const candidates = (txs ?? [])
    .filter(t => t.kind === 'expense' && t.original_id == null && t.status !== 'cancelled' && !usedTx.has(t.id))
    .filter(t => !q || `${t.occurred_on} ${t.merchant ?? ''} ${t.memo ?? ''} ${t.amount}`.toLowerCase().includes(q));

  const columns = [
    { title: '항목', dataIndex: 'name', key: 'name' },
    { title: '예상 금액', dataIndex: 'expected_amount', key: 'amt', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '예정일', dataIndex: 'due_date', key: 'due', render: (v: string | null) => v ?? '-' },
    {
      title: '상태', dataIndex: 'state', key: 'state',
      render: (v: PaymentPlanState) => <Tag color={STATE_LABELS[v].color}>{STATE_LABELS[v].text}</Tag>,
    },
    {
      title: '연결된 거래', key: 'tx',
      render: (_: unknown, p: ApiPaymentPlan) => p.transaction_id == null ? '-' : (
        <span>
          {p.transaction_date} {p.transaction_merchant ?? ''} {p.transaction_amount != null ? fmt(p.transaction_amount) : ''}
          {(p.transaction_refunded_amount ?? 0) > 0 && <> · <span>환불 {fmt(p.transaction_refunded_amount ?? 0)}</span></>}
        </span>
      ),
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, p: ApiPaymentPlan) => (
        <span style={{ display: 'flex', gap: 8 }}>
          {p.transaction_id == null ? (
            <>
              <Button size="small" onClick={() => openLink(p)}>거래 연결</Button>
              <Button size="small" onClick={() => openEdit(p)}>수정</Button>
              <Popconfirm title="이 납부 예정을 삭제할까요? 거래는 그대로 남습니다." okText="삭제" cancelText="취소" onConfirm={() => handleDelete(p)}>
                <Button size="small" danger>삭제</Button>
              </Popconfirm>
            </>
          ) : (
            <Popconfirm title="연결만 해제할까요? 거래 자체는 삭제되지 않습니다." okText="해제" cancelText="취소" onConfirm={() => handleUnlink(p)}>
              <Button size="small">연결 해제</Button>
            </Popconfirm>
          )}
        </span>
      ),
    },
  ];

  return (
    <div style={{ marginTop: 24 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <div>
          <strong>납부 예정</strong>
          {asOf && <span style={{ marginLeft: 8, color: '#888' }}>기준일 {asOf}</span>}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <RecurringPlansBuilder subs={subs} onRefresh={async () => {
            const ok = await load();
            await onChanged?.();
            if (!ok) throw new Error('refresh failed');
          }} />
          <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>납부 예정 추가</Button>
        </div>
      </div>
      <div style={{ color: '#888', fontSize: 12, marginBottom: 8 }}>
        표시용 예정입니다. 장부·예산·합계에는 반영되지 않으며 날짜는 자동으로 옮기지 않습니다. 정기 회차는 미리보기 후 선택한 예정만 생성합니다.
        ‘미납(거래 미연결)’은 기한이 지났는데 연결된 거래가 없다는 표시이며 실제 은행 미납을 뜻하지 않습니다.
      </div>
      {loadError && (
        <Alert type="error" showIcon style={{ marginBottom: 8 }}
          message={`납부 예정을 불러오지 못했습니다. ${loadError}`}
          action={<Button size="small" onClick={() => load()}>다시 불러오기</Button>} />
      )}
      {rowError && <Alert type="error" showIcon closable style={{ marginBottom: 8 }} message={rowError} onClose={() => setRowError(null)} />}
      {!loadError && (
        <Table size="small" loading={loading} dataSource={plans.map(p => ({ ...p, key: p.id }))} columns={columns} pagination={false}
          locale={{ emptyText: '등록된 납부 예정이 없습니다.' }} />
      )}

      <Modal
        open={editOpen}
        title={editTarget ? '납부 예정 수정' : '납부 예정 추가'}
        onCancel={() => setEditOpen(false)}
        onOk={handleSave}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={saving}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {!editTarget && (
            <Select allowClear placeholder="구독에서 이름·금액 불러오기 (선택)" value={fSub ?? undefined}
              onChange={(v: number | undefined) => pickSubscription(v ?? null)}
              options={subs.map(s => ({ value: s.id, label: `${s.name} (${fmt(s.expected_amount)})` }))} />
          )}
          <Input placeholder="예: 월세" value={fName} onChange={e => setFName(e.target.value)} />
          <Input placeholder="예상 금액(원)" inputMode="numeric" value={fAmount} onChange={e => setFAmount(e.target.value)} />
          <Input placeholder="2027-03-31 (비우면 날짜 미정)" value={fDate} onChange={e => setFDate(e.target.value)} />
          {editError && <Alert type="error" showIcon message={editError} />}
        </div>
      </Modal>

      <Modal
        open={linkTarget != null}
        title={`거래 연결 — ${linkTarget?.name ?? ''}`}
        onCancel={() => { setLinkTarget(null); setMismatch(null); }}
        footer={null}
        width={720}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ color: '#888', fontSize: 12 }}>
            이미 기록된 지출(카드 승인 포함)만 고를 수 있습니다. 카드대금 납부·이체·수입·환불 행과 이미 연결된 거래는 보이지 않습니다.
          </div>
          <Input placeholder="날짜·상호·금액 검색" value={query} onChange={e => setQuery(e.target.value)} />
          {linkError && <Alert type="error" showIcon message={linkError} />}
          {mismatch && (
            <Alert type="warning" showIcon
              message="예정과 실제 거래가 다릅니다."
              description={`예정 ${fmt(mismatch.info.expected_amount)} · ${mismatch.info.due_date ?? '날짜 미정'} / 실제 ${fmt(mismatch.info.transaction_amount)} · ${mismatch.info.occurred_on}. 그래도 같은 납부로 연결할까요?`}
              action={
                <span style={{ display: 'flex', gap: 8 }}>
                  <Button size="small" type="primary" loading={linking} onClick={() => doLink(mismatch.txId, true)}>다르지만 연결</Button>
                  <Button size="small" onClick={() => setMismatch(null)}>취소</Button>
                </span>
              } />
          )}
          {txError ? (
            <Alert type="error" showIcon message={txError}
              action={<Button size="small" onClick={loadCandidates}>다시 시도</Button>} />
          ) : txs == null ? (
            <div>거래를 불러오는 중…</div>
          ) : (
            <Table size="small" pagination={{ pageSize: 8, size: 'small' }} dataSource={candidates.map(t => ({ ...t, key: t.id }))}
              locale={{ emptyText: '연결할 수 있는 지출이 없습니다.' }}
              columns={[
                { title: '날짜', dataIndex: 'occurred_on', key: 'd' },
                { title: '상호', dataIndex: 'merchant', key: 'm', render: (v: string | null) => v ?? '-' },
                { title: '금액', dataIndex: 'amount', key: 'a', align: 'right' as const, render: (v: number) => fmt(v) },
                { title: '', key: 'pick', render: (_: unknown, t: ApiTransaction) => (
                  <Button size="small" loading={linking} onClick={() => doLink(t.id, false)}>선택</Button>
                ) },
              ]} />
          )}
        </div>
      </Modal>
    </div>
  );
}

const RECURRENCE_LABELS: Record<string, string> = {
  monthly: '월간',
  yearly: '연간',
  weekly: '주간',
};

export function SubscriptionsManager({ onChanged }: { onChanged?: () => void }) {
  const [subs, setSubs] = useState<ApiSubscription[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiSubscription | null>(null);
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useState(false);

  async function load() {
    setLoading(true);
    try { setSubs(await getSubscriptions()); } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setSaveError(false); setModalOpen(true); }
  function openEdit(s: ApiSubscription) {
    setEditTarget(s);
    form.setFieldsValue({
      name: s.name,
      expected_amount: s.expected_amount,
      recurrence: s.recurrence,
      next_due: s.next_due ?? '',
      payment_day: s.payment_day,
      note: s.note ?? '',
    });
    setSaveError(false);
    setModalOpen(true);
  }

  async function handleSubmit(values: Record<string, unknown>) {
    setSaveError(false);
    setSubmitting(true);
    try {
      try {
        if (editTarget) {
          await updateSubscription(editTarget.id, {
            expected_amount: values.expected_amount as number,
            next_due: (values.next_due as string) || null,
            note: (values.note as string) || undefined,
          });
        } else {
          await createSubscription({
            name: values.name as string,
            expected_amount: values.expected_amount as number,
            recurrence: (values.recurrence as string) || 'monthly',
            next_due: (values.next_due as string) || undefined,
            payment_day: (values.payment_day as number) || undefined,
            note: (values.note as string) || undefined,
          });
        }
      } catch {
        setSaveError(true);
        return;
      }
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleToggleActive(s: ApiSubscription) {
    await updateSubscription(s.id, { active: !s.active });
    await load();
    onChanged?.();
  }

  const columns = [
    { title: '서비스명', dataIndex: 'name', key: 'name' },
    { title: '금액', dataIndex: 'expected_amount', key: 'amount', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '주기', dataIndex: 'recurrence', key: 'recurrence', render: (v: string) => RECURRENCE_LABELS[v] ?? v },
    { title: '다음 결제일', dataIndex: 'next_due', key: 'next_due', render: (v: string | null) => v ?? '-' },
    { title: '상태', dataIndex: 'active', key: 'active', render: (v: boolean) => <Tag color={v ? 'green' : 'default'}>{v ? '활성' : '비활성'}</Tag> },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiSubscription) => (
        <span style={{ display: 'flex', gap: 8 }}>
          <Button size="small" onClick={() => openEdit(record)}>편집</Button>
          <Button size="small" onClick={() => handleToggleActive(record)}>{record.active ? '비활성화' : '활성화'}</Button>
        </span>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>구독 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={subs.map(s => ({ ...s, key: s.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title={editTarget ? '구독 편집' : '구독 추가'}
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
      >
        {saveError && <Alert type="error" message="저장에 실패했습니다. 다시 시도해 주세요." style={{ marginBottom: 12 }} />}
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          {!editTarget && (
            <Form.Item name="name" label="서비스명" rules={[{ required: true }]}>
              <Input placeholder="ChatGPT" />
            </Form.Item>
          )}
          <Form.Item name="expected_amount" label="예상 금액 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          {!editTarget && (
            <>
              <Form.Item name="recurrence" label="주기" initialValue="monthly">
                <Select>
                  <Select.Option value="monthly">월간</Select.Option>
                  <Select.Option value="yearly">연간</Select.Option>
                  <Select.Option value="weekly">주간</Select.Option>
                </Select>
              </Form.Item>
              <Form.Item name="payment_day" label="결제일 (일)">
                <InputNumber min={1} max={31} style={{ width: '100%' }} />
              </Form.Item>
            </>
          )}
          <Form.Item name="next_due" label="다음 결제일 (YYYY-MM-DD)">
            <Input placeholder="2026-12-26" />
          </Form.Item>
          <Form.Item name="note" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>

      <PaymentPlansSection subs={subs} onChanged={onChanged} />
    </div>
  );
}
