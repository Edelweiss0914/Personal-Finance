import { useEffect, useState } from 'react';
import { Alert, Badge, Button, Card, Form, InputNumber, Modal, Select, Table, Tag, Typography } from 'antd';
import { AlertTriangle, ClipboardList } from 'lucide-react';
import { TransferReviewModal } from './TransferReviewModal';

const { Text } = Typography;

const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1';

interface ReviewItem {
  id: number;
  source: string;
  external_key: string;
  merchant: string | null;
  amount: number | null;
  approved_at: string | null;
  is_cancel: boolean;
  status: string;
  review_note: string | null;
  created_transaction_id: number | null;
  received_at: string;
}

interface Account {
  id: number;
  name: string;
  kind: string;
  active?: boolean;
}

function fmt(n: number): string {
  return n.toLocaleString('ko-KR') + '원';
}

function fmtDt(s: string): string {
  return new Date(s).toLocaleString('ko-KR', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

// 서버가 review_note의 ';' 구분 항목으로 넣는 내부이체 후보 코드(정확히 일치할 때만 이체 후보).
const INTERNAL_TRANSFER_CODE = 'internal_transfer_candidate';
const TRANSFER_GUIDE = '내 계좌 간 이체로 보입니다. 출금·입금 계좌를 확인한 뒤 이체 확정을 눌러 기록하세요.';

function isTransferCandidate(note: string | null): boolean {
  return (note ?? '').split(';').some(p => p.trim() === INTERNAL_TRANSFER_CODE);
}

interface RegisterForm {
  account_id: number;
  amount: number;
}

export function ReviewQueue({ onChanged }: { onChanged?: () => void } = {}) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [apiUnavailable, setApiUnavailable] = useState(false);
  const [modalItem, setModalItem] = useState<ReviewItem | null>(null);
  const [transferItem, setTransferItem] = useState<ReviewItem | null>(null);
  const [form] = Form.useForm<RegisterForm>();
  const [submitting, setSubmitting] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const [rItems, rAccounts] = await Promise.all([
        fetch(`${API_BASE}/ingestion/notifications?status=review`),
        fetch(`${API_BASE}/accounts`),
      ]);
      if (!rItems.ok || !rAccounts.ok) throw new Error('API error');
      setItems(await rItems.json());
      setAccounts(await rAccounts.json());
      setApiUnavailable(false);
    } catch {
      setApiUnavailable(true);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function handleRegister(item: ReviewItem, values: RegisterForm) {
    if (isTransferCandidate(item.review_note)) return;
    setSubmitting(true);
    try {
      const r = await fetch(`${API_BASE}/transactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'expense',
          amount: values.amount,
          occurred_on: item.approved_at
            ? item.approved_at.slice(0, 10)
            : new Date().toISOString().slice(0, 10),
          account_id: values.account_id,
          merchant: item.merchant,
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      setModalItem(null);
      form.resetFields();
      await load();
    } catch (e) {
      console.error(e);
    } finally {
      setSubmitting(false);
    }
  }

  const columns = [
    {
      title: '출처',
      dataIndex: 'source',
      key: 'source',
      render: (v: string) => <Tag>{v}</Tag>,
    },
    {
      title: '가맹점',
      dataIndex: 'merchant',
      key: 'merchant',
      render: (v: string | null) => v ?? <Text type="secondary">미확인</Text>,
    },
    {
      title: '금액',
      dataIndex: 'amount',
      key: 'amount',
      align: 'right' as const,
      render: (v: number | null) => v !== null
        ? <Text style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>
        : <Text type="warning">미확인</Text>,
    },
    {
      title: '수신 시각',
      dataIndex: 'received_at',
      key: 'received_at',
      render: (v: string) => fmtDt(v),
    },
    {
      title: '사유',
      dataIndex: 'review_note',
      key: 'review_note',
      render: (v: string | null) => (
        <Text type="secondary" style={{ fontSize: 12 }}>
          {isTransferCandidate(v) ? TRANSFER_GUIDE : (v ?? '-')}
        </Text>
      ),
    },
    {
      title: '',
      key: 'action',
      render: (_: unknown, record: ReviewItem) => isTransferCandidate(record.review_note) ? (
        record.is_cancel ? (
          <Text type="warning" style={{ fontSize: 12 }}>취소 표시가 있어 직접 확인이 필요합니다</Text>
        ) : (
          <Button size="small" type="primary" onClick={() => setTransferItem(record)}>이체 확정</Button>
        )
      ) : (
        <Button
          size="small"
          type="primary"
          ghost
          onClick={() => { setModalItem(record); form.setFieldsValue({ amount: record.amount ?? 0 }); }}
        >
          수동 등록
        </Button>
      ),
    },
  ];

  if (apiUnavailable) {
    return (
      <Card
        title={<span><ClipboardList size={14} strokeWidth={1.5} style={{ verticalAlign: 'middle', marginRight: 6 }} />검토 대기</span>}
        style={{ marginBottom: 12 }}
      >
        <Alert
          type="warning"
          showIcon={false}
          message="API 연결 없음 — 데모 모드에서는 검토 대기 항목을 불러올 수 없습니다."
          style={{ fontSize: 12 }}
        />
      </Card>
    );
  }

  return (
    <>
      <Card
        title={
          <span>
            <ClipboardList size={14} strokeWidth={1.5} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            검토 대기
            {items.length > 0 && (
              <Badge count={items.length} style={{ marginLeft: 8, backgroundColor: '#d97706' }} />
            )}
          </span>
        }
        style={{ marginBottom: 12 }}
        styles={{ body: { padding: '0 24px 24px' } }}
        extra={
          <Button size="small" onClick={load} loading={loading}>새로고침</Button>
        }
      >
        {items.length === 0 ? (
          <Text type="secondary">검토 대기 항목 없음</Text>
        ) : (
          <>
            <Alert
              type="warning"
              showIcon
              icon={<AlertTriangle size={14} strokeWidth={1.5} />}
              message={`${items.length}건이 자동 처리되지 않아 수동 확인이 필요합니다.`}
              style={{ marginBottom: 12, fontSize: 12 }}
            />
            <Table
              size="small"
              pagination={false}
              scroll={{ x: 'max-content' }}
              dataSource={items.map(i => ({ ...i, key: i.id }))}
              columns={columns}
            />
          </>
        )}
      </Card>

      <Modal
        open={modalItem !== null && !isTransferCandidate(modalItem.review_note)}
        title="거래 수동 등록"
        onCancel={() => { setModalItem(null); form.resetFields(); }}
        onOk={() => form.submit()}
        okText="등록"
        cancelText="취소"
        confirmLoading={submitting}
      >
        {modalItem && (
          <>
            <div style={{ marginBottom: 16, fontSize: 13 }}>
              <div><Text type="secondary">출처</Text> {modalItem.source}</div>
              <div><Text type="secondary">가맹점</Text> {modalItem.merchant ?? '미확인'}</div>
              <div><Text type="secondary">사유</Text> {modalItem.review_note ?? '-'}</div>
            </div>
            <Form form={form} layout="vertical" onFinish={v => handleRegister(modalItem, v)}>
              <Form.Item
                name="account_id"
                label="출금 계좌"
                rules={[{ required: true, message: '계좌를 선택하세요' }]}
              >
                <Select placeholder="계좌 선택">
                  {accounts.map(a => (
                    <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>
                  ))}
                </Select>
              </Form.Item>
              <Form.Item
                name="amount"
                label="금액 (원)"
                rules={[{ required: true, message: '금액을 입력하세요' }]}
              >
                <InputNumber
                  style={{ width: '100%' }}
                  min={1}
                />
              </Form.Item>
            </Form>
          </>
        )}
      </Modal>

      {transferItem && (
        <TransferReviewModal
          event={transferItem}
          accounts={accounts}
          onClose={() => setTransferItem(null)}
          onDone={async () => {
            setTransferItem(null);
            await load();
            onChanged?.();
          }}
        />
      )}
    </>
  );
}
