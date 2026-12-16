import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Form, Input, InputNumber, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';
import { getTransactions, createTransaction, updateTransaction, deleteTransaction, reverseTransaction, getAccounts, getCategories } from '../../api';
import { TodayInput } from '../TodayInput';
import { ApiError } from '../../api/client';
import type { ApiTransaction, ApiAccount, ApiCategory, TransactionCreate } from '../../api/types';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const KIND_LABELS: Record<string, { label: string; color: string }> = {
  income:            { label: '수입',    color: 'green'  },
  expense:           { label: '지출',    color: 'red'    },
  internal_transfer: { label: '이체',    color: 'blue'   },
  card_payment:      { label: '카드대금 납부', color: 'purple' },
};

const HELP = '거래 종류별 계좌 선택 방법:\n• 수입: 입금받는 계좌 1개\n• 지출: 출금되는 계좌 1개\n• 이체: 출금 계좌 → 입금 계좌\n• 카드대금 납부: 현금 출금 계좌 + 카드 계좌 (소비·예산 사용에 포함되지 않음)\n편집: 가맹점·메모·카테고리만 수정 가능';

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
  // Synchronous in-flight guard: state updates lag behind a second submit/click in the same tick.
  const submittingRef = useRef(false);
  const [createForm] = Form.useForm<TransactionCreate>();
  const [editForm] = Form.useForm<{ merchant: string; memo: string; category_id: number }>();
  const kind = Form.useWatch('kind', createForm);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  const [modalError, setModalError] = useState<string | null>(null);
  // StrictMode runs effect cleanup and then the effect again; re-arm the flag on every run.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function describeError(e: unknown): string {
    if (e instanceof ApiError) return `서버 응답 ${e.status}: ${e.message.slice(0, 200)}`;
    // Network-level failure: the server may or may not have processed the request.
    return '서버 처리 여부를 확인하지 못했습니다. 목록을 다시 조회해 확인한 뒤 필요할 때만 다시 시도하세요.';
  }

  /** Returns true when all three lists were refreshed. A late, older response never overwrites a newer one. */
  async function load(): Promise<boolean> {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [txs, accs, cats] = await Promise.all([
        getTransactions({ limit: 100 }),
        getAccounts(),
        getCategories(),
      ]);
      if (!mounted.current || seq !== loadSeq.current) return true;
      setTransactions(txs);
      setAccounts(accs.filter((a: ApiAccount) => a.active));
      setCategories(cats);
      setLoadedOnce(true);
      setLoadError(null);
      return true;
    } catch (e) {
      if (mounted.current && seq === loadSeq.current) setLoadError(describeError(e));
      return false;
    } finally {
      if (mounted.current && seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  /**
   * Run a write. On failure keep the user's input and report; on success always
   * notify the parent, then refresh. A refresh failure after a successful write is
   * reported separately and the write is never re-sent.
   */
  async function runWrite(label: string, write: () => Promise<unknown>, inModal = false): Promise<boolean> {
    setActionError(null);
    setModalError(null);
    try {
      await write();
    } catch (e) {
      const msg = `${label} 실패: ${describeError(e)}`;
      if (mounted.current) { if (inModal) setModalError(msg); else setActionError(msg); }
      return false;
    }
    // The server write has succeeded; nothing below may turn it into a "save failed".
    let refreshed = false;
    try { refreshed = await load(); } catch { refreshed = false; }
    if (mounted.current && !refreshed) {
      setActionError(`${label}은(는) 처리됐으나 목록 재조회에 실패했습니다. 화면의 목록이 최신이 아닐 수 있습니다.`);
    }
    try {
      await onChanged?.();
    } catch (e) {
      console.error('onChanged callback failed after a successful write', e);
    }
    return true;
  }

  async function handleCreate(values: TransactionCreate) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const ok = await runWrite('거래 추가', () => createTransaction(values), true);
      if (ok && mounted.current) {
        setCreateOpen(false);
        createForm.resetFields();
      }
    } finally { submittingRef.current = false; if (mounted.current) setSubmitting(false); }
  }

  async function handleEdit(values: { merchant: string; memo: string; category_id: number }) {
    if (!editTarget || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const ok = await runWrite('거래 편집', () => updateTransaction(editTarget.id, {
        merchant: values.merchant || undefined,
        memo: values.memo || undefined,
        category_id: values.category_id || undefined,
      }), true);
      if (ok && mounted.current) {
        setEditTarget(null);
        editForm.resetFields();
      }
    } finally { submittingRef.current = false; if (mounted.current) setSubmitting(false); }
  }

  async function handleDelete(id: number) {
    await runWrite('거래 삭제', () => deleteTransaction(id));
  }

  async function handleReverse(id: number) {
    const today = new Date().toISOString().slice(0, 10);
    await runWrite('취소/환불', () => reverseTransaction(id, { kind: 'expense', occurred_on: today }));
  }

  function openEdit(tx: ApiTransaction) {
    // While a save is in flight the open modal owns the request; do not retarget or reset it.
    if (submittingRef.current) return;
    setModalError(null);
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
          <Button size="small" disabled={submitting} onClick={() => openEdit(record)}>편집</Button>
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
        <Button type="primary" disabled={!loadedOnce || submitting} icon={<PlusCircle size={14} />} onClick={() => { if (submittingRef.current) return; createForm.resetFields(); setModalError(null); setCreateOpen(true); }}>
          거래 추가
        </Button>
      </div>

      {loadError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={loadedOnce ? '최신 거래를 불러오지 못했습니다. 아래 목록은 이전에 불러온 자료입니다.' : '거래를 불러오지 못했습니다. 빈 장부가 아닙니다.'}
          description={loadError}
          action={<Button size="small" onClick={() => void load()}>다시 조회</Button>}
        />
      )}
      {actionError && (
        <Alert type="warning" showIcon closable style={{ marginBottom: 12 }} message={actionError} onClose={() => setActionError(null)} />
      )}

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
          <Select.Option value="card_payment">카드대금 납부</Select.Option>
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
      <Modal open={createOpen} title="거래 추가" closable={!submitting} keyboard={!submitting} cancelButtonProps={{ disabled: submitting }} onCancel={() => { if (submittingRef.current) return; setCreateOpen(false); setModalError(null); }} onOk={() => createForm.submit()} okText="추가" cancelText="취소" confirmLoading={submitting}>
        {modalError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={modalError} />}
        <Form form={createForm} layout="vertical" onFinish={handleCreate}>
          <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
            <Select placeholder="선택">
              <Select.Option value="income">수입</Select.Option>
              <Select.Option value="expense">지출</Select.Option>
              <Select.Option value="internal_transfer">이체</Select.Option>
              <Select.Option value="card_payment">카드대금 납부</Select.Option>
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
      <Modal open={editTarget !== null} title="거래 편집" closable={!submitting} keyboard={!submitting} cancelButtonProps={{ disabled: submitting }} onCancel={() => { if (submittingRef.current) return; setEditTarget(null); setModalError(null); }} onOk={() => editForm.submit()} okText="저장" cancelText="취소" confirmLoading={submitting}>
        {modalError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={modalError} />}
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
