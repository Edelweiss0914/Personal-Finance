import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Radio, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getPurchaseGoals, createPurchaseGoal, updatePurchaseGoal, getBudgetPeriods, getCategories, getAllTransactions, getBudgetCorrections } from '../../api';
import type { ApiBudgetPeriod, ApiCategory, ApiPurchaseGoal, ApiTransaction } from '../../api/types';
import { computePurchaseAllowance, computeCurrentBasis, signedWon, type AllowanceResult, type BasisResult, type CorrectionEvidence } from '../../logic/purchaseAllowance';
import { computePurchasePlan, type PlanGoal, type PlanResult, type TargetJudgment, type SeqItem } from '../../logic/purchasePlan';

/** 입력칸 → 금액. 빈칸은 null(미입력), 숫자 아닌 값은 NaN(잘못된 입력), 0은 확인한 0원. */
function parseMoney(raw: string): number | null {
  const t = raw.trim();
  return t === '' ? null : /^\d+$/.test(t) ? Number(t) : Number.NaN;
}

const JUDGMENT_LABELS: Record<TargetJudgment, string> = {
  by_target: '가정상 희망일까지',
  after_target: '희망일 이후',
  none: '희망일 없음',
  unknown: '희망일 판정 보류(날짜 확인 필요)',
};

function seqText(i: SeqItem): string {
  if (i.status === 'funded') return '충당';
  if (i.status === 'short') return `${fmt(i.shortfall)} 부족`;
  return '순서 대기(앞 목표가 먼저)';
}

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

