import { useEffect, useRef, useState } from 'react';
import { Button, Form, Input, Modal, Table, Tag, Tooltip } from 'antd';
import { GripVertical, Info, PlusCircle } from 'lucide-react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { getCategories, createCategory, reorderCategories } from '../../api';
import { api } from '../../api/client';
import type { ApiCategory, CategoryCreate } from '../../api/types';

const KIND_LABELS: Record<string, string> = { income: '수입', expense: '지출', transfer: '이체' };
const KIND_COLORS: Record<string, string> = { income: 'green', expense: 'red', transfer: 'blue' };
const HELP = '카테고리는 거래와 예산의 분류 단위입니다.\n• 수입: 급여, 이자, 용돈 등\n• 지출: 식비, 교통, 생필품 등\n• 이체: 계좌 간 이동\n• 드래그(⠿)로 순서 변경 가능';

interface Row extends ApiCategory { key: number }

function DragHandle({ id }: { id: number }) {
  const { attributes, listeners, setActivatorNodeRef } = useSortable({ id });
  return (
    <span
      ref={setActivatorNodeRef}
      {...attributes}
      {...listeners}
      style={{ cursor: 'grab', color: '#9ca3af', display: 'inline-flex', alignItems: 'center' }}
    >
      <GripVertical size={14} />
    </span>
  );
}

function SortableRow({ children, id, ...props }: React.HTMLAttributes<HTMLTableRowElement> & { id: number }) {
  const { setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <tr
      ref={setNodeRef}
      {...props}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
      }}
    >
      {children}
    </tr>
  );
}

export function CategoriesManager() {
  const [categories, setCategories] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiCategory | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<CategoryCreate & { name: string }>();
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  async function load() {
    setLoading(true);
    try {
      const cats = await getCategories();
      setCategories(cats.map(c => ({ ...c, key: c.id })));
    } finally { setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  function openCreate() { setEditTarget(null); form.resetFields(); setModalOpen(true); }
  function openEdit(c: ApiCategory) {
    setEditTarget(c);
    form.setFieldsValue({ name: c.name });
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

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    setCategories(prev => {
      const oldIdx = prev.findIndex(c => c.id === active.id);
      const newIdx = prev.findIndex(c => c.id === over.id);
      const next = arrayMove(prev, oldIdx, newIdx);
      // debounce API call
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        reorderCategories(next.map((c, i) => ({ id: c.id, sort_order: i })));
      }, 500);
      return next;
    });
  }

  const columns = [
    {
      title: '', key: 'drag', width: 32,
      render: (_: unknown, record: Row) => <DragHandle id={record.id} />,
    },
    { title: '카테고리명', dataIndex: 'name', key: 'name' },
    {
      title: '종류', dataIndex: 'kind', key: 'kind',
      render: (v: string) => <Tag color={KIND_COLORS[v] ?? 'default'}>{KIND_LABELS[v] ?? v}</Tag>,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: Row) => (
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

      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={categories.map(c => c.id)} strategy={verticalListSortingStrategy}>
          <Table
            size="small"
            loading={loading}
            dataSource={categories}
            columns={columns}
            pagination={false}
            components={{
              body: {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                row: (props: any) => <SortableRow id={Number(props['data-row-key'])} {...props} />,
              },
            }}
          />
        </SortableContext>
      </DndContext>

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
              <Input.Group>
                <Form.Item name="kind" noStyle>
                  <select style={{ width: '100%', padding: '4px 8px', border: '1px solid #d9d9d9', borderRadius: 6 }}>
                    <option value="">선택</option>
                    <option value="expense">지출</option>
                    <option value="income">수입</option>
                    <option value="transfer">이체</option>
                  </select>
                </Form.Item>
              </Input.Group>
            </Form.Item>
          )}
        </Form>
      </Modal>
    </div>
  );
}
