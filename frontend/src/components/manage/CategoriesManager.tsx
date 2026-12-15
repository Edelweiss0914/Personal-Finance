import { useEffect, useState } from 'react';
import { Button, Form, Input, Modal, Select, Table, Tag, Tooltip } from 'antd';
import { Info, PlusCircle } from 'lucide-react';
import { getCategories, createCategory } from '../../api';
import { api } from '../../api/client';
import type { ApiCategory, CategoryCreate } from '../../api/types';

const KIND_LABELS: Record<string, string> = { income: '수입', expense: '지출', transfer: '이체' };
const KIND_COLORS: Record<string, string> = { income: 'green', expense: 'red', transfer: 'blue' };

const HELP = '카테고리는 거래와 예산의 분류 단위입니다.\n• 수입: 급여, 이자, 용돈 등\n• 지출: 식비, 교통, 생필품 등\n• 이체: 계좌 간 이동 (일반적으로 자동 생성)';

export function CategoriesManager() {
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiCategory | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<CategoryCreate & { name: string }>();

  async function load() {
    setLoading(true);
    try { setCategories(await getCategories()); } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setModalOpen(true); }
  function openEdit(c: ApiCategory) {
    setEditTarget(c);
    form.setFieldsValue({ name: c.name, kind: c.kind as 'income' | 'expense' | 'transfer' });
    setModalOpen(true);
  }

  async function handleSubmit(values: CategoryCreate) {
    setSubmitting(true);
    try {
      if (editTarget) {
        await api.patch(`/categories/${editTarget.id}`, { name: values.name });
      } else {
        await createCategory(values);
      }
      setModalOpen(false);
      form.resetFields();
      await load();
    } finally { setSubmitting(false); }
  }

  async function handleDelete(c: ApiCategory) {
    await api.patch(`/categories/${c.id}`, { active: false });
    await load();
  }

  const columns = [
    { title: '카테고리명', dataIndex: 'name', key: 'name' },
    {
      title: '종류', dataIndex: 'kind', key: 'kind',
      render: (v: string) => <Tag color={KIND_COLORS[v] ?? 'default'}>{KIND_LABELS[v] ?? v}</Tag>,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiCategory) => (
        <span style={{ display: 'flex', gap: 8 }}>
          <Button size="small" onClick={() => openEdit(record)}>편집</Button>
          <Button size="small" danger onClick={() => handleDelete(record)}>삭제</Button>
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
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={openCreate}>카테고리 추가</Button>
      </div>
      <Table size="small" loading={loading} dataSource={categories.map(c => ({ ...c, key: c.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title={editTarget ? '카테고리 편집' : '카테고리 추가'}
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText={editTarget ? '저장' : '추가'}
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="name" label="카테고리명" rules={[{ required: true }]}>
            <Input placeholder="식비" />
          </Form.Item>
          {!editTarget && (
            <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
              <Select>
                <Select.Option value="expense">지출</Select.Option>
                <Select.Option value="income">수입</Select.Option>
                <Select.Option value="transfer">이체</Select.Option>
              </Select>
            </Form.Item>
          )}
        </Form>
      </Modal>
    </div>
  );
}
