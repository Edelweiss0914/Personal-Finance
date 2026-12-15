import { useEffect, useMemo, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';
import { getTransactions, createTransaction, updateTransaction, deleteTransaction, reverseTransaction, getAccounts, getCategories } from '../../api';
import { TodayInput } from '../TodayInput';
import type { ApiTransaction, ApiAccount, ApiCategory, TransactionCreate } from '../../api/types';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const KIND_LABELS: Record<string, { label: string; color: string }> = {
  income:            { label: '수입',    color: 'green'  },
  expense:           { label: '지출',    color: 'red'    },
  internal_transfer: { label: '이체',    color: 'blue'   },
  card_payment:      { label: '카드결제', color: 'purple' },
};

const HELP = '거래 종류별 계좌 선택 방법:\n• 수입: 입금받는 계좌 1개\n• 지출: 출금되는 계좌 1개\n• 이체: 출금 계좌 → 입금 계좌\n• 카드결제: 현금 출금 계좌 + 카드 계좌\n편집: 가맹점·메모·카테고리만 수정 가능';

export function TransactionsManager({ onChanged }: { onChanged?: () => void }) {
  const [transactions, setTransactions] = useState<ApiTransaction[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterStart, setFilterStart] = useState('');
  const [filterEnd, setFilterEnd] = useState('');
  const [filterKind, setFilterKind] = useState<string | undefined>(undefined);
  const [filterCategory, setFilterCategory] = useState<number | undefined>(undefined);
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiTransaction | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [createForm] = Form.useForm<TransactionCreate>();
  const [editForm] = Form.useForm<{ merchant: string; memo: string; category_id: number }>();
  const kind = Form.useWatch('kind', createForm);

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
    } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  async function handleCreate(values: TransactionCreate) {
    setSubmitting(true);
    try {
      await createTransaction(values);
      setCreateOpen(false);
      createForm.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleEdit(values: { merchant: string; memo: string; category_id: number }) {
    if (!editTarget) return;
    setSubmitting(true);
    try {
      await updateTransaction(editTarget.id, {
        merchant: values.merchant || undefined,
        memo: values.memo || undefined,
        category_id: values.category_id || undefined,
      });
      setEditTarget(null);
      editForm.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleDelete(id: number) {
    await deleteTransaction(id);
    await load();
    onChanged?.();
  }

  async function handleReverse(id: number) {
    const today = new Date().toISOString().slice(0, 10);
    await reverseTransaction(id, { kind: 'expense', occurred_on: today });
    await load();
    onChanged?.();
  }

  function openEdit(tx: ApiTransaction) {
    setEditTarget(tx);
    editForm.setFieldsValue({
      merchant: tx.merchant ?? '',
      memo: tx.memo ?? '',
      category_id: tx.category_id ?? undefined,
    });
  }

  const categoryMap = new Map(categories.map(c => [c.id, c.name]));
  const accountMap = new Map(accounts.map(a => [a.id, a.name]));

  const filteredTransactions = useMemo(() => {
    return transactions.filter(t => {
      if (filterStart && t.occurred_on < filterStart) return false;
      if (filterEnd && t.occurred_on > filterEnd) return false;
      if (filterKind && t.kind !== filterKind) return false;
      if (filterCategory !== undefined && t.category_id !== filterCategory) return false;
      return true;
    });
  }, [transactions, filterStart, filterEnd, filterKind, filterCategory]);

  const needsAccount = kind === 'income' || kind === 'expense';
  const needsFromTo = kind === 'internal_transfer';
  const needsCard = kind === 'card_payment';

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
      render: (entries: { account_id: number }[]) =>
        entries[0] ? (accountMap.get(entries[0].account_id) ?? `#${entries[0].account_id}`) : '-',
    },
    {
      title: '가맹점', dataIndex: 'merchant', key: 'merchant',
      render: (v: string | null) => v ?? <Text type="secondary">-</Text>,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiTransaction) => (
        <span style={{ display: 'flex', gap: 8 }}>
          <Button size="small" onClick={() => openEdit(record)}>편집</Button>
          {record.status !== 'cancelled' && (
            <Popconfirm
              title="취소/환불 거래를 생성합니다. 원거래 잔액이 복구됩니다."
              onConfirm={() => handleReverse(record.id)}
              okText="취소/환불"
              cancelText="아니오"
            >
              <Button size="small">취소/환불</Button>
            </Popconfirm>
          )}
          <Popconfirm
            title="거래를 삭제하시겠습니까? 잔액에 반영됩니다."
            onConfirm={() => handleDelete(record.id)}
            okText="삭제"
            cancelText="취소"
            okButtonProps={{ danger: true }}
          >
            <Button size="small" danger>삭제</Button>
          </Popconfirm>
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
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { createForm.resetFields(); setCreateOpen(true); }}>
          거래 추가
        </Button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12, alignItems: 'center' }}>
        <Input
          placeholder="시작일 (YYYY-MM-DD)"
          value={filterStart}
          onChange={e => setFilterStart(e.target.value)}
          style={{ width: 160 }}
          allowClear
        />
        <Input
          placeholder="종료일 (YYYY-MM-DD)"
          value={filterEnd}
          onChange={e => setFilterEnd(e.target.value)}
          style={{ width: 160 }}
          allowClear
        />
        <Select
          placeholder="종류 전체"
          value={filterKind}
          onChange={v => setFilterKind(v)}
          allowClear
          style={{ width: 120 }}
        >
          <Select.Option value="income">수입</Select.Option>
          <Select.Option value="expense">지출</Select.Option>
          <Select.Option value="internal_transfer">이체</Select.Option>
          <Select.Option value="card_payment">카드결제</Select.Option>
        </Select>
        <Select
          placeholder="카테고리 전체"
          value={filterCategory}
          onChange={v => setFilterCategory(v)}
          allowClear
          style={{ width: 160 }}
        >
          {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
        </Select>
        <Button
          onClick={() => { setFilterStart(''); setFilterEnd(''); setFilterKind(undefined); setFilterCategory(undefined); }}
        >
          초기화
        </Button>
      </div>

      <Table
        size="small"
        loading={loading}
        dataSource={filteredTransactions.map(t => ({ ...t, key: t.id }))}
        columns={columns}
        pagination={{ pageSize: 20, size: 'small' }}
        scroll={{ x: 'max-content' }}
      />

      {/* Create modal */}
      <Modal open={createOpen} title="거래 추가" onCancel={() => setCreateOpen(false)} onOk={() => createForm.submit()} okText="추가" cancelText="취소" confirmLoading={submitting}>
        <Form form={createForm} layout="vertical" onFinish={handleCreate}>
          <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
            <Select placeholder="선택">
              <Select.Option value="income">수입</Select.Option>
              <Select.Option value="expense">지출</Select.Option>
              <Select.Option value="internal_transfer">이체</Select.Option>
              <Select.Option value="card_payment">카드결제</Select.Option>
            </Select>
          </Form.Item>
          <Form.Item name="occurred_on" label="날짜 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <TodayInput />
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
                <Select>{accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
              <Form.Item name="to_account_id" label="입금 계좌" rules={[{ required: true }]}>
                <Select>{accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
            </>
          )}
          {needsCard && (
            <>
              <Form.Item name="from_account_id" label="출금 계좌 (현금)" rules={[{ required: true }]}>
                <Select>{accounts.filter(a => a.kind !== 'card').map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
              <Form.Item name="card_account_id" label="카드 계좌" rules={[{ required: true }]}>
                <Select>{accounts.filter(a => a.kind === 'card').map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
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

      {/* Edit modal */}
      <Modal open={editTarget !== null} title="거래 편집" onCancel={() => setEditTarget(null)} onOk={() => editForm.submit()} okText="저장" cancelText="취소" confirmLoading={submitting}>
        <Form form={editForm} layout="vertical" onFinish={handleEdit}>
          <Form.Item name="category_id" label="카테고리">
            <Select allowClear placeholder="선택">
              {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="merchant" label="가맹점">
            <Input />
          </Form.Item>
          <Form.Item name="memo" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
