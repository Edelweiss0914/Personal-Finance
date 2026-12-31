import { ReconciliationsModal } from './ReconciliationsModal';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';

const HELP = '계좌를 먼저 등록해야 거래를 입력할 수 있습니다.\n• 개설일: 실제 개설일 or 잔액 추적 시작일\n• 초기 잔액: 추적 시작 시점의 잔액\n• 카드 계좌: 신용카드 (카드결제 거래에 사용)\n• 자유 사용 가능액에 포함: 급여계좌·용돈계좌처럼 쓸 수 있는 돈이 있는 계좌에 체크 (카드 계좌는 불가)\n• 비활성화: 삭제 대신 숨김 처리';
import { getAccounts, createAccount, updateAccount } from '../../api';
import { ApiError } from '../../api/client';
import type { ApiAccount, AccountCreate } from '../../api/types';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const KIND_LABELS: Record<string, string> = {
  checking: '입출금',
  savings: '저축',
  card: '카드',
  other: '기타',
};

const CARD_REASON = '카드 계좌는 자유 사용 가능액에 포함할 수 없습니다 (카드 채무는 자유 사용 가능액에서 따로 공제됩니다).';
const INCLUDE_HINT = '급여계좌·용돈계좌처럼 바로 쓸 수 있는 돈이 있는 계좌에 체크합니다. 저장하면 대시보드 계산에 바로 쓰입니다.';

/** 저장 실패 안내. 서버가 준 이유(detail 문자열 또는 검증 메시지)가 있으면 그대로, 없으면 일반 안내. */
function saveErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    try {
      const d = (JSON.parse(e.message) as { detail?: unknown }).detail;
      if (typeof d === 'string' && d) return d;
      if (Array.isArray(d)) {
        const msgs = d.map(x => (x && typeof (x as { msg?: unknown }).msg === 'string' ? ((x as { msg: string }).msg).replace(/^Value error, /, '') : '')).filter(Boolean);
        if (msgs.length > 0) return msgs.join(' / ');
      }
    } catch { /* 본문이 JSON이 아니면 아래 일반 안내 */ }
    if (e.status === 422) return '서버가 입력값을 받아들이지 않았습니다. 입력과 포함 설정을 확인하세요. (입력은 그대로 두었습니다)';
  }
  return '저장하지 못했습니다. 입력은 그대로 두었으니 잠시 후 다시 시도하세요.';
}

