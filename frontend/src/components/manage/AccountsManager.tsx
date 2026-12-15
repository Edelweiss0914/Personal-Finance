import { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';

const HELP = '계좌를 먼저 등록해야 거래를 입력할 수 있습니다.\n• 개설일: 실제 개설일 or 잔액 추적 시작일\n• 초기 잔액: 추적 시작 시점의 잔액\n• 카드 계좌: 신용카드 (카드결제 거래에 사용)\n• 비활성화: 삭제 대신 숨김 처리';
import { getAccounts, createAccount, updateAccount } from '../../api';
import type { ApiAccount, AccountCreate } from '../../api/types';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const KIND_LABELS: Record<string, string> = {
  checking: '입출금',
  savings: '저축',
  card: '카드',
  other: '기타',
};

export function AccountsManager({ onChanged }: { onChanged?: () => void }) {
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiAccount | null>(null);
  const [form] = Form.useForm<AccountCreate & { name: string }>();
  const [submitting, setSubmitting] = useState(false);

  async function load() {
    setLoading(true);
    try { setAccounts(await getAccounts()); } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setModalOpen(true); }
  function openEdit(a: ApiAccount) {
    setEditTarget(a);
    form.setFieldsValue({ name: a.name, kind: a.kind, opening_date: a.opening_date, opening_balance: a.opening_balance, note: a.note ?? '' });
    setModalOpen(true);
  }

  async function handleSubmit(values: AccountCreate) {
    setSubmitting(true);
    try {
      if (editTarget) {
        await updateAccount(editTarget.id, { name: values.name, note: values.note, opening_balance: values.opening_balance });
      } else {
        await createAccount(values);
      }
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDeactivate(a: ApiAccount) {
    await updateAccount(a.id, { active: false });
    await load();
    onChanged?.();
  }

  const columns = [
    { title: '계좌명', dataIndex: 'name', key: 'name', render: (v: string) => <Text strong>{v}</Text> },
    { title: '종류', dataIndex: 'kind', key: 'kind', render: (v: string) => <Tag>{KIND_LABELS[v] ?? v}</Tag> },
    { title: '잔액', dataIndex: 'balance', key: 'balance', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '개설일', dataIndex: 'opening_date', key: 'opening_date' },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiAccount) => (
        <span style={{ display: 'flex', gap: 8 }}>
          <Button size="small" onClick={() => openEdit(record)}>편집</Button>
          <Button size="small" danger onClick={() => handleDeactivate(record)}>비활성화</Button>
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
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>계좌 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={accounts.map(a => ({ ...a, key: a.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title={editTarget ? '계좌 편집' : '계좌 추가'}
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="name" label="계좌명" rules={[{ required: true }]}>
            <Input placeholder="국민은행 입출금" />
          </Form.Item>
          {!editTarget && (
            <>
              <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
                <Select>
                  <Select.Option value="checking">입출금</Select.Option>
                  <Select.Option value="savings">저축</Select.Option>
                  <Select.Option value="card">카드</Select.Option>
                  <Select.Option value="other">기타</Select.Option>
                </Select>
              </Form.Item>
              <Form.Item name="opening_date" label="개설일 (YYYY-MM-DD)" rules={[{ required: true }]}>
                <Input placeholder="2026-01-01" />
              </Form.Item>
            </>
          )}
          <Form.Item name="opening_balance" label="초기 잔액 (원)" initialValue={0}>
            <InputNumber style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="note" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