function localToday(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface CompareData {
  periods: ApiBudgetPeriod[]; categories: ApiCategory[]; transactions: ApiTransaction[];
  /** 마감 뒤 정정 이력 근거. null = 읽지 못함(정정 반영액이 0이 아닐 때만 계산을 막는다). */
  corrections: CorrectionEvidence | null;
}

const CORRECTION_LIMIT = 1000;
/** 정정 이력: 한도에 닿으면 일부만 받은 것이므로 complete=false로 두어 합계 근거로 쓰지 않는다. */
async function readCorrections(): Promise<CorrectionEvidence | null> {
  try {
    const events = await getBudgetCorrections({ limit: CORRECTION_LIMIT });
    return Array.isArray(events) ? { events, complete: events.length < CORRECTION_LIMIT } : null;
  } catch {
    return null;
  }
}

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

  // 여러 목표 비교: 조회 전용. 선택·순서·가상 입력은 이 화면에서만 쓰고 저장하지 않는다.
  const [multiOpen, setMultiOpen] = useState(false);
  const [multiLoading, setMultiLoading] = useState(false);
  const [multiError, setMultiError] = useState(false);
  const [multiData, setMultiData] = useState<CompareData | null>(null);
  const [multiOrder, setMultiOrder] = useState<number[]>([]); // 선택한 목표 id, 비교 순서
  const [multiCategory, setMultiCategory] = useState<number | null>(null);
  const [multiConfirmed, setMultiConfirmed] = useState(false);
  const [multiActual, setMultiActual] = useState('');
  const [multiReserve, setMultiReserve] = useState('');
  const [multiAssume, setMultiAssume] = useState(false);
  const [multiIncome, setMultiIncome] = useState('');
  const [multiFutureReserve, setMultiFutureReserve] = useState('');
  const [multiContribution, setMultiContribution] = useState('');
  const [multiLast, setMultiLast] = useState('');
  // 비교하기를 누른 시점에 확인한 현재 재원. 입력이 바뀌면 지운다.
  const [multiBasis, setMultiBasis] = useState<BasisResult | null>(null);
  const multiSeq = useRef(0);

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
      const [periods, categories, transactions, corrections] = await Promise.all([getBudgetPeriods(), getCategories(), getAllTransactions(), readCorrections()]);
      if (seq !== cmpSeq.current) return;
      setCmpData({ periods, categories, transactions, corrections });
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
  async function loadMulti() {
    const seq = ++multiSeq.current;
    setMultiLoading(true); setMultiError(false); setMultiData(null); setMultiBasis(null);
    try {
      const [periods, categories, transactions, corrections] = await Promise.all([getBudgetPeriods(), getCategories(), getAllTransactions(), readCorrections()]);
      if (seq !== multiSeq.current) return;
      setMultiData({ periods, categories, transactions, corrections });
    } catch {
      if (seq !== multiSeq.current) return;
      setMultiError(true);
    } finally {
      if (seq === multiSeq.current) setMultiLoading(false);
    }
  }
  function openMulti() {
    setMultiOrder([]); setMultiCategory(null); setMultiConfirmed(false); setMultiActual('');
    setMultiReserve(''); setMultiAssume(false); setMultiIncome(''); setMultiFutureReserve('');
    setMultiContribution(''); setMultiLast('');
    setMultiOpen(true);
    void loadMulti();
  }
  function closeMulti() {
    multiSeq.current++;
    setMultiOpen(false); setMultiData(null); setMultiBasis(null); setMultiError(false); setMultiLoading(false);
  }
  const eligibleGoals = goals.filter(g => g.status === 'wishlist' || g.status === 'planned');
  // 비교 순서의 시작점은 기존 목록 순서. 새로 고르면 목록 순서상 알맞은 자리에 넣는다.
  function toggleMultiGoal(id: number, on: boolean) {
    setMultiOrder(prev => {
      if (!on) return prev.filter(x => x !== id);
      if (prev.includes(id)) return prev;
      const pos = (x: number) => eligibleGoals.findIndex(g => g.id === x);
      const at = prev.findIndex(x => pos(x) > pos(id));
      return at === -1 ? [...prev, id] : [...prev.slice(0, at), id, ...prev.slice(at)];
    });
  }
  function moveMultiGoal(id: number, dir: -1 | 1) {
    setMultiOrder(prev => {
      const i = prev.indexOf(id); const j = i + dir;
      if (i < 0 || j < 0 || j >= prev.length) return prev;
      const next = [...prev]; [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }
  function runMulti() {
    if (!multiData) return;
    setMultiBasis(computeCurrentBasis({
      today: localToday(), ...multiData, categoryId: multiCategory, usageOnlyConfirmed: multiConfirmed,
      actualRemaining: parseMoney(multiActual),
    }));
  }
  const resetMultiBasis = () => setMultiBasis(null);

  // 선택·순서·가상 입력이 바뀌면 같은 확인 자료로 다시 계산한다(렌더 중 파생값).
  const multiGoals: PlanGoal[] = multiOrder.flatMap(id => {
    const g = eligibleGoals.find(x => x.id === id);
    return g ? [{ id: g.id, name: g.name, price: g.price, targetDate: g.target_date }] : [];
  });
  const multiPlan: PlanResult | null = multiBasis?.status === 'ok'
    ? computePurchasePlan({
        goals: multiGoals, basis: multiBasis.basis, periodStart: multiBasis.periodStart, periodEnd: multiBasis.periodEnd,
        currentReserve: parseMoney(multiReserve),
        future: {
          assumptionConfirmed: multiAssume, income: parseMoney(multiIncome), reserve: parseMoney(multiFutureReserve),
          contribution: parseMoney(multiContribution), lastPayday: multiLast.trim() === '' ? null : multiLast.trim(),
        },
      })
    : null;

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
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginBottom: 12 }}>
        <Button onClick={openMulti}>여러 목표 비교</Button>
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
        open={multiOpen}
        title="여러 목표 비교"
        onCancel={closeMulti}
        footer={null}
        width={780}
        destroyOnHidden
      >
        {multiOpen && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>비교할 목표(위시리스트·계획중)를 고르고 위·아래 버튼으로 순서를 정하세요. 정한 순서대로 앞 목표부터 한 번씩만 돈을 씁니다. 저장된 우선순위·상태·예산·거래는 바뀌지 않습니다.</div>
            <div>
              {eligibleGoals.length === 0 && <div>비교할 수 있는 목표가 없습니다.</div>}
              {eligibleGoals.map(g => (
                <div key={g.id} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <Checkbox checked={multiOrder.includes(g.id)} onChange={e => toggleMultiGoal(g.id, e.target.checked)}>{g.name}</Checkbox>
                  <span style={{ color: '#888' }}>{fmt(g.price)} · 희망일 {g.target_date ?? '없음'}</span>
                </div>
              ))}
            </div>
            <div data-testid="plan-order">
              <div style={{ fontWeight: 600 }}>비교 순서</div>
              {multiGoals.length === 0 && <div>아직 고른 목표가 없습니다.</div>}
              {multiGoals.map((g, i) => (
                <div key={g.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <span>{i + 1}. {g.name}</span>
                  <Button size="small" aria-label={`${g.name} 위로`} disabled={i === 0} onClick={() => moveMultiGoal(g.id, -1)}>위로</Button>
                  <Button size="small" aria-label={`${g.name} 아래로`} disabled={i === multiGoals.length - 1} onClick={() => moveMultiGoal(g.id, 1)}>아래로</Button>
                </div>
              ))}
            </div>
            {multiLoading && <div>예산·거래를 확인하는 중입니다…</div>}
            {multiError && (
              <Alert
                type="error" showIcon
                message="예산·거래를 조회하지 못해 계산하지 않았습니다."
                action={<Button size="small" onClick={() => void loadMulti()}>다시 확인</Button>}
              />
            )}
            {multiData && (
              <>
                <div>
                  <div style={{ marginBottom: 4 }}>이번 급여기간의 용돈 지출 분류를 직접 골라 주세요.</div>
                  <Radio.Group value={multiCategory} onChange={e => { setMultiCategory(e.target.value); resetMultiBasis(); }}>
                    {multiData.categories.filter(c => c.kind === 'expense' && c.active).map(c => (
                      <Radio key={c.id} value={c.id}>{c.name}</Radio>
                    ))}
                  </Radio.Group>
                </div>
                <Checkbox checked={multiConfirmed} onChange={e => { setMultiConfirmed(e.target.checked); resetMultiBasis(); }}>
                  이 분류는 용돈 전용이며 저축·생활비·보호자금이 섞여 있지 않습니다.
                </Checkbox>
                <div>
                  <label htmlFor="multi-actual">지금 실제 남은 용돈(이월 포함, 원)</label>
                  <Input id="multi-actual" inputMode="numeric" value={multiActual}
                    onChange={e => { setMultiActual(e.target.value); resetMultiBasis(); }} />
                  <div style={{ color: '#888' }}>보호자금·미결제 소비·기약정 지출을 뺀 금액을 직접 확인해 입력합니다.</div>
                </div>
                <div>
                  <label htmlFor="multi-reserve">이번 기간 앞으로 일상 소비로 남길 추가 금액(원)</label>
                  <Input id="multi-reserve" inputMode="numeric" value={multiReserve} onChange={e => setMultiReserve(e.target.value)} />
                  <div style={{ color: '#888' }}>이미 반영된 사용액·약정액은 다시 넣지 않습니다. 남길 돈이 없으면 0을 직접 입력합니다(빈칸은 미입력).</div>
                </div>
                <div style={{ borderTop: '1px solid #eee', paddingTop: 8 }}>
                  <div style={{ fontWeight: 600 }}>다음 급여 이후 가상 가정(아래 값을 매 급여기간 똑같이 반복합니다)</div>
                  <Checkbox checked={multiAssume} onChange={e => setMultiAssume(e.target.checked)}>
                    다음 10일 입금 가정을 확인했습니다(매월 10일 입금, 지연·변경 소식 없음).
                  </Checkbox>
                  <div>
                    <label htmlFor="multi-income">예상 새 용돈(원)</label>
                    <Input id="multi-income" inputMode="numeric" value={multiIncome} onChange={e => setMultiIncome(e.target.value)} />
                  </div>
                  <div>
                    <label htmlFor="multi-freserve">그 기간 일상 소비 유보(원)</label>
                    <Input id="multi-freserve" inputMode="numeric" value={multiFutureReserve} onChange={e => setMultiFutureReserve(e.target.value)} />
                  </div>
                  <div>
                    <label htmlFor="multi-contrib">구매에 보탤 금액(원)</label>
                    <Input id="multi-contrib" inputMode="numeric" value={multiContribution} onChange={e => setMultiContribution(e.target.value)} />
                    <div style={{ color: '#888' }}>0원 이상, 예상 새 용돈 − 일상 유보 이하. 0원이면 0을 직접 입력합니다.</div>
                  </div>
                  <div>
                    <label htmlFor="multi-last">마지막 가상 급여일(YYYY-MM-DD, 10일)</label>
                    <Input id="multi-last" value={multiLast} onChange={e => setMultiLast(e.target.value)} />
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Button type="primary" onClick={runMulti}>비교하기</Button>
                  <Button onClick={() => void loadMulti()}>다시 확인</Button>
                </div>
              </>
            )}
            {multiBasis?.status === 'hold' && (
              <Alert
                type="warning" showIcon message="계산 보류"
                description={<ul style={{ margin: 0, paddingLeft: 18 }}>{multiBasis.reasons.map(r => <li key={r.code + r.message}>{r.message}</li>)}</ul>}
              />
            )}
            {multiPlan?.status === 'hold' && (
              <Alert
                type="warning" showIcon message="비교 보류"
                description={<ul style={{ margin: 0, paddingLeft: 18 }}>{multiPlan.reasons.map(r => <li key={r.code + r.message}>{r.message}</li>)}</ul>}
              />
            )}
            {multiPlan?.status === 'ok' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {multiBasis?.status === 'ok' && (
                  <div data-testid="plan-basis" style={{ color: '#555' }}>
                    현재 재원 {fmt(multiBasis.basis)} — 새 배정 {fmt(multiBasis.allocated)} · 받은 이월 {fmt(multiBasis.carryIn)}
                    {multiBasis.correctionTotal !== 0 && ` · 과거 정정 반영 ${signedWon(multiBasis.correctionTotal)} · 이월에서 남은 유효 재원 ${fmt(multiBasis.effectiveCarryIn)}`}
                    {` · 이번 기간 순사용 ${fmt(multiBasis.netUsed)} · 유효 예산 잔여 ${fmt(multiBasis.budgetRemaining)}`}
                    {multiBasis.overrun > 0 && ` · 부족 ${fmt(multiBasis.overrun)}`}
                    {` · 확인한 실제 남은 용돈 ${fmt(multiBasis.actualRemaining)}`}
                  </div>
                )}
                <div>
                  비교 범위: 활성 목표 {eligibleGoals.length}개 중 {multiGoals.length}개 선택
                  {multiGoals.length === eligibleGoals.length ? '(전체 비교)' : '(일부 비교)'}
                </div>
                <div style={{ color: '#888' }}>세 대안은 서로 독립입니다. 결과와 잔액을 더하지 않습니다. 구매 결정·결제 승인·계좌잔액 보증이 아니며 아무것도 저장·예약되지 않습니다.</div>
                <div data-testid="plan-now" style={{ borderLeft: '3px solid #1677ff', paddingLeft: 8 }}>
                  <div style={{ fontWeight: 600 }}>지금 — 현재 확인 기준</div>
                  <div>이번 구매 몫 {fmt(multiPlan.current.share)} (확인 기준액 {fmt(multiPlan.current.basis)} − 추가 유보 {fmt(multiPlan.current.reserve)})</div>
                  {multiPlan.current.reserveShortfall > 0 && (
                    <div style={{ color: '#d4380d' }}>유보 부족 {fmt(multiPlan.current.reserveShortfall)}</div>
                  )}
                  {multiPlan.current.items.map(i => <div key={i.goal.id}>{i.goal.name}: {seqText(i)}</div>)}
                  <div>남는 구매 몫 {fmt(multiPlan.current.leftover)}</div>
                </div>
                {multiPlan.future.status === 'hold' && (
                  <Alert
                    type="warning" showIcon message="전망 보류"
                    description={<ul style={{ margin: 0, paddingLeft: 18 }}>{multiPlan.future.reasons.map(r => <li key={r.code + r.message}>{r.message}</li>)}</ul>}
                  />
                )}
                {multiPlan.future.status === 'zero' && (
                  <Alert type="info" showIcon message="계획에 쓸 재원 0원 — 현재 구매 몫과 미래 기여가 모두 0원이어서 날짜를 만들지 않습니다." />
                )}
                {multiPlan.future.status === 'ok' && (
                  <>
                    <div data-testid="plan-next" style={{ borderLeft: '3px solid #fa8c16', paddingLeft: 8 }}>
                      <div style={{ fontWeight: 600 }}>다음 급여 이후 — 계획 조건부 가상 전망 ({multiPlan.future.next.date})</div>
                      <div>지금 사지 않고 기다린 경우: 미사용 구매 몫 {fmt(multiPlan.future.next.startBalance)} + 기여 {fmt(multiPlan.future.next.contribution)} = 가능 재원 {fmt(multiPlan.future.next.available)}</div>
                      {multiPlan.future.next.items.map(i => (
                        <div key={i.goal.id}>
                          {i.goal.name}: {seqText(i)}
                          {i.status === 'funded' && ` (${JUDGMENT_LABELS[multiPlan.future.status === 'ok' ? multiPlan.future.next.judgments[i.goal.id] : 'none']})`}
                        </div>
                      ))}
                      <div>남는 금액 {fmt(multiPlan.future.next.leftover)}</div>
                    </div>
                    <div data-testid="plan-collect" style={{ borderLeft: '3px solid #fa8c16', paddingLeft: 8 }}>
                      <div style={{ fontWeight: 600 }}>모아서 구매 — 계획 조건부 가상 전망 (마지막 가상 급여일 {multiPlan.future.collect.lastPayday}까지)</div>
                      {multiPlan.future.collect.items.map(i => (
                        <div key={i.goal.id}>
                          {i.goal.name}: {i.fundedOn ? `${i.fundedOn} 충당 (${JUDGMENT_LABELS[i.judgment]})` : '기간 내 미충당(영구 불가는 아님)'}
                        </div>
                      ))}
                      {multiPlan.future.collect.allFundedOn
                        ? <div>전부 충당 {multiPlan.future.collect.allFundedOn} · 남는 금액 {fmt(multiPlan.future.collect.finalBalance)}</div>
                        : <div>기간 안에 선택 목표 전부는 충당되지 않음 · 마지막 시점 잔액 {fmt(multiPlan.future.collect.finalBalance)}</div>}
                      {multiPlan.future.collect.rows.map(r => (
                        <div key={r.date} style={{ color: '#555' }}>
                          {r.date}: 시작 {fmt(r.startBalance)} + 기여 {fmt(r.contribution)} − 충당 {fmt(r.funded.reduce((s, f) => s + f.price, 0))} = {fmt(r.endBalance)}
                          {r.funded.length > 0 && ` (${r.funded.map(f => f.goal.name).join(', ')})`}
                          {r.waitingFor && ` · 대기: ${r.waitingFor.goal.name} ${fmt(r.waitingFor.shortfall)} 부족`}
                        </div>
                      ))}
                    </div>
                    <div style={{ color: '#888' }}>입금·일상 유보·기여·이월 가정이 모두 지켜질 때의 가상값입니다. 희망일은 결과 비교에만 쓰며 순서나 돈을 바꾸지 않습니다.</div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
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
                {cmpResult.correctionTotal !== 0 && <div>과거 정정 반영 {signedWon(cmpResult.correctionTotal)}</div>}
                {cmpResult.correctionTotal !== 0 && <div>이월에서 남은 유효 재원 {fmt(cmpResult.effectiveCarryIn)}</div>}
                <div>이번 기간 순사용 {fmt(cmpResult.netUsed)}</div>
                <div>예산 잔여 {fmt(cmpResult.budgetRemaining)}</div>
                <div>확인한 실제 남은 용돈 {fmt(cmpResult.actualRemaining)}</div>
                {cmpResult.overrun > 0 && <div style={{ color: '#d4380d' }}>예산을 {fmt(cmpResult.overrun)} 초과해 사용했습니다(부족 {fmt(cmpResult.overrun)}).</div>}
                <div style={{ color: '#888' }}>예산 잔여와 확인한 금액 중 작은 값을 기준으로 한 비교이며 구매 결정이 아닙니다. 아무것도 저장·예약되지 않습니다.</div>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