export function AccountsManager({ onChanged }: { onChanged?: () => void | Promise<unknown> }) {
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [reconciliationAccount, setReconciliationAccount] = useState<ApiAccount | null>(null);
  const [editTarget, setEditTarget] = useState<ApiAccount | null>(null);
  const [form] = Form.useForm<AccountCreate & { name: string }>();
  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedPending, setSavedPending] = useState(false);
  const [notifyFailed, setNotifyFailed] = useState(false);

  const [includeInactive, setIncludeInactive] = useState(false);

  const mutatingRef = useRef(false);
  const loadSeqRef = useRef(0);

  const watchedKind = Form.useWatch('kind', form);
  // 카드 계좌는 포함할 수 없다: 편집은 저장된 종류, 추가는 지금 고른 종류로 판단한다.
  const isCard = editTarget ? editTarget.kind === 'card' : watchedKind === 'card';

  const load = useCallback(async (afterSave = false): Promise<boolean> => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const data = await getAccounts(includeInactive ? { includeInactive: true } : undefined);
      if (seq !== loadSeqRef.current) return false;
      setAccounts(data);
      setLoaded(true);
      setLoadError(null);
      setSavedPending(false);
      return true;
    } catch {
      if (seq !== loadSeqRef.current) return false;
      setLoadError(afterSave
        ? '저장했지만 목록을 다시 불러오지 못했습니다. 목록 불러오기만 다시 시도하세요.'
        : '목록을 불러오지 못했습니다. 다시 시도하세요.');
      return false;
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [includeInactive]);

  useEffect(() => { load(); }, [load]);

  async function notifyParent() {
    try {
      await onChanged?.();
    } catch {
      setNotifyFailed(true);
    }
  }

  async function retryNotify() {
    setNotifyFailed(false);
    await notifyParent();
  }

  function openCreate() {
    if (submitting || savedPending) return;
    setEditTarget(null);
    setSaveError(null);
    form.resetFields();
    setModalOpen(true);
  }

  function openEdit(a: ApiAccount) {
    if (!a.active || !loaded || submitting || savedPending) return;
    setEditTarget(a);
    setSaveError(null);
    form.setFieldsValue({
      name: a.name, kind: a.kind, opening_date: a.opening_date, opening_balance: a.opening_balance, note: a.note ?? '',
      include_in_spendable: a.include_in_spendable === true,
    });
    setModalOpen(true);
  }

  async function handleSubmit(values: AccountCreate) {
    if (mutatingRef.current || savedPending || !loaded || loading || loadError) return;
    mutatingRef.current = true;
    setSubmitting(true);
    setSaveError(null);
    setLoadError(null);
    setNotifyFailed(false);
    try {
      if (editTarget) {
        // 보내지 않은 필드는 서버가 유지한다. 카드 계좌는 포함 여부를 보내지 않는다.
        await updateAccount(editTarget.id, {
          name: values.name, note: values.note, opening_balance: values.opening_balance,
          ...(editTarget.kind === 'card' ? {} : { include_in_spendable: values.include_in_spendable === true }),
        });
      } else {
        await createAccount({ ...values, include_in_spendable: values.kind === 'card' ? false : values.include_in_spendable === true });
      }
      // 저장 성공: 창 닫고 savedPending 설정 후 목록 재로드
      setModalOpen(false);
      form.resetFields();
      setSavedPending(true);
      await load(true);
      await notifyParent();
    } catch (e) {
      // 쓰기 실패: 창과 입력값을 그대로 두고 이유만 알린다.
      setSaveError(saveErrorMessage(e));
    } finally {
      mutatingRef.current = false;
      setSubmitting(false);
    }
  }

  async function handleSetActive(a: ApiAccount, active: boolean) {
    if (a.active === active) return;
    if (mutatingRef.current || savedPending || !loaded || loading || loadError) return;
    mutatingRef.current = true;
    setSubmitting(true);
    setSaveError(null);
    setLoadError(null);
    setNotifyFailed(false);
    try {
      await updateAccount(a.id, { active });
      setSavedPending(true);
      await load(true);
      await notifyParent();
    } catch {
      setLoadError(active ? '재활성화하지 못했습니다. 잠시 후 다시 시도하세요.' : '비활성화하지 못했습니다. 잠시 후 다시 시도하세요.');
    } finally {
      mutatingRef.current = false;
      setSubmitting(false);
    }
  }

  const blocked = submitting || savedPending || loading || !loaded || !!loadError;
  const editBlocked = !loaded || blocked;

  const columns = [
    { title: '대조', key: 'reconciliation', render: (_: unknown, record: ApiAccount) => (
      <Button size="small" disabled={blocked} onClick={() => setReconciliationAccount(record)}>
        {record.active && record.kind !== 'card' ? '잔액 대조' : '대조 이력'}
      </Button>
    ) },
    { title: '계좌명', dataIndex: 'name', key: 'name', render: (v: string) => <Text strong>{v}</Text> },
    { title: '종류', dataIndex: 'kind', key: 'kind', render: (v: string) => <Tag>{KIND_LABELS[v] ?? v}</Tag> },
    { title: '잔액', dataIndex: 'balance', key: 'balance', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '조정 누계', dataIndex: 'reconciliation_adjustment_total', key: 'adjustment_total', align: 'right' as const, render: (v: number | undefined) => fmt(v ?? 0) },
    { title: '개설일', dataIndex: 'opening_date', key: 'opening_date' },
    {
      title: '자유 사용 가능액', dataIndex: 'include_in_spendable', key: 'include_in_spendable',
      render: (v: boolean | undefined) => v ? <Tag color="blue">포함</Tag> : <Text type="secondary">-</Text>,
    },
    {
      title: '상태', key: 'status',
      render: (_: unknown, record: ApiAccount) => record.active ? <Tag color="green">활성</Tag> : <Tag>보관</Tag>,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiAccount) => record.active ? (
        <span style={{ display: 'flex', gap: 8 }}>
          <Button size="small" disabled={editBlocked} onClick={() => openEdit(record)}>편집</Button>
          <Popconfirm
            title="계좌를 비활성화하시겠습니까?"
            onConfirm={() => handleSetActive(record, false)}
            okText="비활성화"
            cancelText="취소"
            disabled={editBlocked}
          >
            <Button size="small" danger disabled={editBlocked}>비활성화</Button>
          </Popconfirm>
        </span>
      ) : (
        <Popconfirm
          title={
            <span>
              계좌를 재활성화하시겠습니까?<br />
              기존 거래 내역과 잔액은 그대로 유지됩니다.<br />
              저장된 자유 사용 가능액 포함 설정({record.include_in_spendable ? '포함' : '미포함'})이 다시 적용됩니다.
            </span>
          }
          onConfirm={() => handleSetActive(record, true)}
          okText="재활성화"
          cancelText="취소"
          disabled={editBlocked}
        >
          <Button size="small" disabled={editBlocked}>재활성화</Button>
        </Popconfirm>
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
        <span style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <Checkbox
            checked={includeInactive}
            disabled={submitting || savedPending}
            onChange={e => setIncludeInactive(e.target.checked)}
          >보관 계좌 포함</Checkbox>
          <Button type="primary" icon={<PlusCircle size={14} />} disabled={blocked} onClick={openCreate}>계좌 추가</Button>
        </span>
      </div>
      {loadError && (
        <Alert
          type="error"
          showIcon
          message={loadError}
          action={<Button size="small" disabled={loading} onClick={() => load(savedPending)}>다시 불러오기</Button>}
          style={{ marginBottom: 8 }}
        />
      )}
      {notifyFailed && (
        <Alert
          type="warning"
          showIcon
          message="상위 화면 새로고침에 실패했습니다."
          action={<Button size="small" onClick={retryNotify}>재시도</Button>}
          style={{ marginBottom: 8 }}
        />
      )}
      <Table size="small" loading={loading} dataSource={accounts.map(a => ({ ...a, key: a.id }))} columns={columns} pagination={false} />

      {reconciliationAccount && <ReconciliationsModal key={reconciliationAccount.id} account={reconciliationAccount}
        onClose={() => setReconciliationAccount(null)} onChanged={async () => {
          if (!await load(true)) throw new Error('계좌 조회 갱신 실패');
          await onChanged?.();
        }} />}
      <Modal
        open={modalOpen}
        title={editTarget ? '계좌 편집' : '계좌 추가'}
        onCancel={() => { if (!submitting) setModalOpen(false); }}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
        cancelButtonProps={{ disabled: submitting }}
        maskClosable={!submitting}
      >
        <Form
          form={form}
          disabled={submitting}
          layout="vertical"
          onFinish={handleSubmit}
          onValuesChange={changed => {
            // 카드로 바꾸면 이미 체크한 포함 설정을 해제한다(카드는 포함할 수 없다).
            if (changed.kind === 'card') form.setFieldValue('include_in_spendable', false);
          }}
        >
          {saveError && <Alert type="error" showIcon message={saveError} style={{ marginBottom: 12 }} />}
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
          <Form.Item
            name="opening_balance"
            label="초기 잔액 (원)"
            initialValue={0}
            extra={
              editTarget?.has_reconciliation_adjustments
                ? '조정 내역이 있어 초기 잔액을 변경할 수 없습니다. 잔액 기록을 보존하기 위해 개설 잔액은 그대로 유지됩니다.'
                : undefined
            }
          >
            <InputNumber
              style={{ width: '100%' }}
              disabled={submitting || !!editTarget?.has_reconciliation_adjustments}
            />
          </Form.Item>
          <Form.Item
            name="include_in_spendable"
            valuePropName="checked"
            initialValue={false}
            extra={isCard ? CARD_REASON : INCLUDE_HINT}
          >
            <Checkbox disabled={isCard}>자유 사용 가능액에 포함</Checkbox>
          </Form.Item>
          <Form.Item name="note" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
