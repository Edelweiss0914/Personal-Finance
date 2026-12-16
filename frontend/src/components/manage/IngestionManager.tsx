import { useEffect, useState } from 'react';
import { Button, Modal, Select, Table, Tag, Typography } from 'antd';
import { getIngestionEvents, getAccounts, ingestNotification, ignoreIngestionEvent } from '../../api';
import type { ApiIngestionEvent, ApiAccount } from '../../api/types';
import { TransferReviewModal } from '../TransferReviewModal';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

const SOURCE_LABELS: Record<string, string> = {
  samsung_card: '삼성카드',
  toss_bank: '토스뱅크',
  toss_check: '토스체크',
  kb_bank: '국민은행',
  unknown: '미인식',
};

const STATUS_COLORS: Record<string, string> = {
  review: 'orange',
  processed: 'green',
  failed: 'default',
  duplicate: 'blue',
  pending: 'gold',
};

function fmtTime(iso: string) {
  return new Date(iso).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// 서버가 review_note의 ';' 구분 항목으로 넣는 내부이체 후보 코드(정확히 일치할 때만 이체 후보).
const INTERNAL_TRANSFER_CODE = 'internal_transfer_candidate';
const TRANSFER_GUIDE = '내 계좌 간 이체로 보입니다. 출금·입금 계좌를 확인한 뒤 이체 확정을 눌러 기록하세요.';

function isTransferCandidate(note: string | null): boolean {
  return (note ?? '').split(';').some(p => p.trim() === INTERNAL_TRANSFER_CODE);
}

interface Props {
  onChanged?: () => void;
}

export function IngestionManager({ onChanged }: Props) {
  const [reviewEvents, setReviewEvents] = useState<ApiIngestionEvent[]>([]);
  const [recentEvents, setRecentEvents] = useState<ApiIngestionEvent[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [targetEvent, setTargetEvent] = useState<ApiIngestionEvent | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<number | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [transferEvent, setTransferEvent] = useState<ApiIngestionEvent | null>(null);

  async function load() {
    setLoading(true);
    try {
      const [review, all, accs] = await Promise.all([
        getIngestionEvents('review'),
        getIngestionEvents(),
        getAccounts(),
      ]);
      setReviewEvents(review);
      setRecentEvents(
        all
          .filter(e => e.status !== 'review')
          .slice(0, 20)
      );
      setAccounts(accs.filter(a => a.active));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  function openCreate(event: ApiIngestionEvent) {
    setTargetEvent(event);
    setSelectedAccountId(undefined);
    setModalOpen(true);
  }

  async function handleCreate() {
    if (!targetEvent || !selectedAccountId) return;
    if (isTransferCandidate(targetEvent.review_note)) return;
    setSubmitting(true);
    try {
      await ingestNotification({
        source: targetEvent.source,
        external_key: targetEvent.external_key + '_manual',
        merchant: targetEvent.merchant,
        amount: targetEvent.amount,
        approved_at: targetEvent.approved_at,
        is_cancel: targetEvent.is_cancel,
        account_id: selectedAccountId,
      });
      setModalOpen(false);
      await load();
      onChanged?.();
    } finally {
      setSubmitting(false);
    }
  }

  async function handleIgnore(event: ApiIngestionEvent) {
    await ignoreIngestionEvent(event.id);
    await load();
    onChanged?.();
  }

  const reviewColumns = [
    {
      title: '수신시각',
      dataIndex: 'received_at',
      key: 'received_at',
      render: (v: string) => <Text style={{ fontSize: 12 }}>{fmtTime(v)}</Text>,
    },
    {
      title: '출처',
      dataIndex: 'source',
      key: 'source',
      render: (v: string) => <Tag color="orange">{SOURCE_LABELS[v] ?? v}</Tag>,
    },
    {
      title: '금액',
      dataIndex: 'amount',
      key: 'amount',
      align: 'right' as const,
      render: (v: number | null) => v != null ? fmt(v) : '-',
    },
    {
      title: '가맹점',
      dataIndex: 'merchant',
      key: 'merchant',
      render: (v: string | null) => v ?? '-',
    },
    {
      title: '검토메모',
      dataIndex: 'review_note',
      key: 'review_note',
      render: (v: string | null) => (
        <Text type="secondary" style={{ fontSize: 12 }}>
          {isTransferCandidate(v) ? TRANSFER_GUIDE : (v ?? '-')}
        </Text>
      ),
    },
    {
      title: '액션',
      key: 'actions',
      render: (_: unknown, record: ApiIngestionEvent) => (
        <span style={{ display: 'flex', gap: 8 }}>
          {!isTransferCandidate(record.review_note) && (
            <Button size="small" type="primary" onClick={() => openCreate(record)}>거래 생성</Button>
          )}
          {isTransferCandidate(record.review_note) && !record.is_cancel && (
            <Button size="small" type="primary" onClick={() => setTransferEvent(record)}>이체 확정</Button>
          )}
          <Button size="small" danger onClick={() => handleIgnore(record)}>무시</Button>
        </span>
      ),
    },
  ];

  const recentColumns = [
    {
      title: '수신시각',
      dataIndex: 'received_at',
      key: 'received_at',
      render: (v: string) => <Text style={{ fontSize: 12 }}>{fmtTime(v)}</Text>,
    },
    {
      title: '출처',
      dataIndex: 'source',
      key: 'source',
      render: (v: string) => SOURCE_LABELS[v] ?? v,
    },
    {
      title: '상태',
      dataIndex: 'status',
      key: 'status',
      render: (v: string) => <Tag color={STATUS_COLORS[v] ?? 'default'}>{v}</Tag>,
    },
    {
      title: '금액',
      dataIndex: 'amount',
      key: 'amount',
      align: 'right' as const,
      render: (v: number | null) => v != null ? fmt(v) : '-',
    },
    {
      title: '가맹점',
      dataIndex: 'merchant',
      key: 'merchant',
      render: (v: string | null) => v ?? '-',
    },
  ];

  return (
    <div>
      <div style={{ marginBottom: 20 }}>
        <Text strong style={{ fontSize: 13 }}>검토 대기 목록</Text>
        <Table
          size="small"
          loading={loading}
          dataSource={reviewEvents.map(e => ({ ...e, key: e.id }))}
          columns={reviewColumns}
          pagination={false}
          style={{ marginTop: 8 }}
          locale={{ emptyText: '검토 대기 항목 없음' }}
        />
      </div>

      <div>
        <Text strong style={{ fontSize: 13 }}>최근 처리 내역</Text>
        <Table
          size="small"
          loading={loading}
          dataSource={recentEvents.map(e => ({ ...e, key: e.id }))}
          columns={recentColumns}
          pagination={false}
          style={{ marginTop: 8 }}
          locale={{ emptyText: '처리된 항목 없음' }}
        />
      </div>

      <Modal
        open={modalOpen && !isTransferCandidate(targetEvent?.review_note ?? null)}
        title="거래 생성"
        onCancel={() => setModalOpen(false)}
        onOk={handleCreate}
        okText="생성"
        cancelText="취소"
        confirmLoading={submitting}
        okButtonProps={{ disabled: !selectedAccountId }}
      >
        {targetEvent && (
          <div style={{ marginBottom: 16 }}>
            <div><Text type="secondary">출처:</Text> {SOURCE_LABELS[targetEvent.source] ?? targetEvent.source}</div>
            <div><Text type="secondary">금액:</Text> {targetEvent.amount != null ? fmt(targetEvent.amount) : '-'}</div>
            <div><Text type="secondary">가맹점:</Text> {targetEvent.merchant ?? '-'}</div>
          </div>
        )}
        <Select
          style={{ width: '100%' }}
          placeholder="계좌 선택"
          value={selectedAccountId}
          onChange={setSelectedAccountId}
          options={accounts.map(a => ({ value: a.id, label: a.name }))}
        />
      </Modal>

      {transferEvent && (
        <TransferReviewModal
          event={transferEvent}
          accounts={accounts}
          onClose={() => setTransferEvent(null)}
          onDone={async () => {
            setTransferEvent(null);
            await load();
            onChanged?.();
          }}
        />
      )}
    </div>
  );
}
