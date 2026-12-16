import { useEffect, useRef, useState } from 'react';
import { TodayInput } from '../TodayInput';
import { Alert, Button, Checkbox, Form, InputNumber, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { CopyPlus, Info, PlusCircle, Zap } from 'lucide-react';
import { getBudgetPeriods, createBudgetPeriod, deleteBudgetPeriod, closeBudgetPeriod, getCategories, addAllocation, updateAllocation, deleteAllocation, rolloverBudgetPeriod } from '../../api';
import { ApiError } from '../../api/client';
import type { ApiBudgetPeriod, ApiCategory } from '../../api/types';

const { Text } = Typography;
function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const STATUS_MAP: Record<string, { label: string; color: string }> = {
  open:    { label: '진행중', color: 'green'   },
  pending: { label: '예정',   color: 'blue'    },
  closed:  { label: '종료',   color: 'default' },
};

const POLICY_LABELS: Record<string, string> = {
  spendable:  '일반',
  protected:  '보호',
  carryover:  '이월',
};

const HELP = '예산 기간은 급여일 기준으로 설정합니다.\n• 시작일~종료일: 예) 12-10 ~ 01-09\n• 카테고리 배분: 각 지출 항목의 월 한도\n• 보호: 반드시 집행되는 고정 지출 (통신비 등)\n• 이월: 남은 금액이 다음 기간으로 넘어가는 항목';

interface AllocationInput {
  category_id: number;
  allocated: number;
  protection_policy: string;
}

function getSalaryPeriod(): { start: string; end: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const startMonth = day >= 10 ? month : month - 1;
  const startYear = startMonth < 0 ? year - 1 : year;
  const adjStartMonth = ((startMonth % 12) + 12) % 12;
  const endMonth = adjStartMonth + 1;
  const endYear = endMonth > 11 ? startYear + 1 : startYear;
  const adjEndMonth = endMonth % 12;
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    start: `${startYear}-${pad(adjStartMonth + 1)}-10`,
    end:   `${endYear}-${pad(adjEndMonth + 1)}-09`,
  };
}

