import { useEffect, useState } from 'react';
import { Button, Form, Input, Modal, Select, Table, Tag } from 'antd';
import { PlusCircle } from 'lucide-react';
import { getCategories, createCategory } from '../../api';
import type { ApiCategory, CategoryCreate } from '../../api/types';

const KIND_LABELS: Record<string, string> = { income: '수입', expense: '지출', transfer: '이체' };
const KIND_COLORS: Record<string, string> = { income: 'green', expense: 'red', transfer: 'blue' };

export function CategoriesManager() {
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<CategoryCreate>();

  async function load() {
    setLoading(true);
    try { setCategories(await getCategories()); } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  async function handleSubmit(values: CategoryCreate) {
    setSubmitting(true);
    try {
      await createCategory(values);
      setModalOpen(false);
      form.resetFields();
      await load();
    } finally {
      setSubmitting(false);
    }
  }

  const columns = [
    { title: '카테고리명', dataIndex: 'name', key: 'name' },
    {
      title: '종류', dataIndex: 'kind', key: 'kind',
      render: (v: string) => <Tag color={KIND_COLORS[v] ?? 'default'}>{KIND_LABELS[v] ?? v}</Tag>,
    },
  ];

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setModalOpen(true); }}>
          카테고리 추가
        </Button>
      </div>
      <Table size="small" loading={loading} dataSource={categories.map(c => ({ ...c, key: c.id }))} columns={columns} pagination={false} />

      <Modal
        open={modalOpen}
        title="카테고리 추가"
        onCancel={() => setModalOpen(false)}
        onOk={() => form.submit()}
        okText="추가"
        cancelText="취소"
        confirmLoading={submitting}
      >
        <Form form={form} layout="vertical" onFinish={handleSubmit}>
          <Form.Item name="name" label="카테고리명" rules={[{ required: true }]}>
            <Input placeholder="식비" />
          </Form.Item>
          <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
            <Select>
              <Select.Option value="expense">지출</Select.Option>
              <Select.Option value="income">수입</Select.Option>
              <Select.Option value="transfer">이체</Select.Option>
            </Select>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
