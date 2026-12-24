import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Dropdown, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { Info, PlusCircle } from 'lucide-react';
import { getAllTransactions, createTransaction, updateTransaction, deleteTransaction, reverseTransaction, getTransactionRefunds, getAccounts, getCategories, getBudgetCorrectionOperation } from '../../api';
import { TodayInput } from '../TodayInput';
import { ApiError, newRequestKey, apiErrorDetail } from '../../api/client';
import type { ApiTransaction, ApiAccount, ApiCategory, ApiCorrectionOperation, TransactionCreate } from '../../api/types';

const { Text } = Typography;

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }
function fmtSigned(n: number) { return n > 0 ? `+${fmt(n)}` : n < 0 ? `-${fmt(-n)}` : fmt(0); }

/** 같은 내용인지 비교하는 지문: 값이 없는 칸(undefined·빈 문자열)은 보내지 않는 칸과 같다. */
function fingerprint(obj: Record<string, unknown>): string {
  return JSON.stringify(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '').sort(([a], [b]) => a.localeCompare(b)));
}

/** 거래 저장·수정·삭제 뒤 마감된 예산 기간에 생긴 일을 사용자에게 알리는 문구. 영향이 없으면 null. */
interface CorrectionNotice { type: 'success' | 'info' | 'warning'; lines: string[] }

const STALE_CATEGORY = '분류가 현재 저장된 분류와 달라';

const KIND_LABELS: Record<string, { label: string; color: string }> = {
  income:            { label: '수입',    color: 'green'  },
  expense:           { label: '지출',    color: 'red'    },
  internal_transfer: { label: '이체',    color: 'blue'   },
  card_payment:      { label: '카드대금 납부', color: 'purple' },
};

