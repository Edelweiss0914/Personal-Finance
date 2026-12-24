import { useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Form, Input, InputNumber, Modal, Select, Table, Tag, Typography } from 'antd';
import { AlertTriangle, ClipboardList } from 'lucide-react';
import { TransferReviewModal } from './TransferReviewModal';
import { confirmManualIngestion } from '../api';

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

interface Category {
  id: number;
  name: string;
  kind: string;
  active?: boolean;
}

interface RegisterForm {
  kind: 'expense' | 'income';
  occurred_on: string;
  account_id: number;
  amount: number;
  category_id?: number;
}

function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// 서버 오류 본문({"detail": ...})에서 안내 문구와 상태를 꺼낸다.
function describeSaveError(e: unknown): { message: string; alreadyDone: boolean } {
  const raw = e instanceof Error ? e.message : String(e);
  try {
    const body = JSON.parse(raw) as { detail?: unknown };
    if (typeof body.detail === 'string') {
      return { message: body.detail, alreadyDone: body.detail.includes('이미 처리된') };
    }
    if (Array.isArray(body.detail)) return { message: '입력값을 확인하세요 (유형·일자·계좌·금액)', alreadyDone: false };
  } catch { /* 본문이 JSON이 아니면 아래 기본 문구 */ }
  return {
    message: '서버 처리 여부를 확인하지 못했습니다. 목록을 새로고침해 이미 등록됐는지 확인한 뒤 필요할 때만 다시 시도하세요.',
    alreadyDone: false,
  };
}

