import { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getPurchaseGoals, createPurchaseGoal, updatePurchaseGoal } from '../../api';
import type { ApiPurchaseGoal } from '../../api/types';

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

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

  async function load() {
    setLoading(true);
    try { setGoals(await getPurchaseGoals()); } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setModalOpen(true); }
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
    setModalOpen(true);
  }

  async function handleSubmit(values: Record<string, unknown>) {
    setSubmitting(true);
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
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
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
        <Button size="small" onClick={() => openEdit(record)}>편집</Button>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>목표 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={goals.map(g => ({ ...g, key: g.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title={editTarget ? '구매 목표 편집' : '구매 목표 추가'}
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="name" label="항목명" rules={[{ required: true }]}>
            <Input placeholder="MX Master 4" />
          </Form.Item>
          <Form.Item name="price" label="예상 가격 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="priority" label="우선순위 (높을수록 우선)" initialValue={0}>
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
    </div>
  );
}