const HELP = '거래 종류별 계좌 선택 방법:\n• 수입: 입금받는 계좌 1개\n• 지출: 출금되는 계좌 1개\n• 이체: 출금 계좌 → 입금 계좌\n• 카드대금 납부: 현금 출금 계좌 + 카드 계좌 (소비·예산 사용에 포함되지 않음)\n편집: 가맹점·메모·카테고리만 수정 가능\n환불: 지출의 \'환불 기록\'으로 이미 받은 환불을 원거래에 연결해 기록 (수입·이체·카드대금 납부는 전액 취소만. 지출 환불은 달·급여기간이 달라도 기록할 수 있으며 환불을 받은 날짜의 달·급여기간에서 차감됨. 환불일이 마감된 기간이거나 기간이 겹치면 저장되지 않음)\n환불이 연결된 거래는 단독으로 편집·삭제할 수 없음';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 화면이 실행 중인 환경(브라우저)의 로컬 오늘 날짜 YYYY-MM-DD. UTC가 아니다. */
function localToday(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** 환불로 이미 원장·이력이 연결된 거래 (환불 행 또는 환불이 연결된 원거래). 단독 편집·삭제 불가. */
function isRefundLinked(t: ApiTransaction): boolean {
  return t.original_id !== null || (t.refund_count ?? 0) > 0;
}

/** 환불·취소를 새로 기록할 수 있는 원거래인가. 완료된 거래·환불 행·연결 없는 옛 취소는 제외. */
function remainingRefundable(t: ApiTransaction): number {
  if (t.original_id !== null || t.unconfirmed_cancel || t.status === 'cancelled') return 0;
  return t.remaining_refundable ?? t.amount;
}

export function TransactionsManager({ onChanged }: { onChanged?: () => void }) {
  const [transactions, setTransactions] = useState<ApiTransaction[]>([]);
  const [accounts, setAccounts] = useState<ApiAccount[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  // 이력 표시 전용: 비활성 분류도 ID·이름을 유지한다(새 선택 목록은 활성 categories만 쓴다).
  const [historyCategories, setHistoryCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterStart, setFilterStart] = useState('');
  const [filterEnd, setFilterEnd] = useState('');
  const [filterKind, setFilterKind] = useState<string | undefined>(undefined);
  const [filterCategory, setFilterCategory] = useState<number | undefined>(undefined);
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiTransaction | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // 행 작업 메뉴: 열린 행, 확인을 기다리는 삭제/전액 취소, 진행 중 표시(재진입 차단).
  const [menuRowId, setMenuRowId] = useState<number | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{ type: 'delete' | 'cancel'; id: number } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const actionBusyRef = useRef(false);
  // Synchronous in-flight guard: state updates lag behind a second submit/click in the same tick.
  const submittingRef = useRef(false);
  const [createForm] = Form.useForm<TransactionCreate>();
  const [editForm] = Form.useForm<{ merchant: string; memo: string; category_id: number }>();
  const kind = Form.useWatch('kind', createForm);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [refundTarget, setRefundTarget] = useState<ApiTransaction | null>(null);
  const [refundMode, setRefundMode] = useState<'full' | 'partial'>('full');
  const [refundAmount, setRefundAmount] = useState<number | null>(null);
  const [refundDate, setRefundDate] = useState('');
  const [refundHistory, setRefundHistory] = useState<ApiTransaction[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  const [modalError, setModalError] = useState<string | null>(null);
  // 환불 저장 후 결과 안내: 예산 반영 여부를 숨기지 않는다.
  const [refundNotice, setRefundNotice] = useState<{ type: 'success' | 'warning'; text: string } | null>(null);
  // 마감된 예산 기간에 미친 영향(반영·영향 없음·보류). 거래 저장 성공과 예산 반영 보류를 구분해 보여준다.
  const [correctionNotice, setCorrectionNotice] = useState<CorrectionNotice | null>(null);
  // 같은 쓰기의 재시도에는 같은 키·같은 내용, 다른 쓰기에는 새 키. 성공하면 비운다.
  const pendingKeys = useRef(new Map<string, { fp: string; key: string }>());
  function keyFor(scope: string, fp: string): string {
    const cur = pendingKeys.current.get(scope);
    if (cur && cur.fp === fp) return cur.key;
    const key = newRequestKey();
    pendingKeys.current.set(scope, { fp, key });
    return key;
  }
  // StrictMode runs effect cleanup and then the effect again; re-arm the flag on every run.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function describeError(e: unknown): string {
    if (e instanceof ApiError) {
      // 서버의 사유(detail)가 문자열이면 그대로 보여준다.
      let reason = e.message;
      try {
        const parsed = JSON.parse(e.message) as { detail?: unknown };
        if (typeof parsed.detail === 'string') reason = parsed.detail;
      } catch { /* not JSON: keep the raw text */ }
      const base = `서버 응답 ${e.status}: ${reason.slice(0, 200)}`;
      // 오래된 화면의 분류 변경: 아무것도 저장되지 않았으니 목록을 새로 확인하도록 안내한다.
      if (e.status === 409 && reason.includes(STALE_CATEGORY)) {
        return `${base} — 다른 화면에서 분류가 바뀌었습니다. 목록을 다시 읽었으니 창을 닫고 편집을 다시 열어 현재 분류를 확인한 뒤 저장하세요.`;
      }
      return base;
    }
    // Network-level failure: the server may or may not have processed the request.
    return '서버 처리 여부를 확인하지 못했습니다. 목록을 다시 조회해 확인한 뒤 필요할 때만 다시 시도하세요.';
  }

  /** Returns true when all three lists were refreshed. A late, older response never overwrites a newer one. */
  async function load(): Promise<boolean> {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [txs, accs, cats, hist] = await Promise.all([
        getAllTransactions(200), // 모든 페이지를 읽는다. 일부 페이지 실패는 오류로 전파된다.
        getAccounts(),
        getCategories(),
        getCategories(undefined, { includeInactive: true }),
      ]);
      if (!mounted.current || seq !== loadSeq.current) return true;
      setTransactions(txs);
      setAccounts(accs.filter((a: ApiAccount) => a.active));
      setCategories(cats);
      setHistoryCategories(hist);
      setLoadedOnce(true);
      setLoadError(null);
      return true;
    } catch (e) {
      if (mounted.current && seq === loadSeq.current) setLoadError(describeError(e));
      return false;
    } finally {
      if (mounted.current && seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  /**
   * Run a write. On failure keep the user's input and report; on success always
   * notify the parent, then refresh. A refresh failure after a successful write is
   * reported separately and the write is never re-sent.
   */
  async function runWrite(label: string, write: () => Promise<unknown>, inModal = false): Promise<boolean> {
    setActionError(null);
    setModalError(null);
    try {
      await write();
    } catch (e) {
      const msg = `${label} 실패: ${describeError(e)}`;
      if (mounted.current) { if (inModal) setModalError(msg); else setActionError(msg); }
      return false;
    }
    // The server write has succeeded; nothing below may turn it into a "save failed".
    let refreshed = false;
    try { refreshed = await load(); } catch { refreshed = false; }
    if (mounted.current && !refreshed) {
      setActionError(`${label}은(는) 처리됐으나 목록 재조회에 실패했습니다. 화면의 목록이 최신이 아닐 수 있습니다.`);
    }
    try {
      await onChanged?.();
    } catch (e) {
      console.error('onChanged callback failed after a successful write', e);
    }
    return true;
  }

  /** 영수증(events)을 사용자 문구로. 마감 기간에 영향이 없으면 null. replayed면 새로 반영하지 않았음을 먼저 알린다. */
  function describeCorrection(verb: '저장' | '삭제', op: ApiCorrectionOperation | null | undefined): CorrectionNotice | null {
    if (!op || !Array.isArray(op.events) || op.events.length === 0) return null;
    const lines: string[] = [];
    let type: CorrectionNotice['type'] = 'info';
    if (op.replayed) lines.push('이미 처리된 같은 요청이라 이전 결과를 보여줍니다. 다시 반영하지 않았습니다.');
    for (const ev of op.events) {
      const cat = historyNames.get(ev.category_id) ?? `분류 #${ev.category_id}`;
      const usage = `${cat}의 마감 기간 순사용이 ${fmt(ev.usage_before)} → ${fmt(ev.usage_after)}로 바뀌었습니다`;
      if (ev.status === 'held') {
        type = 'warning';
        lines.push(`거래는 ${verb}되었습니다. 지난 마감 기간 ${usage}. 예산 반영은 보류되었습니다 — ${ev.message ?? '사유를 받지 못했습니다.'} 예산 관리 > 기간 상세의 '미반영 차액 다시 확인'으로 다시 확인할 수 있습니다.`);
      } else if (ev.status === 'applied') {
        if (type !== 'warning') type = 'success';
        lines.push(`거래가 ${verb}되었습니다. 지난 마감 기간 ${usage}. 현재 기간 예산에 ${fmtSigned(ev.applied_amount)} 반영되었습니다 (원래 마감 기록은 그대로 보존됩니다).`);
      } else {
        lines.push(`거래가 ${verb}되었습니다. 지난 마감 기간 ${usage}. 이월액은 달라지지 않아 현재 기간 예산은 그대로입니다.`);
      }
    }
    return { type, lines };
  }

  async function handleCreate(values: TransactionCreate) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      // 응답이 유실돼 같은 내용을 다시 보내면 같은 키라 서버가 첫 결과를 돌려준다. 내용이 다르면 새 키.
      const body: TransactionCreate = { ...values, request_key: keyFor('create', fingerprint(values as unknown as Record<string, unknown>)) };
      const saved: { row?: ApiTransaction } = {};
      setCorrectionNotice(null);
      const ok = await runWrite('거래 추가', async () => { saved.row = await createTransaction(body); }, true);
      if (ok && mounted.current) {
        pendingKeys.current.delete('create');
        setCorrectionNotice(describeCorrection('저장', saved.row?.budget_correction));
        setCreateOpen(false);
        createForm.resetFields();
      }
    } finally { submittingRef.current = false; if (mounted.current) setSubmitting(false); }
  }

  async function handleEdit(values: { merchant: string; memo: string; category_id?: number | null }) {
    if (!editTarget || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      // 분류 세 가지를 구분한다: 변경 안 함(키 생략) / 비우기(명시 null) / 다른 분류로 변경(값).
      const shown = editTarget.category_id ?? null;
      const chosen = values.category_id ?? null;
      const patch = {
        merchant: values.merchant || undefined,
        memo: values.memo || undefined,
        ...(chosen !== shown ? { category_id: chosen } : {}),
        // 화면이 본 분류. 원래 미분류였으면 명시 null — 그사이 다른 곳에서 분류가 붙었다면 서버가 409로 막는다.
        expected_category_id: shown,
      };
      const scope = `edit:${editTarget.id}`;
      const body = { ...patch, request_key: keyFor(scope, fingerprint(patch)) };
      const saved: { row?: ApiTransaction } = {};
      setCorrectionNotice(null);
      const ok = await runWrite('거래 편집', async () => {
        try {
          saved.row = await updateTransaction(editTarget.id, body);
        } catch (e) {
          if (e instanceof ApiError && e.status === 409 && (apiErrorDetail(e) ?? '').includes(STALE_CATEGORY)) void load();
          throw e;
        }
      }, true);
      if (ok && mounted.current) {
        pendingKeys.current.delete(scope);
        setCorrectionNotice(describeCorrection('저장', saved.row?.budget_correction));
        setEditTarget(null);
        editForm.resetFields();
      }
    } finally { submittingRef.current = false; if (mounted.current) setSubmitting(false); }
  }

  async function handleDelete(id: number) {
    const scope = `delete:${id}`;
    const key = keyFor(scope, '');
    setCorrectionNotice(null);
    const ok = await runWrite('거래 삭제', () => deleteTransaction(id, key));
    if (!ok) return;
    pendingKeys.current.delete(scope);
    // 204에는 본문이 없다. 마감 기간에 미친 영향은 저장된 영수증에서 읽는다. 읽기 실패는 삭제 실패가 아니다.
    try {
      const op = await getBudgetCorrectionOperation(key);
      if (mounted.current) setCorrectionNotice(describeCorrection('삭제', op));
    } catch {
      if (mounted.current) setCorrectionNotice({ type: 'warning', lines: ['삭제는 완료되었습니다. 마감 기간 정정 결과를 읽지 못했습니다. 삭제를 다시 보내지 않았으니 예산 관리의 정정 이력에서 확인하세요.'] });
    }
  }

  /** 수입·이체·카드대금 납부: 부분환불 없이 전액 취소만. 확인한 남은 금액을 함께 보낸다. */
  async function handleFullCancel(tx: ApiTransaction) {
    const today = localToday();
    await runWrite('취소/환불', () => reverseTransaction(tx.id, { occurred_on: today, expected_remaining: remainingRefundable(tx) }));
  }

  /** 삭제·전액 취소 진행 중에는 다른 작업이 겹치지 않게 막는다. */
  async function runAction(fn: () => Promise<void>) {
    if (actionBusyRef.current || submittingRef.current) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    try { await fn(); } finally { actionBusyRef.current = false; if (mounted.current) setActionBusy(false); }
  }

  function openRefund(tx: ApiTransaction) {
    if (submittingRef.current) return;
    setModalError(null);
    setRefundMode('full');
    setRefundAmount(null);
    setRefundDate(localToday());
    setRefundHistory(null);
    setHistoryError(null);
    setRefundTarget(tx);
    if ((tx.refund_count ?? 0) > 0) {
      getTransactionRefunds(tx.id)
        .then(rows => { if (mounted.current) setRefundHistory(rows); })
        .catch(e => { if (mounted.current) setHistoryError(describeError(e)); });
    }
  }

  async function handleRefundSubmit() {
    if (!refundTarget || submittingRef.current) return;
    const remaining = remainingRefundable(refundTarget);
    if (!DATE_RE.test(refundDate)) { setModalError('환불일을 YYYY-MM-DD 형식으로 입력하세요.'); return; }
    let amount: number | undefined;
    if (refundMode === 'partial') {
      if (refundAmount === null || !Number.isInteger(refundAmount) || refundAmount < 1 || refundAmount > remaining) {
        setModalError(`환불 금액은 1원 이상 남은 환불 가능액(${fmt(remaining)}) 이하의 정수여야 합니다.`);
        return;
      }
      amount = refundAmount;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const body = amount === undefined
        ? { occurred_on: refundDate, expected_remaining: remaining }
        : { occurred_on: refundDate, amount, expected_remaining: remaining };
      setRefundNotice(null);
      const saved: { row?: ApiTransaction } = {};
      const ok = await runWrite('취소/환불', async () => { saved.row = await reverseTransaction(refundTarget.id, body); }, true);
      if (ok && mounted.current) {
        setRefundTarget(null);
        if (saved.row?.budget_applied === false) {
          setRefundNotice({ type: 'warning', text: `환불 기록은 저장되었습니다. ${saved.row?.budget_note ?? '예산에는 반영되지 않았습니다.'}` });
        } else if (saved.row?.budget_applied === true) {
          setRefundNotice({ type: 'success', text: '환불 기록이 저장되었습니다. 환불일 기간의 예산에 반영되었습니다 (원래 기간의 예산·마감은 그대로입니다).' });
        }
      }
    } finally { submittingRef.current = false; if (mounted.current) setSubmitting(false); }
  }

  function openEdit(tx: ApiTransaction) {
    // While a save is in flight the open modal owns the request; do not retarget or reset it.
    if (submittingRef.current) return;
    setModalError(null);
    setEditTarget(tx);
    editForm.setFieldsValue({
      merchant: tx.merchant ?? '',
      memo: tx.memo ?? '',
      category_id: tx.category_id ?? undefined,
    });
  }

  const historyNames = new Map([...categories, ...historyCategories].map(c => [c.id, c.active === false ? `${c.name} (비활성)` : c.name] as [number, string]));
  const accountMap = new Map(accounts.map(a => [a.id, a.name]));

  const filteredTransactions = useMemo(() => {
    return transactions.filter(t => {
      if (filterStart && t.occurred_on < filterStart) return false;
      if (filterEnd && t.occurred_on > filterEnd) return false;
      if (filterKind && t.kind !== filterKind) return false;
      if (filterCategory !== undefined && t.category_id !== filterCategory) return false;
      return true;
    });
  }, [transactions, filterStart, filterEnd, filterKind, filterCategory]);

  const needsAccount = kind === 'income' || kind === 'expense';
  const needsFromTo = kind === 'internal_transfer';
  const needsCard = kind === 'card_payment';

  const columns = [
    { title: '날짜', dataIndex: 'occurred_on', key: 'occurred_on', width: 100 },
    {
      title: '종류', dataIndex: 'kind', key: 'kind', width: 90,
      render: (v: string) => {
        const cfg = KIND_LABELS[v] ?? { label: v, color: 'default' };
        return <Tag color={cfg.color}>{cfg.label}</Tag>;
      },
    },
    {
      title: '금액', dataIndex: 'amount', key: 'amount', align: 'right' as const,
      render: (v: number, record: ApiTransaction) => (
        <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
          <Text style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>
          {record.original_id === null && (record.refunded_amount ?? 0) > 0 && (
            <Text type="secondary" style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>전체 환불 반영 후 {fmt(record.net_amount ?? 0)}</Text>
          )}
        </span>
      ),
    },
    {
      title: '상태', key: 'refund_status',
      render: (_: unknown, record: ApiTransaction) => {
        if (record.original_id !== null) {
          return <span><Tag color="geekblue">환불 내역</Tag><Text type="secondary">원거래 #{record.original_id}</Text></span>;
        }
        if (record.unconfirmed_cancel) {
          return <Tag color="orange">미연결 취소 · 합계 미확정</Tag>;
        }
        if (record.status === 'partial_refund') {
          return (
            <span style={{ display: 'flex', flexDirection: 'column' }}>
              <Tag color="gold" style={{ width: 'fit-content' }}>부분환불</Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>환불 {fmt(record.refunded_amount ?? 0)} · 남음 {fmt(record.remaining_refundable ?? 0)}</Text>
            </span>
          );
        }
        if (record.status === 'cancelled') return <Tag color="default">전액취소/환불 완료</Tag>;
        return <Text type="secondary">-</Text>;
      },
    },
    {
      title: '카테고리', dataIndex: 'category_id', key: 'category_id',
      render: (v: number | null) => v ? (historyNames.get(v) ?? `#${v}`) : <Text type="secondary">-</Text>,
    },
    {
      title: '계좌', dataIndex: 'ledger_entries', key: 'account',
      render: (entries: { account_id: number }[]) =>
        entries[0] ? (accountMap.get(entries[0].account_id) ?? `#${entries[0].account_id}`) : '-',
    },
    {
      title: '가맹점', dataIndex: 'merchant', key: 'merchant',
      render: (v: string | null) => v ?? <Text type="secondary">-</Text>,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: ApiTransaction) => {
        const linked = isRefundLinked(record);
        const remaining = remainingRefundable(record);
        const busy = submitting || actionBusy;
        const linkedNote = linked ? '환불 내역에 연결된 거래는 단독으로 편집·삭제할 수 없습니다.' : undefined;
        const items = [
          { key: 'edit', label: '편집', disabled: linked, title: linkedNote },
          ...(remaining > 0 && record.kind === 'expense' ? [{ key: 'refund', label: '환불 기록' }] : []),
          ...(remaining > 0 && record.kind !== 'expense' ? [{ key: 'cancel', label: '전액 취소' }] : []),
          { key: 'delete', label: '삭제', danger: true, disabled: linked, title: linkedNote },
        ];
        const onSelect = (key: string) => {
          setMenuRowId(null);
          if (busy || submittingRef.current || actionBusyRef.current) return;
          if (key === 'edit') openEdit(record);
          else if (key === 'refund') openRefund(record);
          else if (key === 'cancel') setPendingConfirm({ type: 'cancel', id: record.id });
          else if (key === 'delete') setPendingConfirm({ type: 'delete', id: record.id });
        };
        const mine = pendingConfirm?.id === record.id ? pendingConfirm : null;
        const isCancel = mine?.type === 'cancel';
        const onConfirm = () => {
          setPendingConfirm(null);
          if (!mine) return;
          void runAction(() => (mine.type === 'cancel' ? handleFullCancel(record) : handleDelete(record.id)));
        };
        return (
          <Popconfirm
            open={mine !== null}
            title={isCancel
              ? '전액 취소를 기록합니다. 원래 계좌의 잔액이 복구되며 소비·예산 사용에는 영향이 없습니다.'
              : '거래를 삭제하시겠습니까? 잔액에 반영됩니다.'}
            onConfirm={onConfirm}
            onCancel={() => setPendingConfirm(null)}
            onOpenChange={o => { if (!o) setPendingConfirm(null); }}
            okText={isCancel ? '전액 취소' : '삭제'}
            cancelText={isCancel ? '아니오' : '취소'}
            okButtonProps={{ danger: !isCancel }}
          >
            <span>
              <Dropdown
                trigger={['click']}
                open={menuRowId === record.id && !busy}
                onOpenChange={o => setMenuRowId(o && !busy ? record.id : null)}
                menu={{ items, onClick: ({ key }) => onSelect(key) }}
              >
                <Button size="small" disabled={busy} aria-haspopup="menu">더보기</Button>
              </Dropdown>
            </span>
          </Popconfirm>
        );
      },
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
        <Button type="primary" disabled={!loadedOnce || submitting} icon={<PlusCircle size={14} />} onClick={() => { if (submittingRef.current) return; createForm.resetFields(); setModalError(null); setCreateOpen(true); }}>
          거래 추가
        </Button>
      </div>

      {loadError && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={loadedOnce ? '최신 거래를 불러오지 못했습니다. 아래 목록은 이전에 불러온 자료입니다.' : '거래를 불러오지 못했습니다. 빈 장부가 아닙니다.'}
          description={loadError}
          action={<Button size="small" onClick={() => void load()}>다시 조회</Button>}
        />
      )}
      {actionError && (
        <Alert type="warning" showIcon closable style={{ marginBottom: 12 }} message={actionError} onClose={() => setActionError(null)} />
      )}
      {refundNotice && (
        <Alert type={refundNotice.type} showIcon closable style={{ marginBottom: 12 }} message={refundNotice.text} onClose={() => setRefundNotice(null)} />
      )}
      {correctionNotice && (
        <Alert
          data-testid="correction-notice" type={correctionNotice.type} showIcon closable style={{ marginBottom: 12 }}
          message={<div>{correctionNotice.lines.map(l => <div key={l}>{l}</div>)}</div>}
          onClose={() => setCorrectionNotice(null)}
        />
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12, alignItems: 'center' }}>
        <Input
          placeholder="시작일 (YYYY-MM-DD)"
          value={filterStart}
          onChange={e => setFilterStart(e.target.value)}
          style={{ width: 160 }}
          allowClear
        />
        <Input
          placeholder="종료일 (YYYY-MM-DD)"
          value={filterEnd}
          onChange={e => setFilterEnd(e.target.value)}
          style={{ width: 160 }}
          allowClear
        />
        <Select
          placeholder="종류 전체"
          value={filterKind}
          onChange={v => setFilterKind(v)}
          allowClear
          style={{ width: 120 }}
        >
          <Select.Option value="income">수입</Select.Option>
          <Select.Option value="expense">지출</Select.Option>
          <Select.Option value="internal_transfer">이체</Select.Option>
          <Select.Option value="card_payment">카드대금 납부</Select.Option>
        </Select>
        <Select
          placeholder="카테고리 전체"
          value={filterCategory}
          onChange={v => setFilterCategory(v)}
          allowClear
          style={{ width: 160 }}
        >
          {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
        </Select>
        <Button
          onClick={() => { setFilterStart(''); setFilterEnd(''); setFilterKind(undefined); setFilterCategory(undefined); }}
        >
          초기화
        </Button>
      </div>

      <Table
        size="small"
        loading={loading}
        dataSource={filteredTransactions.map(t => ({ ...t, key: t.id }))}
        columns={columns}
        pagination={{ pageSize: 20, size: 'small' }}
        scroll={{ x: 'max-content' }}
      />

      {/* Create modal */}
      <Modal open={createOpen} title="거래 추가" closable={!submitting} keyboard={!submitting} cancelButtonProps={{ disabled: submitting }} onCancel={() => { if (submittingRef.current) return; setCreateOpen(false); setModalError(null); }} onOk={() => createForm.submit()} okText="추가" cancelText="취소" confirmLoading={submitting}>
        {modalError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={modalError} />}
        <Form form={createForm} layout="vertical" onFinish={handleCreate}>
          <Form.Item name="kind" label="종류" rules={[{ required: true }]}>
            <Select placeholder="선택">
              <Select.Option value="income">수입</Select.Option>
              <Select.Option value="expense">지출</Select.Option>
              <Select.Option value="internal_transfer">이체</Select.Option>
              <Select.Option value="card_payment">카드대금 납부</Select.Option>
            </Select>
          </Form.Item>
          <Form.Item name="occurred_on" label="날짜 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <TodayInput />
          </Form.Item>
          <Form.Item name="amount" label="금액 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={1} />
          </Form.Item>
          {needsAccount && (
            <Form.Item name="account_id" label="계좌" rules={[{ required: true }]}>
              <Select placeholder="계좌 선택">
                {accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}
              </Select>
            </Form.Item>
          )}
          {needsFromTo && (
            <>
              <Form.Item name="from_account_id" label="출금 계좌" rules={[{ required: true }]}>
                <Select>{accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
              <Form.Item name="to_account_id" label="입금 계좌" rules={[{ required: true }]}>
                <Select>{accounts.map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
            </>
          )}
          {needsCard && (
            <>
              <Form.Item name="from_account_id" label="출금 계좌 (현금)" rules={[{ required: true }]}>
                <Select>{accounts.filter(a => a.kind !== 'card').map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
              <Form.Item name="card_account_id" label="카드 계좌" rules={[{ required: true }]}>
                <Select>{accounts.filter(a => a.kind === 'card').map(a => <Select.Option key={a.id} value={a.id}>{a.name}</Select.Option>)}</Select>
              </Form.Item>
            </>
          )}
          <Form.Item name="category_id" label="카테고리">
            <Select allowClear placeholder="선택 (선택사항)">
              {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="merchant" label="가맹점">
            <Input placeholder="스타벅스" />
          </Form.Item>
          <Form.Item name="memo" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>

      {/* Refund modal: shows the server's confirmed numbers; nothing is added or subtracted on screen */}
      <Modal
        open={refundTarget !== null}
        title="환불 기록"
        closable={!submitting}
        keyboard={!submitting}
        cancelButtonProps={{ disabled: submitting }}
        onCancel={() => { if (submittingRef.current) return; setRefundTarget(null); setModalError(null); }}
        onOk={() => void handleRefundSubmit()}
        okText="기록 저장"
        cancelText="닫기"
        confirmLoading={submitting}
      >
        {refundTarget && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Text type="secondary">이미 받은 환불을 장부에 기록하는 기능입니다. 실제 금융기관에 환불을 요청하지 않습니다.</Text>
            <Text type="secondary">환불은 받은 날짜의 달·급여기간에서 차감됩니다. 원래 기간의 소비·예산은 바뀌지 않으며, 환불일이 이미 마감된 기간이거나 기간이 겹치면 저장되지 않습니다.</Text>
            {modalError && <Alert type="error" showIcon message={modalError} />}
            <div>
              <div>원금: {fmt(refundTarget.amount)} · 계좌: {accountMap.get(refundTarget.ledger_entries[0]?.account_id) ?? '-'}</div>
              <div>누적 환불: {fmt(refundTarget.refunded_amount ?? 0)}</div>
              <div>남은 환불 가능액: {fmt(remainingRefundable(refundTarget))}</div>
              <div>전체 환불 반영 후 금액: {fmt(refundTarget.net_amount ?? remainingRefundable(refundTarget))}</div>
            </div>
            {(refundTarget.refund_count ?? 0) > 0 && (
              <div>
                <Text strong>연결된 환불 이력</Text>
                {historyError && <Alert type="warning" showIcon message={`이력을 불러오지 못했습니다. ${historyError}`} />}
                {refundHistory === null && !historyError && <div><Text type="secondary">불러오는 중…</Text></div>}
                {refundHistory?.map(h => (
                  <div key={h.id}><Text>{`${h.occurred_on} · ${fmt(h.amount)} (환불 #${h.id})`}</Text></div>
                ))}
              </div>
            )}
            <Radio.Group value={refundMode} onChange={e => { setRefundMode(e.target.value as 'full' | 'partial'); setModalError(null); }} disabled={submitting}>
              <Radio value="full">남은 전액</Radio>
              <Radio value="partial">부분 금액</Radio>
            </Radio.Group>
            {refundMode === 'partial' && (
              <InputNumber
                style={{ width: '100%' }}
                min={1}
                max={remainingRefundable(refundTarget)}
                precision={0}
                placeholder="환불 받은 금액 (원)"
                value={refundAmount}
                onChange={v => setRefundAmount(typeof v === 'number' ? v : null)}
                disabled={submitting}
              />
            )}
            <div>
              <div>실제 환불일 (YYYY-MM-DD)</div>
              <TodayInput value={refundDate} onChange={setRefundDate} />
            </div>
          </div>
        )}
      </Modal>

      {/* Edit modal */}
      <Modal open={editTarget !== null} title="거래 편집" closable={!submitting} keyboard={!submitting} cancelButtonProps={{ disabled: submitting }} onCancel={() => { if (submittingRef.current) return; setEditTarget(null); setModalError(null); }} onOk={() => editForm.submit()} okText="저장" cancelText="취소" confirmLoading={submitting}>
        {modalError && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={modalError} />}
        <Form form={editForm} layout="vertical" onFinish={handleEdit}>
          <Form.Item name="category_id" label="카테고리">
            <Select allowClear placeholder="선택">
              {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="merchant" label="가맹점">
            <Input />
          </Form.Item>
          <Form.Item name="memo" label="메모">
            <Input />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
