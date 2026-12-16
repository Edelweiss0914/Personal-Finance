import { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getSubscriptions, createSubscription, updateSubscription } from '../../api';
import type { ApiSubscription } from '../../api/types';

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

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

  async function load() {
    setLoading(true);
    try { setSubs(await getSubscriptions()); } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setModalOpen(true); }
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
    setModalOpen(true);
  }

  async function handleSubmit(values: Record<string, unknown>) {
    setSubmitting(true);
    try {
      if (editTarget) {
        await updateSubscription(editTarget.id, {
          expected_amount: values.expected_amount as number,
          next_due: (values.next_due as string) || undefined,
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
    </div>
  );
}
