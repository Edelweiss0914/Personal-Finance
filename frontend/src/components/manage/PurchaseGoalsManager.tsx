import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Radio, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getPurchaseGoals, createPurchaseGoal, updatePurchaseGoal, getBudgetPeriods, getCategories, getAllTransactions } from '../../api';
import type { ApiBudgetPeriod, ApiCategory, ApiPurchaseGoal, ApiTransaction } from '../../api/types';
import { computePurchaseAllowance, type AllowanceResult } from '../../logic/purchaseAllowance';

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface CompareData { periods: ApiBudgetPeriod[]; categories: ApiCategory[]; transactions: ApiTransaction[] }

const STATUS_LABELS: Record<string, string> = {
  wishlist: '위시리스트',
  planned: '계획중',
  purchased: '구매완료',
  cancelled: '취소',
};

const STATUS_COLORS: Record<string, string> = {
  wishlist: 'blue',
  planned: 'orange',
  purchased: 'green',
  cancelled: 'default',
};

export function PurchaseGoalsManager({ onChanged }: { onChanged?: () => void }) {
  const [goals, setGoals] = useState<ApiPurchaseGoal[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiPurchaseGoal | null>(null);
  const [form] = Form.useForm();
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [savedPending, setSavedPending] = useState(false); // 저장은 끝났으나 목록 갱신 전
  const [saveError, setSaveError] = useState(false);
  const [notifyFailed, setNotifyFailed] = useState(false);
  const loadSeq = useRef(0);

  // 용돈 비교: 조회 전용. 입력값은 화면에서만 쓰고 저장하지 않는다.
  const [cmpGoal, setCmpGoal] = useState<ApiPurchaseGoal | null>(null);
  const [cmpLoading, setCmpLoading] = useState(false);
  const [cmpError, setCmpError] = useState(false);
  const [cmpData, setCmpData] = useState<CompareData | null>(null);
  const [cmpCategory, setCmpCategory] = useState<number | null>(null);
  const [cmpConfirmed, setCmpConfirmed] = useState(false);
  const [cmpActual, setCmpActual] = useState('');
  const [cmpResult, setCmpResult] = useState<AllowanceResult | null>(null);
  const cmpSeq = useRef(0);

  // 조회 전용. 실패해도 쓰기는 다시 보내지 않고, 오래된 응답은 버린다.
  async function load() {
    const seq = ++loadSeq.current;
    setLoading(true); setLoadError(false);
    try {
      const rows = await getPurchaseGoals();
      if (seq !== loadSeq.current) return;
      setGoals(rows); setLoaded(true); setSavedPending(false);
    } catch {
      if (seq !== loadSeq.current) return;
      setLoadError(true);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function loadCompare() {
    const seq = ++cmpSeq.current;
    setCmpLoading(true); setCmpError(false); setCmpData(null); setCmpResult(null);
    try {
      const [periods, categories, transactions] = await Promise.all([getBudgetPeriods(), getCategories(), getAllTransactions()]);
      if (seq !== cmpSeq.current) return;
      setCmpData({ periods, categories, transactions });
    } catch {
      if (seq !== cmpSeq.current) return;
      setCmpError(true);
    } finally {
      if (seq === cmpSeq.current) setCmpLoading(false);
    }
  }
  function openCompare(g: ApiPurchaseGoal) {
    setCmpGoal(g); setCmpCategory(null); setCmpConfirmed(false); setCmpActual('');
    void loadCompare();
  }
  function closeCompare() {
    cmpSeq.current++;
    setCmpGoal(null); setCmpData(null); setCmpResult(null); setCmpError(false); setCmpLoading(false);
  }
  function runCompare() {
    if (!cmpGoal || !cmpData) return;
    const raw = cmpActual.trim();
    const actual = raw === '' ? null : /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    setCmpResult(computePurchaseAllowance({
      today: localToday(), ...cmpData, categoryId: cmpCategory, usageOnlyConfirmed: cmpConfirmed,
      actualRemaining: actual, price: cmpGoal.price,
    }));
  }

  function openCreate() { setEditTarget(null); form.resetFields(); setSaveError(false); setModalOpen(true); }
  function openEdit(g: ApiPurchaseGoal) {
    setEditTarget(g);
    form.setFieldsValue({
      name: g.name,
      price: g.price,
      priority: g.priority,
      target_date: g.target_date ?? '',
      note: g.note ?? '',
      status: g.status,
    });
    setSaveError(false);
    setModalOpen(true);
  }

  function closeEditModal() { if (!submittingRef.current) setModalOpen(false); }

  async function handleSubmit(values: Record<string, unknown>) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true); setSaveError(false); setNotifyFailed(false);
    try {
      try {
        if (editTarget) {
          await updatePurchaseGoal(editTarget.id, {
            name: values.name as string,
            price: values.price as number,
            priority: values.priority as number,
            target_date: (values.target_date as string) || undefined,
            note: (values.note as string) || undefined,
            status: values.status as string,
          });
        } else {
          await createPurchaseGoal({
            name: values.name as string,
            price: values.price as number,
            priority: (values.priority as number) ?? 0,
            target_date: (values.target_date as string) || undefined,
            note: (values.note as string) || undefined,
          });
        }
      } catch {
        // 쓰기 실패: 입력과 모달을 유지하고 원문 없이 안내한다. 부모 알림·목록 조회는 하지 않는다.
        setSaveError(true);
        return;
      }
      // 여기부터 저장은 성공. 이후 실패는 쓰기 실패가 아니며 쓰기를 다시 보내지 않는다.
      setSavedPending(true);
      setModalOpen(false);
      form.resetFields();
      await load();
      try { await onChanged?.(); } catch { setNotifyFailed(true); }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const columns = [
    { title: '항목', dataIndex: 'name', key: 'name' },
    { title: '가격', dataIndex: 'price', key: 'price', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '우선순위', dataIndex: 'priority', key: 'priority' },
    { title: '목표일', dataIndex: 'target_date', key: 'target_date', render: (v: string | null) => v ?? '-' },
    { title: '상태', dataIndex: 'status', key: 'status', render: (v: string) => <Tag color={STATUS_COLORS[v] ?? 'default'}>{STATUS_LABELS[v] ?? v}</Tag> },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiPurchaseGoal) => (
        <div style={{ display: 'flex', gap: 6 }}>
          {(record.status === 'wishlist' || record.status === 'planned') && (
            <Button size="small" onClick={() => openCompare(record)}>용돈으로 비교</Button>
          )}
          <Button size="small" onClick={() => openEdit(record)}>편집</Button>
        </div>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>목표 추가</Button>
      </div>
      {savedPending && loadError && (
        <Alert
          style={{ marginBottom: 12 }} type="warning" showIcon
          message="저장은 완료됐지만 목록을 새로 불러오지 못했습니다. 아래 목록은 이전 상태일 수 있습니다."
          action={<Button size="small" onClick={() => void load()}>다시 불러오기</Button>}
        />
      )}
      {!savedPending && loadError && (
        <Alert
          style={{ marginBottom: 12 }} type="error" showIcon
          message={loaded ? '구매 목표를 새로 불러오지 못했습니다. 아래 목록은 이전 상태일 수 있습니다.' : '구매 목표를 불러오지 못했습니다. 목록이 비어 있는 것이 아닙니다.'}
          action={<Button size="small" onClick={() => void load()}>다시 불러오기</Button>}
        />
      )}
      {notifyFailed && (
        <Alert
          style={{ marginBottom: 12 }} type="warning" showIcon
          message="저장은 완료됐지만 다른 화면에 변경을 알리지 못했습니다. 화면을 새로 고치면 반영됩니다."
        />
      )}
      {(loaded || !loadError) && (
        <Table size="small" loading={loading} dataSource={goals.map(g => ({ ...g, key: g.id }))} columns={columns} pagination={false} />
      )}

      <Modal
        open={modalOpen}
        title={editTarget ? '구매 목표 편집' : '구매 목표 추가'}
        onCancel={closeEditModal}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
        cancelButtonProps={{ disabled: submitting }}
        closable={!submitting}
        mask={{ closable: false }}
        keyboard={!submitting}
      >
        {saveError && (
          <Alert
            style={{ marginBottom: 12 }} type="error" showIcon
            message="저장하지 못했습니다. 입력한 내용은 그대로 두었으니 확인 후 다시 시도해 주세요."
          />
        )}
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="name" label="항목명" rules={[{ required: true }]}>
            <Input placeholder="MX Master 4" />
          </Form.Item>
          <Form.Item name="price" label="예상 가격 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="priority" label="우선순위 (숫자가 작을수록 먼저)" initialValue={0}>
            <InputNumber style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="target_date" label="목표 구매일 (YYYY-MM-DD)">
            <Input placeholder="2027-01-01" />
          </Form.Item>
          {editTarget && (
            <Form.Item name="status" label="상태">
              <Select>
                <Select.Option value="wishlist">위시리스트</Select.Option>
                <Select.Option value="planned">계획중</Select.Option>
                <Select.Option value="purchased">구매완료</Select.Option>
                <Select.Option value="cancelled">취소</Select.Option>
              </Select>
            </Form.Item>
          )}
          <Form.Item name="note" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={cmpGoal !== null}
        title={cmpGoal ? `용돈으로 비교 — ${cmpGoal.name}` : '용돈으로 비교'}
        onCancel={closeCompare}
        footer={null}
      >
        {cmpGoal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>가격 {fmt(cmpGoal.price)}{cmpGoal.target_date ? ` · 희망일(참고만): ${cmpGoal.target_date}` : ''}</div>
            {cmpLoading && <div>예산·거래를 확인하는 중입니다…</div>}
            {cmpError && (
              <Alert
                type="error" showIcon
                message="예산·거래를 조회하지 못해 계산하지 않았습니다."
                action={<Button size="small" onClick={() => void loadCompare()}>다시 확인</Button>}
              />
            )}
            {cmpData && (
              <>
                <div>
                  <div style={{ marginBottom: 4 }}>이번 급여기간의 용돈 지출 분류를 직접 골라 주세요.</div>
                  <Radio.Group
                    value={cmpCategory}
                    onChange={e => { setCmpCategory(e.target.value); setCmpResult(null); }}
                  >
                    {cmpData.categories.filter(c => c.kind === 'expense' && c.active).map(c => (
                      <Radio key={c.id} value={c.id}>{c.name}</Radio>
                    ))}
                  </Radio.Group>
                </div>
                <Checkbox
                  checked={cmpConfirmed}
                  onChange={e => { setCmpConfirmed(e.target.checked); setCmpResult(null); }}
                >
                  이 분류는 용돈 전용이며 저축·생활비·보호자금이 섞여 있지 않습니다.
                </Checkbox>
                <div>
                  <label htmlFor="allowance-actual">지금 실제 남은 용돈(이월 포함, 원)</label>
                  <Input
                    id="allowance-actual" inputMode="numeric" placeholder="예: 90000"
                    value={cmpActual}
                    onChange={e => { setCmpActual(e.target.value); setCmpResult(null); }}
                  />
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Button type="primary" onClick={runCompare}>비교하기</Button>
                  <Button onClick={() => void loadCompare()}>다시 확인</Button>
                </div>
              </>
            )}
            {cmpResult?.status === 'hold' && (
              <Alert
                type="warning" showIcon message="계산 보류"
                description={<ul style={{ margin: 0, paddingLeft: 18 }}>{cmpResult.reasons.map(r => <li key={r.code + r.message}>{r.message}</li>)}</ul>}
              />
            )}
            {cmpResult?.status === 'ok' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontWeight: 600 }}>비교 기준 {fmt(cmpResult.basis)}</div>
                {cmpResult.shortfall > 0
                  ? <div style={{ fontWeight: 600 }}>{fmt(cmpResult.shortfall)} 부족</div>
                  : <div style={{ fontWeight: 600 }}>구매 가정 후 {fmt(cmpResult.leftover)} 남음</div>}
                <div>새 배정 {fmt(cmpResult.allocated)}</div>
                <div>받은 이월 {fmt(cmpResult.carryIn)}</div>
                <div>이번 기간 순사용 {fmt(cmpResult.netUsed)}</div>
                <div>예산 잔여 {fmt(cmpResult.budgetRemaining)}</div>
                <div>확인한 실제 남은 용돈 {fmt(cmpResult.actualRemaining)}</div>
                {cmpResult.overrun > 0 && <div style={{ color: '#d4380d' }}>예산을 {fmt(cmpResult.overrun)} 초과해 사용했습니다.</div>}
                <div style={{ color: '#888' }}>예산 잔여와 확인한 금액 중 작은 값을 기준으로 한 비교이며 구매 결정이 아닙니다. 아무것도 저장·예약되지 않습니다.</div>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
