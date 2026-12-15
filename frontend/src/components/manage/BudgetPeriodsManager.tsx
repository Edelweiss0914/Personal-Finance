import { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Select, Table, Tag, Typography } from 'antd';
import { PlusCircle, Zap } from 'lucide-react';

function getSalaryPeriod(): { start: string; end: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth(); // 0-based
  const day = now.getDate();
  // If before the 10th, period started last month's 10th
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
import { getBudgetPeriods, createBudgetPeriod, getCategories } from '../../api';
import type { ApiBudgetPeriod, ApiCategory } from '../../api/types';

const { Text } = Typography;
function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const STATUS_MAP: Record<string, { label: string; color: string }> = {
  open:   { label: '진행중', color: 'green'  },
  closed: { label: '종료',   color: 'default' },
};

interface AllocationInput {
  category_id: number;
  allocated: number;
  protection_policy: string;
}

export function BudgetPeriodsManager({ onChanged }: { onChanged?: () => void }) {
  const [periods, setPeriods] = useState<ApiBudgetPeriod[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [detailPeriod, setDetailPeriod] = useState<ApiBudgetPeriod | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [allocations, setAllocations] = useState<AllocationInput[]>([]);
  const [form] = Form.useForm<{ start_date: string; end_date: string }>();

  async function load() {
    setLoading(true);
    try {
      const [ps, cats] = await Promise.all([getBudgetPeriods(), getCategories()]);
      setPeriods(ps);
      setCategories(cats.filter((c: ApiCategory) => c.kind === 'expense'));
    } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function addAllocation() {
    setAllocations(prev => [...prev, { category_id: 0, allocated: 0, protection_policy: 'spendable' }]);
  }

  function updateAlloc(idx: number, field: keyof AllocationInput, value: number | string) {
    setAllocations(prev => prev.map((a, i) => i === idx ? { ...a, [field]: value } : a));
  }

  function removeAlloc(idx: number) {
    setAllocations(prev => prev.filter((_, i) => i !== idx));
  }

  async function handleSubmit(values: { start_date: string; end_date: string }) {
    setSubmitting(true);
    try {
      await createBudgetPeriod({
        start_date: values.start_date,
        end_date: values.end_date,
        allocations: allocations.filter(a => a.category_id > 0 && a.allocated > 0),
      });
      setModalOpen(false);
      form.resetFields();
      setAllocations([]);
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  const categoryMap = new Map(categories.map(c => [c.id, c.name]));

  const columns = [
    { title: '시작', dataIndex: 'start_date', key: 'start_date' },
    { title: '종료', dataIndex: 'end_date', key: 'end_date' },
    {
      title: '상태', dataIndex: 'status', key: 'status',
      render: (v: string) => { const s = STATUS_MAP[v] ?? { label: v, color: 'default' }; return <Tag color={s.color}>{s.label}</Tag>; },
    },
    {
      title: '배분 수', dataIndex: 'allocations', key: 'alloc_count',
      render: (a: unknown[]) => `${a.length}개`,
    },
    {
      title: '', key: 'detail',
      render: (_: unknown, record: ApiBudgetPeriod) => (
        <Button size="small" onClick={() => setDetailPeriod(record)}>상세</Button>
      ),
    },
  ];

  const allocColumns = [
    { title: '카테고리', dataIndex: 'category_id', key: 'category_id', render: (v: number) => categoryMap.get(v) ?? `#${v}` },
    { title: '예산', dataIndex: 'total_budget', key: 'total_budget', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '소비', dataIndex: 'recognized_expense', key: 'recognized_expense', align: 'right' as const, render: (v: number) => fmt(v) },
    {
      title: '남은 예산', dataIndex: 'remaining', key: 'remaining', align: 'right' as const,
      render: (v: number) => <Text style={{ color: v === 0 ? '#dc2626' : undefined }}>{fmt(v)}</Text>,
    },
    {
      title: '초과', dataIndex: 'overrun', key: 'overrun', align: 'right' as const,
      render: (v: number) => v > 0 ? <Text style={{ color: '#dc2626' }}>{fmt(v)}</Text> : <Text type="secondary">-</Text>,
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginBottom: 12 }}>
        <Button
          icon={<Zap size={14} />}
          onClick={() => {
            const { start, end } = getSalaryPeriod();
            form.setFieldsValue({ start_date: start, end_date: end });
            setAllocations([]);
            setModalOpen(true);
          }}
        >
          이번 급여 기간 자동
        </Button>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setAllocations([]); setModalOpen(true); }}>
          직접 추가
        </Button>
      </div>
      <Table size="small" loading={loading} dataSource={periods.map(p => ({ ...p, key: p.id }))} columns={columns} pagination={false} />

      {/* Create modal */}
      <Modal
        open={modalOpen}
        title="예산 기간 추가"
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText="추가"
        cancelText="취소"
        confirmLoading={submitting}
        width={560}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="start_date" label="시작일 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <Input placeholder="2027-01-01" />
          </Form.Item>
          <Form.Item name="end_date" label="종료일 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <Input placeholder="2027-01-31" />
          </Form.Item>
        </Form>

        <div style={{ marginTop: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
            <Text strong>카테고리 배분</Text>
            <Button size="small" onClick={addAllocation}>+ 추가</Button>
          </div>
          {allocations.map((a, idx) => (
            <div key={idx} style={{ display: 'flex', gap: 8, marginBottom: 8, alignItems: 'center' }}>
              <Select
                style={{ flex: 2 }}
                placeholder="카테고리"
                value={a.category_id || undefined}
                onChange={v => updateAlloc(idx, 'category_id', v)}
              >
                {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
              </Select>
              <InputNumber
                style={{ flex: 1 }}
                placeholder="예산 (원)"
                min={0}
                value={a.allocated}
                onChange={v => updateAlloc(idx, 'allocated', v ?? 0)}
              />
              <Select
                style={{ width: 90 }}
                value={a.protection_policy}
                onChange={v => updateAlloc(idx, 'protection_policy', v)}
              >
                <Select.Option value="spendable">일반</Select.Option>
                <Select.Option value="protect">보호</Select.Option>
                <Select.Option value="carry">이월</Select.Option>
              </Select>
              <Button size="small" danger onClick={() => removeAlloc(idx)}>✕</Button>
            </div>
          ))}
        </div>
      </Modal>

      {/* Detail modal */}
      <Modal
        open={detailPeriod !== null}
        title={detailPeriod ? `${detailPeriod.start_date} ~ ${detailPeriod.end_date}` : ''}
        onCancel={() => setDetailPeriod(null)}
        footer={null}
        width={600}
      >
        {detailPeriod && (
          <Table
            size="small"
            pagination={false}
            dataSource={detailPeriod.allocations.map(a => ({ ...a, key: a.id }))}
            columns={allocColumns}
          />
        )}
      </Modal>
    </div>
  );
}
