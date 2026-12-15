import { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';

const HELP = '거래 종류별 계좌 선택 방법:\n• 수입: 입금받는 계좌 1개\n• 지출: 출금되는 계좌 1개 (카드 없이 직접 지출)\n• 이체: 출금 계좌 → 입금 계좌 (내 계좌 간 이동)\n• 카드결제: 현금 출금 계좌 + 카드 계좌 (청구서 결제 시)';
import { getTransactions, createTransaction, getAccounts, getCategories } from '../../api';
import type { ApiTransaction, ApiAccount, ApiCategory, TransactionCreate } from '../../api/types';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const KIND_LABELS: Record<string, { label: string; color: string }> = {
  income:            { label: '수입',   color: 'green'  },
  expense:           { label: '지출',   color: 'red'    },
  internal_transfer: { label: '이체',   color: 'blue'   },
  card_payment:      { label: '카드결제', color: 'purple' },
};

export function TransactionsManager({ onChanged }: { onChanged?: () => void }) {
  const [transactions, setTransactions] = useState<ApiTransaction[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<TransactionCreate>();
  const kind = Form.useWatch('kind', form);

  async function load() {
    setLoading(true);
    try {
      const [txs, accs, cats] = await Promise.all([
        getTransactions({ limit: 100 }),
        getAccounts(),
        getCategories(),
      ]);
      setTransactions(txs);
      setAccounts(accs.filter((a: ApiAccount) => a.active));
      setCategories(cats);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function handleSubmit(values: TransactionCreate) {
    setSubmitting(true);
    try {
      await createTransaction(values);
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } finally {
      setSubmitting(false);
    }
  }

  const categoryMap = new Map(categories.map(c => [c.id, c.name]));
  const accountMap = new Map(accounts.map(a => [a.id, a.name]));

  const columns = [
    { title: '날짜', dataIndex: 'occurred_on', key: 'occurred_on', width: 100 },
    {
      title: '종류', dataIndex: 'kind', key: 'kind', width: 90,
      render: (v: string) => {
        const cfg = KIND_LABELS[v] ?? { label: v, color: 'default' };
        return <Tag color={cfg.color}>{cfg.label}</Tag>;
      },
    },
    {
      title: '금액', dataIndex: 'amount', key: 'amount', align: 'right' as const,
      render: (v: number) => <Text style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>,
    },
    {
      title: '카테고리', dataIndex: 'category_id', key: 'category_id',
      render: (v: number | null) => v ? (categoryMap.get(v) ?? `#${v}`) : <Text type="secondary">-</Text>,
    },
    {
      title: '계좌', dataIndex: 'ledger_entries', key: 'account',
      render: (entries: { account_id: number }[]) => entries[0] ? (accountMap.get(entries[0].account_id) ?? `#${entries[0].account_id}`) : '-',
    },
    {
      title: '가맹점', dataIndex: 'merchant', key: 'merchant',
      render: (v: string | null) => v ?? <Text type="secondary">-</Text>,
    },
  ];

  const needsAccount = kind === 'income' || kind === 'expense';
  const needsFromTo = kind === 'internal_transfer';
  const needsCard = kind === 'card_payment';

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{HELP}</span>}>
          <span style={{ color: '#6b7280', fontSize: 12, cursor: 'help', display: 'flex', alignItems: 'center', gap: 4 }}>
            <Info size={13} /> 도움말
          </span>
        </Tooltip>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setModalOpen(true); }}>
          거래 추가
        </Button>
      </div>

      <Table
        size="small"
        loading={loading}
        dataSource={transactions.map(t => ({ ...t, key: t.id }))}
        columns={columns}
        pagination={{ pageSize: 20, size: 'small' }}
        scroll={{ x: 'max-content' }}
      />

      <Modal
        open={modalOpen}
        title="거래 추가"
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText="추가"
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
            <Select placeholder="선택">
              <Select.Option value="income">수입</Select.Option>
              <Select.Option value="expense">지출</Select.Option>
              <Select.Option value="internal_transfer">이체</Select.Option>
              <Select.Option value="card_payment">카드결제</Select.Option>
            </Select>
          </Form.Item>
          <Form.Item name="occurred_on" label="날짜 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <Input placeholder="2026-12-15" />
          </Form.Item>
          <Form.Item name="amount" label="금액 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={1} />
          </Form.Item>
          {needsAccount && (
            <Form.Item name="account_id" label="계좌" rules={[{ required: true }]}>
              <Select placeholder="계좌 선택">
                {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
              </Select>
            </Form.Item>
          )}
          {needsFromTo && (
            <>
              <Form.Item name="from_account_id" label="출금 계좌" rules={[{ required: true }]}>
                <Select placeholder="출금 계좌">
                  {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
                </Select>
              </Form.Item>
              <Form.Item name="to_account_id" label="입금 계좌" rules={[{ required: true }]}>
                <Select placeholder="입금 계좌">
                  {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
                </Select>
              </Form.Item>
            </>
          )}
          {needsCard && (
            <>
              <Form.Item name="from_account_id" label="출금 계좌 (현금)" rules={[{ required: true }]}>
                <Select placeholder="현금 계좌">
                  {accounts.filter(a => a.kind !== 'card').map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
                </Select>
              </Form.Item>
              <Form.Item name="card_account_id" label="카드 계좌" rules={[{ required: true }]}>
                <Select placeholder="카드 계좌">
                  {accounts.filter(a => a.kind === 'card').map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
                </Select>
              </Form.Item>
            </>
          )}
          <Form.Item name="category_id" label="카테고리">
            <Select allowClear placeholder="선택 (선택사항)">
              {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="merchant" label="가맹점">
            <Input placeholder="스타벅스" />
          </Form.Item>
          <Form.Item name="memo" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
