import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';

const HELP = '목적자금은 계좌 잔액 내에서 별도로 관리하는 가상 봉투입니다.\n• 금액: 해당 목적으로 묶어둔 금액\n• 보호: 체크 시 "미배정 여유" 계산에서 차감됨\n  예) 비상금, 저축 → 보호 체크\n  예) 용돈, 생필품 → 미체크';
import { getPurposeFunds, createPurposeFund, updatePurposeFund, deletePurposeFund, getAccounts } from '../../api';
import type { ApiPurposeFund, ApiAccount, PurposeFundCreate } from '../../api/types';

const { Text } = Typography;
function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

export function PurposeFundsManager({ onChanged }: { onChanged?: () => void | Promise<unknown> }) {
  const [funds, setFunds] = useState<ApiPurposeFund[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiPurposeFund | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [savedPending, setSavedPending] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notifyFailed, setNotifyFailed] = useState(false);
  const [form] = Form.useForm<PurposeFundCreate>();
  const writing = useRef(false);
  const loadSeq = useRef(0);

  async function load(): Promise<boolean> {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError(false);
    try {
      const [fs, as] = await Promise.all([getPurposeFunds(), getAccounts()]);
      if (seq !== loadSeq.current) return false;
      setFunds(fs);
      setAccounts(as.filter((a: ApiAccount) => a.active));
      setLoaded(true);
      setSavedPending(false);
      return true;
    } catch {
      if (seq !== loadSeq.current) return false;
      setLoadError(true);
      return false;
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() {
    if (writing.current || savedPending || loadError || !loaded || loading) return;
    setEditTarget(null); form.resetFields(); setSaveError(null); setModalOpen(true);
  }
  function openEdit(pf: ApiPurposeFund) {
    if (writing.current || savedPending || loadError || !loaded || loading) return;
    setEditTarget(pf);
    form.setFieldsValue({ account_id: pf.account_id, purpose: pf.purpose, is_protected: pf.is_protected, amount: pf.amount });
    setSaveError(null);
    setModalOpen(true);
  }

  async function handleSubmit(values: PurposeFundCreate) {
    if (writing.current || savedPending || loadError || !loaded || loading) return;
    writing.current = true;
    setSubmitting(true);
    setSaveError(null);
    try {
      if (editTarget) {
        await updatePurposeFund(editTarget.id, { purpose: values.purpose, is_protected: values.is_protected, amount: values.amount });
      } else {
        await createPurposeFund(values);
      }
      setModalOpen(false);
      form.resetFields();
      setSavedPending(true);
      const ok = await load();
      if (ok) setSavedPending(false);
      try { await onChanged?.(); setNotifyFailed(false); } catch { setNotifyFailed(true); }
    } catch {
      setSaveError('저장하지 못했습니다. 입력을 확인하고 다시 시도하세요.');
    } finally {
      writing.current = false;
      setSubmitting(false);
    }
  }

  async function handleDelete(id: number) {
    if (writing.current || savedPending || loadError || !loaded || loading) return;
    writing.current = true;
    setSubmitting(true);
    setSaveError(null);
    try {
      await deletePurposeFund(id);
      setSavedPending(true);
      const ok = await load();
      if (ok) setSavedPending(false);
      try { await onChanged?.(); setNotifyFailed(false); } catch { setNotifyFailed(true); }
    } catch {
      setSaveError('삭제하지 못했습니다. 잠시 후 다시 시도하세요.');
    } finally {
      writing.current = false;
      setSubmitting(false);
    }
  }

  async function retryNotify() {
    try { await onChanged?.(); setNotifyFailed(false); } catch { setNotifyFailed(true); }
  }

  const accountMap = new Map(accounts.map(a => [a.id, a.name]));
  const busy = submitting || savedPending || loading;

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
          <Button size="small" disabled={busy || loadError || !loaded} onClick={() => openEdit(record)}>편집</Button>
          <Popconfirm
            title="이 목적자금을 삭제할까요?"
            onConfirm={() => handleDelete(record.id)}
            okText="삭제"
            cancelText="취소"
            disabled={busy || loadError || !loaded}
          >
            <Button size="small" danger disabled={busy || loadError || !loaded}>삭제</Button>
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
        <Button type="primary" icon={<PlusCircle size={14} />} disabled={busy || loadError || !loaded} onClick={openCreate}>목적자금 추가</Button>
      </div>
      {loadError && <Alert type="error" message={savedPending ? "저장은 완료됐지만 목록을 갱신하지 못했습니다." : "목록을 불러오지 못했습니다."} action={<Button disabled={loading} onClick={() => load()}>다시 불러오기</Button>} />}
      {saveError && !modalOpen && <Alert type="error" message={saveError} />}
      {notifyFailed && <div style={{ marginBottom: 8 }}><Text type="warning">상위 갱신 실패 </Text><Button size="small" onClick={retryNotify}>재시도</Button></div>}
      <Table size="small" loading={loading} dataSource={funds.map(f => ({ ...f, key: f.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title={editTarget ? '목적자금 편집' : '목적자금 추가'}
        onCancel={() => { if (!submitting) { setModalOpen(false); setSaveError(null); } }}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
        okButtonProps={{ disabled: submitting }}
        cancelButtonProps={{ disabled: submitting }}
      >
        {saveError && <Alert type="error" message={saveError} />}
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          {!editTarget && (
            <Form.Item name="account_id" label="계좌" rules={[{ required: true }]}>
              <Select placeholder="계좌 선택" disabled={submitting}>
                {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
              </Select>
            </Form.Item>
          )}
          <Form.Item name="purpose" label="목적" rules={[{ required: true }]}>
            <Input placeholder="비상금" disabled={submitting} />
          </Form.Item>
          <Form.Item name="amount" label="금액 (원)" rules={[{ required: true }]} initialValue={0}>
            <InputNumber style={{ width: '100%' }} min={0} disabled={submitting} />
          </Form.Item>
          <Form.Item name="is_protected" valuePropName="checked" initialValue={false}>
            <Checkbox disabled={submitting}>보호 자금 (여유 계산에서 차감)</Checkbox>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
