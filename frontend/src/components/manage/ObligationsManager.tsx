import { useState, useEffect, useRef, useCallback } from 'react';
import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Select, Space, Table, Typography } from 'antd';
import { getObligations, getAccounts, createObligation, updateObligation, deleteObligation } from '../../api';
import type { ApiObligation, ApiAccount } from '../../api/types';
import { TodayInput } from '../TodayInput';

const { Text } = Typography;

interface Props {
  onChanged?: () => void | Promise<unknown>;
}

function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const dt = new Date(`${s}T00:00:00Z`);
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === s;
}

export function ObligationsManager({ onChanged }: Props) {
  const [items, setItems] = useState<ApiObligation[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [showSettled, setShowSettled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [notifyFailed, setNotifyFailed] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [savedPending, setSavedPending] = useState(false);
  const [editing, setEditing] = useState<ApiObligation | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [form] = Form.useForm();
  const seqRef = useRef(0);
  const writingRef = useRef(false);

  const load = useCallback(async (settled: boolean) => {
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [obs, accs] = await Promise.all([getObligations(settled), getAccounts()]);
      if (seq !== seqRef.current) return;
      setLoaded(true);
      setItems(obs);
      setAccounts(accs.filter(a => a.active));
      setSavedPending(false);
    } catch {
      if (seq !== seqRef.current) return;
      setLoadError('데이터를 불러오지 못했습니다.');
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { load(showSettled); }, [load, showSettled]);

  function closeForm() { setEditing(null); setCreating(false); setWriteError(null); }

  const blocked = saving || loading || savedPending || !loaded || !!loadError;

  async function notifyParent() {
    setNotifyFailed(false);
    try { await onChanged?.(); } catch { setNotifyFailed(true); }
  }

  function openEdit(ob: ApiObligation) {
    if (blocked || ob.transaction_id !== null) return;
    setEditing(ob); setCreating(false); setWriteError(null);
    form.setFieldsValue({ description: ob.description, remaining_amount: ob.remaining_amount, due_date: ob.due_date ?? '' });
  }

  async function handleSave(values: { account_id?: number; description: string; remaining_amount: number; due_date?: string }) {
    if (writingRef.current || blocked || (editing && editing.transaction_id !== null)) return;
    writingRef.current = true;
    setSaving(true); setWriteError(null); setActionError(false); setNotifyFailed(false);
    try {
      if (editing) {
        await updateObligation(editing.id, {
          description: values.description.trim(),
          remaining_amount: values.remaining_amount,
          due_date: values.due_date || null,
        });
      } else {
        const payload: Parameters<typeof createObligation>[0] = {
          account_id: values.account_id!,
          description: values.description.trim(),
          remaining_amount: values.remaining_amount,
        };
        if (values.due_date) payload.due_date = values.due_date;
        await createObligation(payload);
      }
      closeForm();
      setSavedPending(true);
      await load(showSettled);
      await notifyParent();
    } catch {
      setWriteError('저장에 실패했습니다. 다시 시도해 주세요.');
    } finally {
      writingRef.current = false;
      setSaving(false);
    }
  }

  async function applyAction(ob: ApiObligation, action: () => Promise<unknown>) {
    if (writingRef.current || blocked || ob.transaction_id !== null) return;
    writingRef.current = true;
    setSaving(true); setActionError(false); setNotifyFailed(false);
    try {
      try { await action(); } catch { setActionError(true); return; }
      setSavedPending(true);
      await load(showSettled);
      await notifyParent();
    } finally { writingRef.current = false; setSaving(false); }
  }

  function confirmSettle(ob: ApiObligation, settled: boolean) {
    if (blocked || ob.transaction_id !== null) return;
    Modal.confirm({
      title: settled ? '완료 처리' : '재개',
      content: '상태만 변경하며 실제 출금은 기록되지 않습니다. 계속하시겠습니까?',
      okText: '확인', cancelText: '취소',
      onOk: () => applyAction(ob, () => updateObligation(ob.id, { settled })),
    });
  }

  function confirmDelete(ob: ApiObligation) {
    if (blocked || ob.transaction_id !== null) return;
    Modal.confirm({
      title: '의무 삭제', okText: '삭제', okType: 'danger', cancelText: '취소',
      content: `"${ob.description}" 항목을 삭제할까요?`,
      onOk: () => applyAction(ob, () => deleteObligation(ob.id)),
    });
  }

  const accName = (id: number) => accounts.find(a => a.id === id)?.name ?? String(id);

  const columns = [
    {
      title: '설명', dataIndex: 'description',
      render: (v: string, ob: ApiObligation) => (
        <Space>{v}{ob.transaction_id !== null && <Text type="secondary" style={{ fontSize: 11 }}>[자동]</Text>}</Space>
      ),
    },
    { title: '계좌', dataIndex: 'account_id', render: (id: number) => accName(id) },
    { title: '잔여금액', dataIndex: 'remaining_amount', render: (v: number) => v.toLocaleString() + '원' },
    { title: '마감일', dataIndex: 'due_date', render: (v: string | null) => v ?? '-' },
    {
      title: '작업',
      render: (_: unknown, ob: ApiObligation) =>
        ob.transaction_id !== null
          ? <Text type="secondary" style={{ fontSize: 11 }}>원본 거래에서 관리하세요</Text>
          : (
            <Space>
              <Button size="small" onClick={() => openEdit(ob)} disabled={blocked}>수정</Button>
              <Button size="small" onClick={() => confirmSettle(ob, !ob.settled)} disabled={blocked}>{ob.settled ? '재개' : '완료'}</Button>
              <Button size="small" danger onClick={() => confirmDelete(ob)} disabled={blocked}>삭제</Button>
            </Space>
          ),
    },
  ];

  return (
    <div>
      <Alert type="warning" showIcon style={{ marginBottom: 12 }}
        message="카드 부채·납부 계획·실제 거래와 중복될 수 있습니다. 중복 예약 여부를 확인하세요. 자동 거래나 장부 기록은 생성되지 않습니다." />
      <Space style={{ marginBottom: 8 }}>
        <Checkbox disabled={saving} checked={showSettled} onChange={e => setShowSettled(e.target.checked)}>완료된 항목 보기</Checkbox>
        <Button size="small" onClick={() => { if (blocked) return; setCreating(true); setEditing(null); setWriteError(null); form.resetFields(); }} disabled={blocked}>추가</Button>
        {savedPending && <Button size="small" onClick={() => load(showSettled)}>다시 불러오기</Button>}
      </Space>
      {loadError && <Alert type="error" message={loadError} style={{ marginBottom: 8 }}
        action={<Button size="small" onClick={() => load(showSettled)}>재시도</Button>} />}
      {savedPending && <Alert type="warning" message="변경은 저장됐지만 목록을 갱신하지 못했습니다. 다시 저장하지 말고 목록만 다시 불러오세요." />}
      {actionError && <Alert type="error" message="변경하지 못했습니다. 잠시 후 다시 시도하세요." />}
      {notifyFailed && <Alert type="warning" message="저장은 완료됐지만 대시보드 갱신이 실패했습니다." action={<Button onClick={notifyParent}>대시보드 다시 불러오기</Button>} />}
      <Table size="small" rowKey="id" loading={loading} dataSource={items} columns={columns} pagination={false} />
      <Modal open={editing !== null || creating} title={editing ? '의무 수정' : '의무 추가'} onCancel={saving ? undefined : closeForm} footer={null} closable={!saving}>
        {writeError && <Alert type="error" message={writeError} style={{ marginBottom: 8 }} />}
        <Form form={form} disabled={saving} layout="vertical" onFinish={handleSave}>
          {editing
            ? <Form.Item label="계좌"><Text>{accName(editing.account_id)}</Text></Form.Item>
            : <Form.Item label="계좌" name="account_id" rules={[{ required: true, message: '계좌를 선택하세요.' }]}>
                <Select placeholder="계좌 선택" aria-label="계좌 선택">
                  {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
                </Select>
              </Form.Item>
          }
          <Form.Item label="설명" name="description" rules={[
            { required: true, message: '설명을 입력하세요.' },
            { validator: (_, v) => v?.trim() ? Promise.resolve() : Promise.reject(new Error('공백만 입력할 수 없습니다.')) },
          ]}>
            <Input aria-label="설명" />
          </Form.Item>
          <Form.Item label="잔여금액" name="remaining_amount" rules={[
            { required: true, message: '금액을 입력하세요.' },
            { type: 'integer', min: 0, message: '0 이상의 정수를 입력하세요.' },
          ]}>
            <InputNumber min={0} precision={0} style={{ width: '100%' }} aria-label="잔여금액" />
          </Form.Item>
          <Form.Item label="마감일 (선택)" name="due_date" rules={[{
            validator: (_, v) => !v || validDate(v) ? Promise.resolve() : Promise.reject(new Error('유효한 날짜를 YYYY-MM-DD 형식으로 입력하세요.')),
          }]}>
            <TodayInput placeholder="YYYY-MM-DD (선택)" />
          </Form.Item>
          <Form.Item>
            <Space>
              <Button type="primary" htmlType="submit" loading={saving} disabled={saving}>저장</Button>
              <Button onClick={closeForm} disabled={saving}>취소</Button>
            </Space>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
