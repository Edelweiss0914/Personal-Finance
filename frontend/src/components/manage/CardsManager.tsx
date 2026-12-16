import { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getCards, createCard, getAccounts } from '../../api';
import type { ApiCard, ApiAccount, CardCreate } from '../../api/types';

export function CardsManager({ onChanged }: { onChanged?: () => void }) {
  const [cards, setCards] = useState<ApiCard[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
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
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setModalOpen(true); }}>카드 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={cards.map(c => ({ ...c, key: c.id }))} columns={columns} pagination={false} />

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