interface RollRow {
  category_id: number;
  allocated: number;
  protection_policy: string;
  carry: number;      // 서버가 확정 때 계산할 받은 이월액(미리보기)
  locked: boolean;    // 이월할 잔액이 있어 빼거나 정책을 바꿀 수 없는 분류
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** 급여 주기: 10일 ~ 다음 달 9일. start는 YYYY-MM-DD. */
function cycleEnd(start: string): string {
  const y = Number(start.slice(0, 4));
  const m = Number(start.slice(5, 7));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-09`;
}
function errorDetail(e: unknown): string {
  if (e instanceof ApiError) {
    try {
      const d = JSON.parse(e.message)?.detail;
      if (typeof d === 'string') return d;
    } catch { /* 본문이 JSON이 아니면 그대로 */ }
  }
  return e instanceof Error ? e.message : '저장하지 못했습니다.';
}
const isLinked = (p: ApiBudgetPeriod) => !!(p.rollover_source_id || p.rollover_next_period_id);

export function BudgetPeriodsManager({ onChanged }: { onChanged?: () => void }) {
  const [periods, setPeriods] = useState<ApiBudgetPeriod[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [detailPeriod, setDetailPeriod] = useState<ApiBudgetPeriod | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [allocations, setAllocations] = useState<AllocationInput[]>([]);
  const [showAllocations, setShowAllocations] = useState(false);
  const [form] = Form.useForm<{ start_date: string; end_date: string }>();
  // 마감하고 다음 급여 예산 만들기
  const [rollSource, setRollSource] = useState<ApiBudgetPeriod | null>(null);
  const [rollRows, setRollRows] = useState<RollRow[]>([]);
  const [rollError, setRollError] = useState<string | null>(null);
  const [rollSubmitting, setRollSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const loadSeq = useRef(0);

  // allocation editing state inside detail modal
  const [editAlloc, setEditAlloc] = useState<{ id: number; allocated: number; protection_policy: string } | null>(null);
  const [addAllocOpen, setAddAllocOpen] = useState(false);
  const [addAllocForm] = Form.useForm<AllocationInput>();

  /** 목록을 다시 읽는다. 실패해도 던지지 않고 false를 돌려준다(저장 결과와 분리해 알리기 위함). */
  async function load(): Promise<boolean> {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [ps, cats] = await Promise.all([getBudgetPeriods(), getCategories()]);
      if (seq !== loadSeq.current) return true;   // 더 새 요청이 있으면 오래된 응답은 버린다
      setPeriods(ps);
      setCategories(cats);
      return true;
    } catch {
      return false;
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  // Sync detailPeriod when periods reload
  useEffect(() => {
    if (detailPeriod) {
      const refreshed = periods.find(p => p.id === detailPeriod.id);
      if (refreshed) setDetailPeriod(refreshed);
    }
  }, [periods]);

  function loadPreviousPeriod() {
    if (periods.length === 0) return;
    const sorted = [...periods].sort((a, b) => b.start_date.localeCompare(a.start_date));
    const prev = sorted[0];
    setAllocations(prev.allocations.map(a => ({
      category_id: a.category_id,
      allocated: a.allocated,
      protection_policy: a.protection_policy,
    })));
    setShowAllocations(true);
  }

  function openRollover(src: ApiBudgetPeriod) {
    setRollRows(src.allocations.map(a => {
      const carry = a.protection_policy === 'carryover' && a.remaining > 0 ? a.remaining : 0;
      return { category_id: a.category_id, allocated: a.allocated, protection_policy: a.protection_policy, carry, locked: carry > 0 };
    }));
    setRollError(null);
    setRollSource(src);
  }
  function updateRoll(idx: number, patch: Partial<RollRow>) {
    setRollRows(rows => rows.map((r, i) => i === idx ? { ...r, ...patch } : r));
  }

  async function handleRollover() {
    if (!rollSource) return;
    const start = addDays(rollSource.end_date, 1);
    setRollSubmitting(true);
    setRollError(null);
    try {
      await rolloverBudgetPeriod(rollSource.id, {
        start_date: start,
        end_date: cycleEnd(start),
        allocations: rollRows.map(r => ({
          category_id: r.category_id, allocated: r.allocated,
          protection_policy: r.protection_policy, expected_carry_in: r.carry,
        })),
      });
    } catch (e) {
      // 저장 실패: 입력을 그대로 두고 사유를 보여준다. 목록·알림은 갱신하지 않는다.
      setRollError(errorDetail(e));
      setRollSubmitting(false);
      return;
    }
    setRollSubmitting(false);
    setRollSource(null);
    setNotice(null);
    // 저장은 끝났다. 새로 읽기 실패는 별도로 알리고 저장을 다시 보내지 않는다.
    if (!(await load())) setNotice('저장은 완료되었지만 목록을 새로 읽지 못했습니다. 화면을 새로고침해 확인하세요. 저장을 다시 보내지는 않았습니다.');
    onChanged?.();
  }

  function addRow() { setAllocations(prev => [...prev, { category_id: 0, allocated: 0, protection_policy: 'spendable' }]); }
  function updateRow(idx: number, field: keyof AllocationInput, value: number | string) {
    setAllocations(prev => prev.map((a, i) => i === idx ? { ...a, [field]: value } : a));
  }
  function removeRow(idx: number) { setAllocations(prev => prev.filter((_, i) => i !== idx)); }

  async function handleCreate(values: { start_date: string; end_date: string }) {
    setSubmitting(true);
    try {
      await createBudgetPeriod({
        start_date: values.start_date,
        end_date: values.end_date,
        allocations: allocations.filter(a => a.category_id > 0 && a.allocated > 0),
      });
      setCreateOpen(false);
      form.resetFields();
      setAllocations([]);
      setShowAllocations(false);
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleAddAlloc(values: AllocationInput) {
    if (!detailPeriod) return;
    setSubmitting(true);
    try {
      await addAllocation(detailPeriod.id, {
        category_id: values.category_id,
        allocated: values.allocated,
        protection_policy: values.protection_policy ?? 'spendable',
      });
      setAddAllocOpen(false);
      addAllocForm.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleUpdateAlloc() {
    if (!editAlloc) return;
    setSubmitting(true);
    try {
      await updateAllocation(editAlloc.id, { allocated: editAlloc.allocated, protection_policy: editAlloc.protection_policy });
      setEditAlloc(null);
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleDeletePeriod(periodId: number) {
    await deleteBudgetPeriod(periodId);
    await load();
    onChanged?.();
  }

  async function handleClosePeriod(periodId: number) {
    await closeBudgetPeriod(periodId);
    await load();
    onChanged?.();
  }

  async function handleDeleteAlloc(allocId: number) {
    await deleteAllocation(allocId);
    await load();
    onChanged?.();
  }

  const categoryMap = new Map(categories.map(c => [c.id, c.name]));

  const periodColumns = [
    { title: '시작', dataIndex: 'start_date', key: 'start_date' },
    { title: '종료', dataIndex: 'end_date', key: 'end_date' },
    {
      title: '상태', dataIndex: 'status', key: 'status',
      render: (v: string) => { const s = STATUS_MAP[v] ?? { label: v, color: 'default' }; return <Tag color={s.color}>{s.label}</Tag>; },
    },
    { title: '배분 수', dataIndex: 'allocations', key: 'alloc_count', render: (a: unknown[]) => `${a.length}개` },
    {
      title: '이월 연결', key: 'rollover',
      render: (_: unknown, record: ApiBudgetPeriod) => (
        <span style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
          {record.rollover_next_period_id ? <Tag color="blue">다음 기간 연결됨</Tag> : null}
          {record.rollover_source_id ? <Tag color="purple">이월 받음</Tag> : null}
          {record.rollover_eligible ? (
            <Button size="small" type="primary" onClick={() => openRollover(record)}>마감하고 다음 급여 예산 만들기</Button>
          ) : (!isLinked(record) && record.status === 'closed' && record.rollover_reason) ? (
            <Text type="secondary" style={{ fontSize: 12 }}>{record.rollover_reason}</Text>
          ) : null}
        </span>
      ),
    },
    {
      title: '', key: 'detail',
      render: (_: unknown, record: ApiBudgetPeriod) => (
        <span style={{ display: 'flex', gap: 6 }}>
          <Button size="small" onClick={() => setDetailPeriod(record)}>상세 / 편집</Button>
          {record.status !== 'closed' && (
            <Popconfirm
              title="예산 기간을 마감합니까? 이월 항목의 carry_out이 기록됩니다."
              onConfirm={() => handleClosePeriod(record.id)}
              okText="마감"
              cancelText="취소"
            >
              <Button size="small">마감</Button>
            </Popconfirm>
          )}
          <Popconfirm
            title="예산 기간을 삭제하시겠습니까? 모든 배분이 함께 삭제됩니다."
            onConfirm={() => handleDeletePeriod(record.id)}
            okText="삭제"
            cancelText="취소"
            okButtonProps={{ danger: true }}
          >
            <Button size="small" danger disabled={isLinked(record)}>삭제</Button>
          </Popconfirm>
        </span>
      ),
    },
  ];

  const allocColumns = [
    { title: '카테고리', dataIndex: 'category_id', key: 'category_id', render: (v: number) => categoryMap.get(v) ?? `#${v}` },
    { title: '새 배정', dataIndex: 'allocated', key: 'allocated', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '받은 이월', dataIndex: 'carry_in', key: 'carry_in', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '합계 예산', dataIndex: 'total_budget', key: 'total_budget', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '순사용 (환불 반영)', dataIndex: 'recognized_expense', key: 'recognized_expense', align: 'right' as const, render: (v: number) => <Text style={{ color: v < 0 ? '#2563eb' : undefined }}>{v < 0 ? `-${fmt(-v)}` : fmt(v)}</Text> },
    {
      title: '남은 예산', dataIndex: 'remaining', key: 'remaining', align: 'right' as const,
      render: (v: number) => <Text style={{ color: v === 0 ? '#dc2626' : undefined }}>{fmt(v)}</Text>,
    },
    {
      title: '정책', dataIndex: 'protection_policy', key: 'protection_policy',
      render: (v: string) => POLICY_LABELS[v] ?? v,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: { id: number; allocated: number; protection_policy: string }) => (
        <span style={{ display: 'flex', gap: 6 }}>
          <Button size="small" disabled={!!detailPeriod?.rollover_next_period_id} onClick={() => setEditAlloc({ id: record.id, allocated: record.allocated, protection_policy: record.protection_policy })}>편집</Button>
          <Button size="small" danger disabled={!!detailPeriod && isLinked(detailPeriod)} onClick={() => handleDeleteAlloc(record.id)}>삭제</Button>
        </span>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{HELP}</span>}>
          <span style={{ color: '#6b7280', fontSize: 12, cursor: 'help', display: 'flex', alignItems: 'center', gap: 4 }}>
            <Info size={13} /> 도움말
          </span>
        </Tooltip>
        <span style={{ display: 'flex', gap: 8 }}>
          <Button icon={<Zap size={14} />} onClick={() => { const { start, end } = getSalaryPeriod(); form.setFieldsValue({ start_date: start, end_date: end }); setAllocations([]); setCreateOpen(true); }}>
            이번 급여 기간 자동
          </Button>
          <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setAllocations([]); setCreateOpen(true); }}>
            직접 추가
          </Button>
        </span>
      </div>

      {notice && <Alert type="warning" showIcon message={notice} style={{ marginBottom: 12 }} />}
      <Table size="small" loading={loading} dataSource={periods.map(p => ({ ...p, key: p.id }))} columns={periodColumns} pagination={false} />

      {/* Create modal */}
      <Modal open={createOpen} title="예산 기간 추가" onCancel={() => setCreateOpen(false)} onOk={() => form.submit()} okText="추가" cancelText="취소" confirmLoading={submitting} width={560}>
        <Form form={form} layout="vertical" onFinish={handleCreate}>
          <Form.Item name="start_date" label="시작일 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <TodayInput />
          </Form.Item>
          <Form.Item name="end_date" label="종료일 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <TodayInput />
          </Form.Item>
        </Form>
        <div style={{ marginTop: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <Checkbox checked={showAllocations} onChange={e => setShowAllocations(e.target.checked)}>
              <Text strong>고정지출 반영</Text>
            </Checkbox>
            {showAllocations && (
              <span style={{ display: 'flex', gap: 6 }}>
                <Button size="small" icon={<CopyPlus size={12} />} onClick={loadPreviousPeriod} disabled={periods.length === 0}>
                  이전 기간 불러오기
                </Button>
                <Button size="small" onClick={addRow}>+ 추가</Button>
              </span>
            )}
          </div>
          {showAllocations && allocations.map((a, idx) => (
            <div key={idx} style={{ display: 'flex', gap: 8, marginBottom: 8, alignItems: 'center' }}>
              <Select style={{ flex: 2 }} placeholder="카테고리" value={a.category_id || undefined} onChange={v => updateRow(idx, 'category_id', v)}>
                {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
              </Select>
              <InputNumber style={{ flex: 1 }} placeholder="예산 (원)" min={0} value={a.allocated} onChange={v => updateRow(idx, 'allocated', v ?? 0)} />
              <Select style={{ width: 80 }} value={a.protection_policy} onChange={v => updateRow(idx, 'protection_policy', v)}>
                <Select.Option value="spendable">일반</Select.Option>
                <Select.Option value="protected">보호</Select.Option>
                <Select.Option value="carryover">이월</Select.Option>
              </Select>
              <Button size="small" danger onClick={() => removeRow(idx)}>✕</Button>
            </div>
          ))}
        </div>
      </Modal>

      {/* Close + create next salary budget */}
      <Modal
        open={rollSource !== null}
        title="마감하고 다음 급여 예산 만들기"
        onCancel={() => setRollSource(null)}
        onOk={handleRollover}
        okText="확정하고 다음 기간 만들기"
        cancelText="취소"
        confirmLoading={rollSubmitting}
        okButtonProps={{ disabled: rollRows.some(r => !r.category_id) }}
        width={640}
        destroyOnClose
      >
        {rollSource && (() => {
          const start = addDays(rollSource.end_date, 1);
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <Text strong>{`다음 급여 기간: ${start} ~ ${cycleEnd(start)}`}</Text>
              <Text type="secondary" style={{ fontSize: 12 }}>
                이월 정책 분류의 양수 잔액만 같은 분류의 ‘받은 이월’로 넘어갑니다. 일반·보호 분류와 초과액은 넘어가지 않으며, 거래·계좌 잔액·카드 채무는 바뀌지 않습니다.
              </Text>
              {rollRows.map((r, idx) => (
                <div key={idx} data-rollover-row style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', borderBottom: '1px solid #f0f0f0', paddingBottom: 8 }}>
                  {r.category_id && categoryMap.has(r.category_id) ? (
                    <Text strong style={{ minWidth: 70 }}>{categoryMap.get(r.category_id)}</Text>
                  ) : (
                    <Select style={{ width: 130 }} placeholder="카테고리" value={r.category_id || undefined}
                      onChange={v => updateRoll(idx, { category_id: v })}>
                      {categories.filter(c => !rollRows.some(x => x.category_id === c.id)).map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
                    </Select>
                  )}
                  <span style={{ fontSize: 12, color: '#6b7280' }}>새 배정</span>
                  <InputNumber aria-label={`새 배정 ${categoryMap.get(r.category_id) ?? ''}`} min={0} value={r.allocated} style={{ width: 130 }}
                    onChange={v => updateRoll(idx, { allocated: v ?? 0 })} />
                  <Select style={{ width: 80 }} value={r.protection_policy} disabled={r.locked} onChange={v => updateRoll(idx, { protection_policy: v })}>
                    <Select.Option value="spendable">일반</Select.Option>
                    <Select.Option value="protected">보호</Select.Option>
                    <Select.Option value="carryover">이월</Select.Option>
                  </Select>
                  <Text>{`받은 이월 ${fmt(r.carry)}`}</Text>
                  <Text strong>{`합계 ${fmt(r.allocated + r.carry)}`}</Text>
                  <Button size="small" danger aria-label="제거" disabled={r.locked}
                    title={r.locked ? '이월할 잔액이 있어 뺄 수 없습니다' : undefined}
                    onClick={() => setRollRows(rows => rows.filter((_, i) => i !== idx))}>✕</Button>
                </div>
              ))}
              <Button size="small" onClick={() => setRollRows(rows => [...rows, { category_id: 0, allocated: 0, protection_policy: 'spendable', carry: 0, locked: false }])}>+ 분류 추가</Button>
              {rollError && <Alert type="error" showIcon message={rollError} />}
            </div>
          );
        })()}
      </Modal>

      {/* Detail / edit modal */}
      <Modal
        open={detailPeriod !== null}
        title={detailPeriod ? `${detailPeriod.start_date} ~ ${detailPeriod.end_date}` : ''}
        onCancel={() => setDetailPeriod(null)}
        footer={null}
        width={640}
      >
        {detailPeriod && (
          <>
            {isLinked(detailPeriod) && (
              <Alert type="info" showIcon style={{ marginBottom: 10 }}
                message={detailPeriod.rollover_next_period_id
                  ? '이월을 확정한 기간입니다. 보낸 이월 기록이 있어 배정 수정·삭제가 잠겨 있습니다.'
                  : '이전 기간에서 이월을 받은 기간입니다. 받은 이월은 새 배정과 따로 표시되며 직접 고칠 수 없습니다.'} />
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
              <Button size="small" icon={<PlusCircle size={12} />} onClick={() => { addAllocForm.resetFields(); setAddAllocOpen(true); }}>배분 추가</Button>
            </div>
            <Table
              size="small"
              pagination={false}
              dataSource={detailPeriod.allocations.map(a => ({ ...a, key: a.id }))}
              columns={allocColumns}
              scroll={{ x: 'max-content' }}
            />
          </>
        )}
      </Modal>

      {/* Add allocation modal */}
      <Modal open={addAllocOpen} title="배분 추가" onCancel={() => setAddAllocOpen(false)} onOk={() => addAllocForm.submit()} okText="추가" cancelText="취소" confirmLoading={submitting}>
        <Form form={addAllocForm} layout="vertical" onFinish={handleAddAlloc}>
          <Form.Item name="category_id" label="카테고리" rules={[{ required: true }]}>
            <Select placeholder="카테고리 선택">
              {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="allocated" label="예산 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="protection_policy" label="정책" initialValue="spendable">
            <Select>
              <Select.Option value="spendable">일반</Select.Option>
              <Select.Option value="protected">보호</Select.Option>
              <Select.Option value="carryover">이월</Select.Option>
            </Select>
          </Form.Item>
        </Form>
      </Modal>

      {/* Edit allocation modal */}
      <Modal
        open={editAlloc !== null}
        title="배분 편집"
        onCancel={() => setEditAlloc(null)}
        onOk={handleUpdateAlloc}
        okText="저장"
        cancelText="취소"
        confirmLoading={submitting}
      >
        {editAlloc && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 4 }}>예산 (원)</div>
              <InputNumber style={{ width: '100%' }} min={0} value={editAlloc.allocated} onChange={v => setEditAlloc(e => e ? { ...e, allocated: v ?? 0 } : null)} />
            </div>
            <div>
              <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 4 }}>정책</div>
              <Select style={{ width: '100%' }} value={editAlloc.protection_policy} onChange={v => setEditAlloc(e => e ? { ...e, protection_policy: v } : null)}>
                <Select.Option value="spendable">일반</Select.Option>
                <Select.Option value="protected">보호</Select.Option>
                <Select.Option value="carryover">이월</Select.Option>
              </Select>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