export function ReviewQueue({ onChanged }: { onChanged?: () => void } = {}) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [apiUnavailable, setApiUnavailable] = useState(false);
  const [modalItem, setModalItem] = useState<ReviewItem | null>(null);
  const [transferItem, setTransferItem] = useState<ReviewItem | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [form] = Form.useForm<RegisterForm>();
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // 저장은 성공했지만 뒤따른 목록 재조회가 실패한 경우의 안내(저장 실패와 구분한다).
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const watchedKind = Form.useWatch('kind', form);

  /** 목록을 다시 읽는다. keepOnError=true 면 실패해도 화면을 'API 없음'으로 바꾸지 않고 false 를 돌려준다. */
  async function load(keepOnError = false): Promise<boolean> {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [rItems, rAccounts, rCats] = await Promise.all([
        fetch(`${API_BASE}/ingestion/notifications?status=review`),
        fetch(`${API_BASE}/accounts`),
        fetch(`${API_BASE}/categories`).catch(() => null),   // 분류는 선택 항목: 실패해도 등록은 가능
      ]);
      if (!rItems.ok || !rAccounts.ok) throw new Error('API error');
      const nextItems = await rItems.json();
      const nextAccounts = await rAccounts.json();
      let nextCats: Category[] = [];
      try { if (rCats && rCats.ok) nextCats = await rCats.json(); } catch { nextCats = []; }
      if (seq !== loadSeq.current) return true;   // 더 새 조회가 있으면 오래된 응답은 버린다
      setItems(nextItems);
      setAccounts(nextAccounts);
      setCategories(Array.isArray(nextCats) ? nextCats : []);
      setApiUnavailable(false);
      return true;
    } catch {
      if (!keepOnError && seq === loadSeq.current) setApiUnavailable(true);
      return false;
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  function openRegister(item: ReviewItem) {
    setSaveError(null);
    setModalItem(item);
    form.resetFields();
    form.setFieldsValue({
      amount: item.amount ?? undefined,
      // 알림에 일자가 있으면 제안값으로만 채운다. 없으면 비워 두어 사용자가 직접 입력한다(오늘로 추정하지 않음).
      occurred_on: item.approved_at ? item.approved_at.slice(0, 10) : '',
    });
  }

  async function handleRegister(item: ReviewItem, values: RegisterForm) {
    if (isTransferCandidate(item.review_note) || item.is_cancel) return;
    if (submittingRef.current) return;          // 더블클릭·중복 제출 방지
    submittingRef.current = true;
    setSubmitting(true);
    setSaveError(null);
    try {
      await confirmManualIngestion(item.id, {
        kind: values.kind,
        amount: values.amount,
        occurred_on: values.occurred_on,
        account_id: values.account_id,
        category_id: values.category_id ?? null,
      });
    } catch (e) {
      const { message, alreadyDone } = describeSaveError(e);
      setSaveError(message);
      submittingRef.current = false;
      setSubmitting(false);
      if (alreadyDone) { setModalItem(null); void load(true); }
      return;
    }
    // 여기부터 서버 저장은 성공했다. 아래 어떤 실패도 '저장 실패'로 보이면 안 된다.
    setModalItem(null);
    form.resetFields();
    setRefreshWarning(null);
    try { await onChanged?.(); } catch { /* 상위 갱신 실패는 저장 결과를 바꾸지 않는다 */ }
    const ok = await load(true);
    if (!ok) setRefreshWarning('등록은 저장됐지만 검토 목록을 다시 불러오지 못했습니다. 새로고침으로 확인하세요. 같은 항목을 다시 등록하지 마세요.');
    submittingRef.current = false;
    setSubmitting(false);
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
      ) : record.is_cancel ? (
        <Text type="warning" style={{ fontSize: 12 }}>취소 알림입니다. 원거래의 환불 확인이 필요해 새 거래로 등록하지 않습니다</Text>
      ) : (
        <Button
          size="small"
          type="primary"
          ghost
          onClick={() => openRegister(record)}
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
          <Button size="small" onClick={() => { setRefreshWarning(null); void load(); }} loading={loading}>새로고침</Button>
        }
      >
        {items.length === 0 ? (
          <>
            {refreshWarning && (
              <Alert type="warning" showIcon message={refreshWarning} style={{ marginBottom: 12, fontSize: 12 }} />
            )}
            <Text type="secondary">검토 대기 항목 없음</Text>
          </>
        ) : (
          <>
            {refreshWarning && (
              <Alert type="warning" showIcon message={refreshWarning} style={{ marginBottom: 12, fontSize: 12 }} />
            )}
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

      {modalItem !== null && !isTransferCandidate(modalItem.review_note) && !modalItem.is_cancel && (
      <Modal
        open
        title="거래 수동 등록"
        closable={!submitting}
        keyboard={!submitting}
        cancelButtonProps={{ disabled: submitting }}
        onCancel={() => { if (submittingRef.current) return; setModalItem(null); setSaveError(null); form.resetFields(); }}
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
            {saveError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={saveError} />}
            <Form form={form} layout="vertical" onFinish={v => handleRegister(modalItem, v)}>
              <Form.Item
                name="kind"
                label="유형"
                rules={[{ required: true, message: '지출인지 수입인지 선택하세요' }]}
              >
                <Select
                  placeholder="유형 선택"
                  options={[{ value: 'expense', label: '지출' }, { value: 'income', label: '수입' }]}
                  onChange={() => form.setFieldValue('category_id', undefined)}
                />
              </Form.Item>
              <Form.Item
                name="occurred_on"
                label="거래 일자"
                extra={modalItem.approved_at ? undefined : '알림에 승인 일자가 없습니다. 실제 거래 일자를 직접 입력하세요.'}
                rules={[
                  { required: true, message: '거래 일자를 입력하세요' },
                  { validator: (_r, v) => (!v || isValidDate(v) ? Promise.resolve() : Promise.reject(new Error('YYYY-MM-DD 형식의 올바른 날짜가 필요합니다'))) },
                ]}
              >
                <Input type="date" />
              </Form.Item>
              <Form.Item
                name="account_id"
                label="계좌"
                rules={[{ required: true, message: '계좌를 선택하세요' }]}
              >
                <Select placeholder="계좌 선택">
                  {accounts.filter(a => a.active !== false).map(a => (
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
              <Form.Item name="category_id" label="분류 (선택)">
                <Select
                  allowClear
                  placeholder="분류 없음"
                  options={categories
                    .filter(c => c.active !== false && c.kind === watchedKind)
                    .map(c => ({ value: c.id, label: c.name }))}
                />
              </Form.Item>
            </Form>
          </>
        )}
      </Modal>
      )}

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
