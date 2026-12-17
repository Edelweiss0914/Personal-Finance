import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, Modal, Table, Tag, Tooltip } from 'antd';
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
import { getCategories, createCategory, updateCategory, reorderCategories } from '../../api';
import { api, ApiError } from '../../api/client';
import type { ApiCategory, CategoryCreate } from '../../api/types';

const KIND_LABELS: Record<string, string> = { income: '수입', expense: '지출', transfer: '이체' };
const KIND_COLORS: Record<string, string> = { income: 'green', expense: 'red', transfer: 'blue' };
const HELP = '카테고리는 거래와 예산의 분류 단위입니다.\n• 수입: 급여, 이자, 용돈 등\n• 지출: 식비, 교통, 생필품 등\n• 이체: 계좌 간 이동\n• 필수예산: 체크한 카테고리의 이번 기간 남은 예산은 자유 사용 가능액에서 미리 빼 둡니다\n• 드래그(⠿)로 순서 변경 가능';
const ESSENTIAL_HINT = '월세·식비처럼 꼭 써야 하는 지출에 체크합니다. 체크한 카테고리의 남은 예산만큼은 자유 사용 가능액에서 빠집니다. 저장하면 대시보드 계산에 바로 쓰입니다.';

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
    if (e.status === 422) return '서버가 입력값을 받아들이지 않았습니다. 입력을 확인하세요. (입력은 그대로 두었습니다)';
  }
  return '저장하지 못했습니다. 입력은 그대로 두었으니 잠시 후 다시 시도하세요.';
}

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

export function CategoriesManager({ onChanged }: { onChanged?: () => void } = {}) {
  const [categories, setCategories] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiCategory | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<CategoryCreate & { name: string }>();
  const [saveError, setSaveError] = useState<string | null>(null);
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

  function openCreate() { setEditTarget(null); setSaveError(null); form.resetFields(); setModalOpen(true); }
  function openEdit(c: ApiCategory) {
    setEditTarget(c);
    setSaveError(null);
    form.setFieldsValue({ name: c.name, kind: c.kind, is_essential: c.is_essential === true });
    setModalOpen(true);
  }

  async function handleSubmit(values: CategoryCreate) {
    setSubmitting(true);
    setSaveError(null);
    try {
      const isEssential = values.is_essential === true;
      if (editTarget) {
        await updateCategory(editTarget.id, { name: values.name, kind: values.kind, is_essential: isEssential });
      } else {
        await createCategory({ ...values, is_essential: isEssential });
      }
      setModalOpen(false);
      form.resetFields();
      await load();
      onChanged?.();
    } catch (e) {
      // 창과 입력값을 그대로 두고 이유만 알린다.
      setSaveError(saveErrorMessage(e));
    } finally { setSubmitting(false); }
  }

  async function handleDelete(c: ApiCategory) {
    await api.patch(`/categories/${c.id}`, { active: false });
    await load();
    onChanged?.();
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
      title: '필수예산', dataIndex: 'is_essential', key: 'is_essential',
      render: (v: boolean | undefined) => v ? <Tag color="blue">필수예산</Tag> : null,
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
          {saveError && <Alert type="error" showIcon message={saveError} style={{ marginBottom: 12 }} />}
          <Form.Item name="name" label="카테고리명" rules={[{ required: true }]}>
            <Input placeholder="식비" />
          </Form.Item>
          <Form.Item name="kind" label="종류" rules={[{ required: !editTarget }]}>
            <select style={{ width: '100%', padding: '4px 8px', border: '1px solid #d9d9d9', borderRadius: 6 }}>
              <option value="">선택</option>
              <option value="expense">지출</option>
              <option value="income">수입</option>
              <option value="transfer">이체</option>
            </select>
          </Form.Item>
          <Form.Item name="is_essential" valuePropName="checked" initialValue={false} extra={ESSENTIAL_HINT}>
            <Checkbox>필수예산(기타 확보 예산에 포함)</Checkbox>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
