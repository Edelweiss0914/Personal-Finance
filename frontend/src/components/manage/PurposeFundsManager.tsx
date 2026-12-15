import { useEffect, useState } from 'react';
import { Button, Checkbox, Form, Input, InputNumber, Modal, Select, Table, Tag, Typography } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getPurposeFunds, createPurposeFund, updatePurposeFund, deletePurposeFund, getAccounts } from '../../api';
import type { ApiPurposeFund, ApiAccount, PurposeFundCreate } from '../../api/types';

const { Text } = Typography;
function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

export function PurposeFundsManager({ onChanged }: { onChanged?: () => void }) {
  const [funds, setFunds] = useState<ApiPurposeFund[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiPurposeFund | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<PurposeFundCreate>();

  async function load() {
    setLoading(true);
    try {
      const [fs, as] = await Promise.all([getPurposeFunds(), getAccounts()]);
      setFunds(fs);
      setAccounts(as.filter((a: ApiAccount) => a.active));
    } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setModalOpen(true); }
  function openEdit(pf: ApiPurposeFund) {
    setEditTarget(pf);
    form.setFieldsValue({ account_id: pf.account_id, purpose: pf.purpose, is_protected: pf.is_protected, amount: pf.amount });
    setModalOpen(true);
  }

  async function handleSubmit(values: PurposeFundCreate) {
    setSubmitting(true);
    try {
      if (editTarget) {
        await updatePurposeFund(editTarget.id, { purpose: values.purpose, is_protected: values.is_protected, amount: values.amount });
      } else {
        await createPurposeFund(values);
      }
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleDelete(id: number) {
    await deletePurposeFund(id);
    await load();
    onChanged?.();
  }

  const accountMap = new Map(accounts.map(a => [a.id, a.name]));

  const columns = [
    { title: '목적', dataIndex: 'purpose', key: 'purpose' },
    { title: '계좌', dataIndex: 'account_id', key: 'account_id', render: (v: number) => accountMap.get(v) ?? `#${v}` },
    { title: '금액', dataIndex: 'amount', key: 'amount', align: 'right' as const, render: (v: number) => fmt(v) },
    {
      title: '보호', dataIndex: 'is_protected', key: 'is_protected',
      render: (v: boolean) => v ? <Tag color="blue">보호</Tag> : <Text type="secondary">-</Text>,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiPurposeFund) => (
        <span style={{ display: 'flex', gap: 8 }}>
          <Button size="small" onClick={() => openEdit(record)}>편집</Button>
          <Button size="small" danger onClick={() => handleDelete(record.id)}>삭제</Button>
        </span>
      ),
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>목적자금 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={funds.map(f => ({ ...f, key: f.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title={editTarget ? '목적자금 편집' : '목적자금 추가'}
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          {!editTarget && (
            <Form.Item name="account_id" label="계좌" rules={[{ required: true }]}>
              <Select placeholder="계좌 선택">
                {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
              </Select>
            </Form.Item>
          )}
          <Form.Item name="purpose" label="목적" rules={[{ required: true }]}>
            <Input placeholder="비상금" />
          </Form.Item>
          <Form.Item name="amount" label="금액 (원)" rules={[{ required: true }]} initialValue={0}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="is_protected" valuePropName="checked" initialValue={false}>
            <Checkbox>보호 자금 (여유 계산에서 차감)</Checkbox>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
