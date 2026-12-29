import { useEffect, useRef, useState } from 'react';
import { TodayInput } from '../TodayInput';
import { Alert, Button, Checkbox, Form, InputNumber, Modal, Popconfirm, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { CopyPlus, Info, PlusCircle, Zap } from 'lucide-react';
import { getBudgetPeriods, createBudgetPeriod, deleteBudgetPeriod, closeBudgetPeriod, getCategories, addAllocation, updateAllocation, deleteAllocation, rolloverBudgetPeriod, getBudgetCorrections, recheckBudgetCorrections, getUsageRecovery, applyUsageRecovery } from '../../api';
import { ApiError } from '../../api/client';
import { koreaDateKey } from '../../logic/businessDate';
import type { ApiBudgetAllocation, ApiBudgetPeriod, ApiCategory, ApiCorrectionEvent, ApiRecheckResult, ApiUsageRecoveryList } from '../../api/types';

const { Text } = Typography;
function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }
/** 부호를 지킨 금액: -20,000원 / +5,000원 */
function fmtSigned(n: number) { return n > 0 ? `+${fmt(n)}` : n < 0 ? `-${fmt(-n)}` : fmt(0); }

/** 이력 목록 조회 한도(서버 기본값). 이만큼 받으면 더 있을 수 있다. */
const HISTORY_LIMIT = 200;
type History =
  | { periodId: number; status: 'loading' }
  | { periodId: number; status: 'error' }
  | { periodId: number; status: 'ok'; events: ApiCorrectionEvent[] };

const OPERATION_LABELS: Record<string, string> = { create: '등록', update: '수정', delete: '삭제', usage: '사용 연결' };

const STATUS_MAP: Record<string, { label: string; color: string }> = {
  open:    { label: '진행중', color: 'green'   },
  pending: { label: '예정',   color: 'blue'    },
  closed:  { label: '종료',   color: 'default' },
};

const POLICY_LABELS: Record<string, string> = {
  spendable:  '일반',
  protected:  '보호',
  carryover:  '이월',
};

const HELP = '예산 기간은 급여일 기준으로 설정합니다.\n• 시작일~종료일: 예) 12-10 ~ 01-09\n• 카테고리 배분: 각 지출 항목의 월 한도\n• 보호: 반드시 집행되는 고정 지출 (통신비 등)\n• 이월: 남은 금액이 다음 기간으로 넘어가는 항목';

interface AllocationInput {
  category_id: number;
  allocated: number;
  protection_policy: string;
}

function getSalaryPeriod(): { start: string; end: string } {
  const key = koreaDateKey();
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7)) - 1; // 0-indexed
  const day = Number(key.slice(8, 10));
  const startMonth = day >= 10 ? month : month - 1;
  const startYear = startMonth < 0 ? year - 1 : year;
  const adjStartMonth = ((startMonth % 12) + 12) % 12;
  const endMonth = adjStartMonth + 1;
  const endYear = endMonth > 11 ? startYear + 1 : startYear;
  const adjEndMonth = endMonth % 12;
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    start: `${startYear}-${pad(adjStartMonth + 1)}-10`,
    end:   `${endYear}-${pad(adjEndMonth + 1)}-09`,
  };
}

interface RollRow {
  category_id: number;
  allocated: number;
  protection_policy: string;
  carry: number;      // 서버가 확정 때 계산할 받은 이월액(미리보기: 정정이 반영된 유효 잔여 기준)
  locked: boolean;    // 이월할 잔액이 있어 빼거나 정책을 바꿀 수 없는 분류
  held: number;       // 이 분류에서 아직 반영되지 않은(보류) 정정 건수
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** 급여 주기: 10일 ~ 다음 달 9일. start는 YYYY-MM-DD. */
function cycleEnd(start: string): string {
  const y = Number(start.slice(0, 4));
  const m = Number(start.slice(5, 7));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-09`;
}
function errorDetail(e: unknown): string {
  if (e instanceof ApiError) {
    try {
      const d = JSON.parse(e.message)?.detail;
      if (typeof d === 'string') return d;
    } catch { /* 본문이 JSON이 아니면 그대로 */ }
  }
  return e instanceof Error ? e.message : '저장하지 못했습니다.';
}
const isLinked = (p: ApiBudgetPeriod) => !!(p.rollover_source_id || p.rollover_next_period_id);

export function BudgetPeriodsManager({ onChanged, refreshSignal = 0 }: { onChanged?: () => void; refreshSignal?: number }) {
  const [periods, setPeriods] = useState<ApiBudgetPeriod[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  // 이력 표시 전용: 비활성 분류도 ID·이름을 유지한다(새 선택 목록은 활성 categories만 쓴다).
  const [historyCategories, setHistoryCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  const [detailPeriod, setDetailPeriod] = useState<ApiBudgetPeriod | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [allocations, setAllocations] = useState<AllocationInput[]>([]);
  const [showAllocations, setShowAllocations] = useState(false);
  const [form] = Form.useForm<{ start_date: string; end_date: string }>();
  // 마감하고 다음 급여 예산 만들기
  const [rollSource, setRollSource] = useState<ApiBudgetPeriod | null>(null);
  const [rollRows, setRollRows] = useState<RollRow[]>([]);
  const [rollError, setRollError] = useState<string | null>(null);
  const [rollSubmitting, setRollSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const loadSeq = useRef(0);

  // 마감 뒤 정정 이력(상세 창 기준)과 '미반영 차액 다시 확인'
  const [history, setHistory] = useState<History | null>(null);
  const histSeq = useRef(0);
  const [recheckBusy, setRecheckBusy] = useState(false);
  const recheckRef = useRef(false);
  const [recheckResult, setRecheckResult] = useState<ApiRecheckResult | null>(null);
  const [recheckError, setRecheckError] = useState<string | null>(null);

  // 미연결 거래 확인 → 예산에 연결(상세 창 기준). 읽기 실패를 '후보 없음'으로 보이지 않게 구분한다.
  const [recovery, setRecovery] = useState<{ periodId: number; list: ApiUsageRecoveryList } | null>(null);
  // 선택 = 거래 ID → 서버가 확인할 금액. 다른 페이지에 있는 묶음 구성원도 같은 선택에 들어간다.
  const [recoveryPicked, setRecoveryPicked] = useState<Record<number, number>>({});
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const recoveryRef = useRef(false);
  const recoverySeq = useRef(0);       // 응답 역전·기간 전환 뒤 도착한 오래된 후보 목록을 버린다
  const RECOVERY_MAX_PICKS = 50;       // 서버 요청 한도. 한 묶음을 여러 요청으로 쪼개 부분 반영하지 않는다.
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryDone, setRecoveryDone] = useState<string | null>(null);

  // allocation editing state inside detail modal
  const [editAlloc, setEditAlloc] = useState<{ id: number; allocated: number; protection_policy: string } | null>(null);
  const [addAllocOpen, setAddAllocOpen] = useState(false);
  const [addAllocForm] = Form.useForm<AllocationInput>();

  /** 목록을 다시 읽는다. 실패해도 던지지 않고 false를 돌려준다(저장 결과와 분리해 알리기 위함). */
  async function load(): Promise<boolean> {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [ps, cats, hist] = await Promise.all([getBudgetPeriods(), getCategories(), getCategories(undefined, { includeInactive: true })]);
      if (seq !== loadSeq.current) return true;   // 더 새 요청이 있으면 오래된 응답은 버린다
      setPeriods(ps);
      setCategories(cats);
      setHistoryCategories(hist);
      return true;
    } catch {
      return false;
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }

  useEffect(() => { load(); }, []);

  // 다른 탭(거래·분류·알림)에서 저장된 변경을 이미 열려 있는 이 탭이 다시 읽는다. 열린 창·입력은 그대로 두고,
  // 다시 읽기 실패는 다른 화면의 저장 성공과 구분해 알린다.
  const firstRefresh = useRef(true);
  useEffect(() => {
    if (firstRefresh.current) { firstRefresh.current = false; return; }
    if (refreshSignal === 0) return;
    void (async () => {
      if (!(await load())) setNotice('다른 화면의 변경은 저장되었지만 예산 목록을 새로 읽지 못했습니다. 지금 보이는 예산 사용액이 최신이 아닐 수 있으니 화면을 새로고침해 확인하세요.');
    })();
  }, [refreshSignal]);

  // Sync detailPeriod when periods reload
  useEffect(() => {
    if (detailPeriod) {
      const refreshed = periods.find(p => p.id === detailPeriod.id);
      if (refreshed) setDetailPeriod(refreshed);
    }
  }, [periods]);

  function loadPreviousPeriod() {
    if (periods.length === 0) return;
    const sorted = [...periods].sort((a, b) => b.start_date.localeCompare(a.start_date));
    const prev = sorted[0];
    setAllocations(prev.allocations.map(a => ({
      category_id: a.category_id,
      allocated: a.allocated,
      protection_policy: a.protection_policy,
    })));
    setShowAllocations(true);
  }

  /** 상세 창을 열고 그 기간의 정정 이력을 읽는다(오래된 응답은 버린다). */
  async function loadHistory(periodId: number) {
    const seq = ++histSeq.current;
    setHistory({ periodId, status: 'loading' });
    try {
      const events = await getBudgetCorrections({ period_id: periodId, limit: HISTORY_LIMIT });
      if (seq !== histSeq.current) return;
      setHistory({ periodId, status: 'ok', events });
    } catch {
      if (seq !== histSeq.current) return;
      setHistory({ periodId, status: 'error' });
    }
  }
  function openDetail(p: ApiBudgetPeriod) {
    setRecheckResult(null); setRecheckError(null);
    recoverySeq.current++;
    setRecovery(null); setRecoveryPicked({}); setRecoveryError(null); setRecoveryDone(null);
    setDetailPeriod(p);
    void loadHistory(p.id);
  }
  function closeDetail() {
    histSeq.current++;
    setHistory(null); setRecheckResult(null); setRecheckError(null);
    recoverySeq.current++;
    setRecovery(null); setRecoveryPicked({}); setRecoveryError(null); setRecoveryDone(null);
    setDetailPeriod(null);
  }

  /** 서버 전체 거래에서 이 기간의 미연결 후보를 읽는다(읽기 전용). */
  async function loadRecovery(periodId: number, keepDone = false, offset = 0) {
    const seq = ++recoverySeq.current;
    setRecoveryError(null);
    if (!keepDone) setRecoveryDone(null);
    try {
      const list = await getUsageRecovery(periodId, offset, 100);
      if (seq !== recoverySeq.current) return;           // 더 새 요청/다른 기간이 있으면 이 응답은 버린다
      if (offset === 0) {
        setRecovery({ periodId, list });
        setRecoveryPicked({});                           // 새로 읽은 목록 기준으로 오래된 선택을 비운다
      } else {
        // 다음 페이지 이어 붙이기: 같은 거래가 겹치면 새 값으로 덮고, 선택은 유지한다.
        setRecovery(cur => {
          if (!cur || cur.periodId !== periodId) return cur;
          const seen = new Map(cur.list.items.map(x => [x.transaction_id, x]));
          for (const x of list.items) seen.set(x.transaction_id, x);
          return { periodId, list: { ...list, offset: cur.list.offset, items: Array.from(seen.values()) } };
        });
      }
    } catch (e) {
      if (seq !== recoverySeq.current) return;
      if (offset === 0) setRecovery(null);
      setRecoveryError(`후보를 읽지 못했습니다. 후보가 없다는 뜻이 아닙니다. ${errorDetail(e)}`);
    }
  }

  /** 한 행을 고르거나 해제하면 그 행의 묶음(원지출·딸린 환불, 다른 페이지 포함)이 함께 움직인다. */
  function toggleRecoveryRow(i: ApiUsageRecoveryList['items'][number], checked: boolean) {
    if (!recovery) return;
    const items = recovery.list.items;
    const required = (i.requires_items && i.requires_items.length > 0)
      ? i.requires_items
      : (i.requires_transaction_id != null
        ? items.filter(x => x.transaction_id === i.requires_transaction_id && x.state === 'linkable')
            .map(x => ({ transaction_id: x.transaction_id, amount: x.amount }))
        : []);
    const dependents = items.filter(x => x.state === 'linkable' && x.transaction_id !== i.transaction_id
      && (x.requires_transaction_id === i.transaction_id
        || (x.requires_items ?? []).some(r => r.transaction_id === i.transaction_id)))
      .map(x => ({ transaction_id: x.transaction_id, amount: x.amount }));
    setRecoveryError(null);
    if (!checked) {
      setRecoveryPicked(p => {
        const next = { ...p };
        for (const t of [{ transaction_id: i.transaction_id }, ...required, ...dependents]) delete next[t.transaction_id];
        return next;
      });
      return;
    }
    const add = [{ transaction_id: i.transaction_id, amount: i.amount }, ...required];
    const next = { ...recoveryPicked };
    for (const t of add) next[t.transaction_id] = t.amount;
    if (Object.keys(next).length > RECOVERY_MAX_PICKS) {
      setRecoveryError(`한 번에 연결할 수 있는 건수는 ${RECOVERY_MAX_PICKS}건입니다. 환불 묶음은 쪼개서 저장할 수 없으니, 선택한 것을 먼저 연결한 뒤 이어서 고르세요. 아무것도 선택에 추가하지 않았습니다.`);
      return;
    }
    setRecoveryPicked(next);
  }

  /** 사용자가 고른 거래만 연결한다. 금액·분류·기간은 서버가 다시 확인하며 자동 재전송하지 않는다. */
  async function handleRecoveryApply() {
    if (recoveryRef.current || !detailPeriod || !recovery) return;
    // 선택(다른 페이지의 묶음 구성원 포함)을 그대로 한 요청으로 보낸다. 50건을 넘으면 쪼개지 않고 막는다.
    const picks = Object.entries(recoveryPicked).map(([id, amount]) => ({ transaction_id: Number(id), amount }));
    if (picks.length === 0) return;
    if (picks.length > RECOVERY_MAX_PICKS) {
      setRecoveryError(`한 번에 연결할 수 있는 건수는 ${RECOVERY_MAX_PICKS}건입니다. 선택을 줄여 주세요. 아무것도 저장하지 않았습니다.`);
      return;
    }
    recoveryRef.current = true;
    setRecoveryBusy(true); setRecoveryError(null); setRecoveryDone(null);
    const periodId = detailPeriod.id;
    try {
      let linked = 0;
      let correctionNote = '';
      try {
        const r = await applyUsageRecovery(periodId, picks, `recovery-${periodId}-${Date.now()}`);
        linked = r.linked.length;
        // 마감 기록이 있는 기간이면 정정 영수증이 온다. '연결 완료'와 '현재 차액 반영 보류'를 나눠 알린다.
        const events = (r.corrections as { events?: { status: string; message?: string | null }[] }[])
          .flatMap(c => c.events ?? []);
        const held = events.filter(e => e.status === 'held');
        if (held.length > 0) correctionNote = ` 다만 마감 기간의 차액 ${held.length}건은 현재 기간에 아직 반영되지 않고 보류되었습니다(정정 이력에서 확인·재확인하세요).`;
        else if (events.some(e => e.status === 'applied')) correctionNote = ' 마감 기간의 차액은 현재 기간에 한 번 반영되었습니다.';
      } catch (e) {
        setRecoveryError(`연결하지 못했습니다. ${errorDetail(e)} 서버가 이미 처리했는지 알 수 없으면 목록을 새로 확인하세요.`);
        return;
      }
      setRecoveryDone(`${linked}건을 예산에 연결했습니다. 거래·원장·계좌 잔액은 바뀌지 않았습니다.${correctionNote}`);
      void loadHistory(periodId);        // 저장 뒤 정정 이력을 다시 읽는다
      if (!(await load())) setNotice('연결은 완료되었지만 목록을 새로 읽지 못했습니다. 화면을 새로고침해 확인하세요. 연결 요청은 다시 보내지 않았습니다.');
      void loadRecovery(periodId, true);
      try { await onChanged?.(); } catch { setNotice('연결은 완료되었지만 다른 화면에 변경을 알리지 못했습니다. 화면을 새로고침해 확인하세요.'); }
    } finally {
      recoveryRef.current = false;
      setRecoveryBusy(false);
    }
  }

  /**
   * '미반영 차액 다시 확인': 서버가 현재 기간에만 한 번 반영한다.
   * 응답을 받지 못했거나 오류 응답이면 서버가 이미 처리했는지 알 수 없다(상태 불변이라고 단정하지 않는다). 자동 재요청은 하지 않는다.
   */
  async function handleRecheck() {
    if (recheckRef.current || !detailPeriod) return;
    recheckRef.current = true;
    setRecheckBusy(true); setRecheckResult(null); setRecheckError(null);
    const periodId = detailPeriod.id;
    try {
      let result: ApiRecheckResult;
      try {
        result = await recheckBudgetCorrections(null);
      } catch (e) {
        setRecheckError(`미반영 차액을 다시 확인하지 못했습니다. ${errorDetail(e)} 서버가 이미 처리했을 수 있어 처리 결과를 확인하지 못했습니다. 목록과 정정 이력을 새로 읽어 확인한 뒤 필요하면 다시 시도하세요(서버는 현재 기간에 한 번만 반영합니다).`);
        return;
      }
      setRecheckResult(result);
      setNotice(null);
      const addNotice = (msg: string) => setNotice(prev => prev ? `${prev} ${msg}` : msg);
      // 확인은 끝났다. 목록·이력 재조회 실패와 부모 알림 실패는 따로 알리고 확인 요청을 다시 보내지 않는다.
      if (!(await load())) addNotice('미반영 차액 다시 확인은 처리됐으나 목록을 새로 읽지 못했습니다. 화면을 새로고침해 확인하세요. 다시 확인 요청은 다시 보내지 않았습니다.');
      void loadHistory(periodId);
      const notifyFailed = () => addNotice('미반영 차액 다시 확인은 처리됐으나 다른 화면에 변경을 알리지 못했습니다. 화면을 새로고침해 확인하세요. 다시 확인 요청은 다시 보내지 않았습니다.');
      try {
        const r: unknown = onChanged?.();
        if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(undefined, notifyFailed);
      } catch { notifyFailed(); }
    } finally {
      recheckRef.current = false;
      setRecheckBusy(false);
    }
  }

  function openRollover(src: ApiBudgetPeriod) {
    setRollRows(src.allocations.map(a => {
      const carry = a.protection_policy === 'carryover' && a.remaining > 0 ? a.remaining : 0;
      return { category_id: a.category_id, allocated: a.allocated, protection_policy: a.protection_policy, carry, locked: carry > 0, held: a.held_correction_count ?? 0 };
    }));
    setRollError(null);
    setRollSource(src);
  }
  function updateRoll(idx: number, patch: Partial<RollRow>) {
    setRollRows(rows => rows.map((r, i) => i === idx ? { ...r, ...patch } : r));
  }

  async function handleRollover() {
    if (!rollSource) return;
    const start = addDays(rollSource.end_date, 1);
    setRollSubmitting(true);
    setRollError(null);
    try {
      await rolloverBudgetPeriod(rollSource.id, {
        start_date: start,
        end_date: cycleEnd(start),
        allocations: rollRows.map(r => ({
          category_id: r.category_id, allocated: r.allocated,
          protection_policy: r.protection_policy, expected_carry_in: r.carry,
        })),
      });
    } catch (e) {
      // 저장 실패: 입력을 그대로 두고 사유를 보여준다. 목록·알림은 갱신하지 않는다.
      setRollError(errorDetail(e));
      setRollSubmitting(false);
      return;
    }
    setRollSubmitting(false);
    setRollSource(null);
    setNotice(null);
    // 저장은 끝났다. 새로 읽기 실패는 별도로 알리고 저장을 다시 보내지 않는다.
    if (!(await load())) setNotice('저장은 완료되었지만 목록을 새로 읽지 못했습니다. 화면을 새로고침해 확인하세요. 저장을 다시 보내지는 않았습니다.');
    onChanged?.();
  }

  function addRow() { setAllocations(prev => [...prev, { category_id: 0, allocated: 0, protection_policy: 'spendable' }]); }
  function updateRow(idx: number, field: keyof AllocationInput, value: number | string) {
    setAllocations(prev => prev.map((a, i) => i === idx ? { ...a, [field]: value } : a));
  }
  function removeRow(idx: number) { setAllocations(prev => prev.filter((_, i) => i !== idx)); }

  async function handleCreate(values: { start_date: string; end_date: string }) {
    setSubmitting(true);
    try {
      await createBudgetPeriod({
        start_date: values.start_date,
        end_date: values.end_date,
        allocations: allocations.filter(a => a.category_id > 0 && a.allocated > 0),
      });
      setCreateOpen(false);
      form.resetFields();
      setAllocations([]);
      setShowAllocations(false);
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleAddAlloc(values: AllocationInput) {
    if (!detailPeriod) return;
    setSubmitting(true);
    try {
      await addAllocation(detailPeriod.id, {
        category_id: values.category_id,
        allocated: values.allocated,
        protection_policy: values.protection_policy ?? 'spendable',
      });
      setAddAllocOpen(false);
      addAllocForm.resetFields();
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleUpdateAlloc() {
    if (!editAlloc) return;
    setSubmitting(true);
    try {
      await updateAllocation(editAlloc.id, { allocated: editAlloc.allocated, protection_policy: editAlloc.protection_policy });
      setEditAlloc(null);
      await load();
      onChanged?.();
    } finally { setSubmitting(false); }
  }

  async function handleDeletePeriod(periodId: number) {
    await deleteBudgetPeriod(periodId);
    await load();
    onChanged?.();
  }

  async function handleClosePeriod(periodId: number) {
    await closeBudgetPeriod(periodId);
    await load();
    onChanged?.();
  }

  async function handleDeleteAlloc(allocId: number) {
    await deleteAllocation(allocId);
    await load();
    onChanged?.();
  }

  const historyNames = new Map([...categories, ...historyCategories].map(c => [c.id, c.active === false ? `${c.name} (비활성)` : c.name] as [number, string]));
  const categoryMap = new Map(categories.map(c => [c.id, c.name]));

  const periodLabel = (id: number | null) => {
    const p = id === null ? undefined : periods.find(x => x.id === id);
    return p ? `${p.start_date} ~ ${p.end_date}` : id === null ? '-' : `기간 #${id}`;
  };

  /** 한 줄 정정 이력. 원기간·분류·전후 사용액·반영 기간·보류 사유. */
  function eventLine(e: ApiCorrectionEvent): string {
    const cat = historyNames.get(e.category_id) ?? `#${e.category_id}`;
    const head = `${e.created_at.slice(0, 10)} ${OPERATION_LABELS[e.operation] ?? e.operation} ${e.transaction_id !== null ? `거래 #${e.transaction_id}` : '(거래 없음)'} · 원기간 ${periodLabel(e.period_id)} · ${cat} 순사용 ${fmt(e.usage_before)} → ${fmt(e.usage_after)}`;
    if (e.status === 'applied') return `${head} · ${periodLabel(e.target_period_id)} 기간에 ${fmtSigned(e.applied_amount)} 반영`;
    if (e.status === 'no_carry_effect') return `${head} · 이월액 변화 없음(반영할 차액 없음)`;
    if (e.resolved_at) return `${head} · 보류 후 해결됨(${e.resolved_at.slice(0, 10)})`;
    return `${head} · 보류: ${e.message ?? '사유를 받지 못했습니다.'}`;
  }

  /** 상세 창의 배정별 설명: 원본 · 정정 · 유효액 · 부족 · 마감 당시/정정 개시 기준. */
  function allocationLines(a: ApiBudgetAllocation, cat: string): string[] {
    const j = a.correction_total;
    const lines = [`${cat}: 새 배정 ${fmt(a.allocated)} · 받은 확정 이월(원본) ${fmt(a.carry_in)}`];
    if (j !== undefined && j !== 0) {
      lines.push(`과거 정정 반영 ${fmtSigned(j)} · 이월에서 남은 유효 재원 ${fmt(a.effective_carry_in ?? a.carry_in + j)}`);
    }
    lines.push(`유효 예산 ${fmt(a.total_budget)} · 순사용 ${a.recognized_expense < 0 ? `-${fmt(-a.recognized_expense)}` : fmt(a.recognized_expense)} · 남은 예산 ${fmt(a.remaining)}${a.overrun > 0 ? ` · 부족 ${fmt(a.overrun)}` : ''}`);
    const s = a.close_snapshot;
    if (s) {
      const after = a.recognized_expense !== s.usage ? ` · 정정 후 순사용 ${fmt(a.recognized_expense)}` : '';
      if (s.source === 'close') lines.push(`마감 당시 순사용 ${fmt(s.usage)} / 보낸 이월 ${fmt(s.carry_out)}${after}`);
      else lines.push(`정정 개시 기준(실제 마감 당시 자료가 아닙니다): 순사용 ${fmt(s.usage)} / 보낸 이월 ${fmt(s.carry_out)}${after}`);
    }
    if ((a.held_correction_count ?? 0) > 0) lines.push(`미반영 정정 ${a.held_correction_count}건 — 거래는 저장됐지만 예산 반영이 보류되어 있습니다.`);
    return lines;
  }

  const periodColumns = [
    { title: '시작', dataIndex: 'start_date', key: 'start_date' },
    { title: '종료', dataIndex: 'end_date', key: 'end_date' },
    {
      title: '상태', dataIndex: 'status', key: 'status',
      render: (v: string) => { const s = STATUS_MAP[v] ?? { label: v, color: 'default' }; return <Tag color={s.color}>{s.label}</Tag>; },
    },
    { title: '배분 수', dataIndex: 'allocations', key: 'alloc_count', render: (a: unknown[]) => `${a.length}개` },
    {
      title: '이월 연결', key: 'rollover',
      render: (_: unknown, record: ApiBudgetPeriod) => (
        <span style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
          {record.rollover_next_period_id ? <Tag color="blue">다음 기간 연결됨</Tag> : null}
          {record.rollover_source_id ? <Tag color="purple">이월 받음</Tag> : null}
          {record.rollover_eligible ? (
            <Button size="small" type="primary" onClick={() => openRollover(record)}>마감하고 다음 급여 예산 만들기</Button>
          ) : (!record.rollover_next_period_id && record.status === 'closed' && record.rollover_reason) ? (
            <Text type="secondary" style={{ fontSize: 12 }}>{record.rollover_reason}</Text>
          ) : null}
        </span>
      ),
    },
    {
      title: '', key: 'detail',
      render: (_: unknown, record: ApiBudgetPeriod) => (
        <span style={{ display: 'flex', gap: 6 }}>
          <Button size="small" onClick={() => openDetail(record)}>상세 / 편집</Button>
          {record.status !== 'closed' && (
            <Popconfirm
              title="예산 기간을 마감합니까? 이월 항목의 carry_out이 기록됩니다."
              onConfirm={() => handleClosePeriod(record.id)}
              okText="마감"
              cancelText="취소"
            >
              <Button size="small">마감</Button>
            </Popconfirm>
          )}
          <Popconfirm
            title="예산 기간을 삭제하시겠습니까? 모든 배분이 함께 삭제됩니다."
            onConfirm={() => handleDeletePeriod(record.id)}
            okText="삭제"
            cancelText="취소"
            okButtonProps={{ danger: true }}
          >
            <Button size="small" danger disabled={isLinked(record)}>삭제</Button>
          </Popconfirm>
        </span>
      ),
    },
  ];

  const allocColumns = [
    { title: '카테고리', dataIndex: 'category_id', key: 'category_id', render: (v: number) => historyNames.get(v) ?? `#${v}` },
    { title: '새 배정', dataIndex: 'allocated', key: 'allocated', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '받은 이월', dataIndex: 'carry_in', key: 'carry_in', align: 'right' as const, render: (v: number) => fmt(v) },
    {
      title: '정정 반영', dataIndex: 'correction_total', key: 'correction_total', align: 'right' as const,
      render: (v: number | undefined) => v === undefined ? <Text type="secondary">-</Text> : <Text style={{ color: v < 0 ? '#dc2626' : v > 0 ? '#2563eb' : undefined }}>{fmtSigned(v)}</Text>,
    },
    { title: '유효 예산', dataIndex: 'total_budget', key: 'total_budget', align: 'right' as const, render: (v: number) => fmt(v) },
    { title: '순사용 (환불 반영)', dataIndex: 'recognized_expense', key: 'recognized_expense', align: 'right' as const, render: (v: number) => <Text style={{ color: v < 0 ? '#2563eb' : undefined }}>{v < 0 ? `-${fmt(-v)}` : fmt(v)}</Text> },
    {
      title: '남은 예산', dataIndex: 'remaining', key: 'remaining', align: 'right' as const,
      render: (v: number) => <Text style={{ color: v === 0 ? '#dc2626' : undefined }}>{fmt(v)}</Text>,
    },
    {
      title: '부족', dataIndex: 'overrun', key: 'overrun', align: 'right' as const,
      render: (v: number) => v > 0 ? <Text style={{ color: '#dc2626' }}>{fmt(v)}</Text> : <Text type="secondary">-</Text>,
    },
    {
      title: '정책', dataIndex: 'protection_policy', key: 'protection_policy',
      render: (v: string) => POLICY_LABELS[v] ?? v,
    },
    {
      title: '', key: 'actions',
      render: (_: unknown, record: { id: number; allocated: number; protection_policy: string }) => (
        <span style={{ display: 'flex', gap: 6 }}>
          <Button size="small" disabled={!!detailPeriod?.rollover_next_period_id} onClick={() => setEditAlloc({ id: record.id, allocated: record.allocated, protection_policy: record.protection_policy })}>편집</Button>
          <Button size="small" danger disabled={!!detailPeriod && isLinked(detailPeriod)} onClick={() => handleDeleteAlloc(record.id)}>삭제</Button>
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
        <span style={{ display: 'flex', gap: 8 }}>
          <Button icon={<Zap size={14} />} onClick={() => { const { start, end } = getSalaryPeriod(); form.setFieldsValue({ start_date: start, end_date: end }); setAllocations([]); setCreateOpen(true); }}>
            이번 급여 기간 자동
          </Button>
          <Button type="primary" icon={<PlusCircle size={14} />} onClick={() => { form.resetFields(); setAllocations([]); setCreateOpen(true); }}>
            직접 추가
          </Button>
        </span>
      </div>

      {notice && <Alert type="warning" showIcon message={notice} style={{ marginBottom: 12 }} />}
      <Table size="small" loading={loading} dataSource={periods.map(p => ({ ...p, key: p.id }))} columns={periodColumns} pagination={false} />

      {/* Create modal */}
      <Modal open={createOpen} title="예산 기간 추가" onCancel={() => setCreateOpen(false)} onOk={() => form.submit()} okText="추가" cancelText="취소" confirmLoading={submitting} width={560}>
        <Form form={form} layout="vertical" onFinish={handleCreate}>
          <Form.Item name="start_date" label="시작일 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <TodayInput />
          </Form.Item>
          <Form.Item name="end_date" label="종료일 (YYYY-MM-DD)" rules={[{ required: true }]}>
            <TodayInput />
          </Form.Item>
        </Form>
        <div style={{ marginTop: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <Checkbox checked={showAllocations} onChange={e => setShowAllocations(e.target.checked)}>
              <Text strong>고정지출 반영</Text>
            </Checkbox>
            {showAllocations && (
              <span style={{ display: 'flex', gap: 6 }}>
                <Button size="small" icon={<CopyPlus size={12} />} onClick={loadPreviousPeriod} disabled={periods.length === 0}>
                  이전 기간 불러오기
                </Button>
                <Button size="small" onClick={addRow}>+ 추가</Button>
              </span>
            )}
          </div>
          {showAllocations && allocations.map((a, idx) => (
            <div key={idx} style={{ display: 'flex', gap: 8, marginBottom: 8, alignItems: 'center' }}>
              <Select style={{ flex: 2 }} placeholder="카테고리" value={a.category_id || undefined} onChange={v => updateRow(idx, 'category_id', v)}>
                {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
              </Select>
              <InputNumber style={{ flex: 1 }} placeholder="예산 (원)" min={0} value={a.allocated} onChange={v => updateRow(idx, 'allocated', v ?? 0)} />
              <Select style={{ width: 80 }} value={a.protection_policy} onChange={v => updateRow(idx, 'protection_policy', v)}>
                <Select.Option value="spendable">일반</Select.Option>
                <Select.Option value="protected">보호</Select.Option>
                <Select.Option value="carryover">이월</Select.Option>
              </Select>
              <Button size="small" danger onClick={() => removeRow(idx)}>✕</Button>
            </div>
          ))}
        </div>
      </Modal>

      {/* Close + create next salary budget */}
      <Modal
        open={rollSource !== null}
        title="마감하고 다음 급여 예산 만들기"
        onCancel={() => setRollSource(null)}
        onOk={handleRollover}
        okText="확정하고 다음 기간 만들기"
        cancelText="취소"
        confirmLoading={rollSubmitting}
        okButtonProps={{ disabled: rollRows.some(r => !r.category_id) }}
        width={640}
        destroyOnClose
      >
        {rollSource && (() => {
          const start = addDays(rollSource.end_date, 1);
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <Text strong>{`다음 급여 기간: ${start} ~ ${cycleEnd(start)}`}</Text>
              <Text type="secondary" style={{ fontSize: 12 }}>
                이월 정책 분류의 양수 잔액만 같은 분류의 ‘받은 이월’로 넘어갑니다. 일반·보호 분류와 초과액은 넘어가지 않으며, 거래·계좌 잔액·카드 채무는 바뀌지 않습니다.
              </Text>
              {rollRows.map((r, idx) => (
                <div key={idx} data-rollover-row style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', borderBottom: '1px solid #f0f0f0', paddingBottom: 8 }}>
                  {r.category_id && categoryMap.has(r.category_id) ? (
                    <Text strong style={{ minWidth: 70 }}>{categoryMap.get(r.category_id)}</Text>
                  ) : (
                    <Select style={{ width: 130 }} placeholder="카테고리" value={r.category_id || undefined}
                      onChange={v => updateRoll(idx, { category_id: v })}>
                      {categories.filter(c => !rollRows.some(x => x.category_id === c.id)).map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
                    </Select>
                  )}
                  <span style={{ fontSize: 12, color: '#6b7280' }}>새 배정</span>
                  <InputNumber aria-label={`새 배정 ${categoryMap.get(r.category_id) ?? ''}`} min={0} value={r.allocated} style={{ width: 130 }}
                    onChange={v => updateRoll(idx, { allocated: v ?? 0 })} />
                  <Select style={{ width: 80 }} value={r.protection_policy} disabled={r.locked} onChange={v => updateRoll(idx, { protection_policy: v })}>
                    <Select.Option value="spendable">일반</Select.Option>
                    <Select.Option value="protected">보호</Select.Option>
                    <Select.Option value="carryover">이월</Select.Option>
                  </Select>
                  <Text>{`받은 이월 ${fmt(r.carry)}`}</Text>
                  <Text strong>{`합계 ${fmt(r.allocated + r.carry)}`}</Text>
                  {r.held > 0 && <Text type="warning" style={{ fontSize: 12 }}>{`미반영 정정 ${r.held}건 — 이월 미리 보기에 아직 반영되지 않았습니다`}</Text>}
                  <Button size="small" danger aria-label="제거" disabled={r.locked}
                    title={r.locked ? '이월할 잔액이 있어 뺄 수 없습니다' : undefined}
                    onClick={() => setRollRows(rows => rows.filter((_, i) => i !== idx))}>✕</Button>
                </div>
              ))}
              <Button size="small" onClick={() => setRollRows(rows => [...rows, { category_id: 0, allocated: 0, protection_policy: 'spendable', carry: 0, locked: false, held: 0 }])}>+ 분류 추가</Button>
              {rollError && <Alert type="error" showIcon message={rollError} />}
            </div>
          );
        })()}
      </Modal>

      {/* Detail / edit modal */}
      <Modal
        open={detailPeriod !== null}
        title={detailPeriod ? `${detailPeriod.start_date} ~ ${detailPeriod.end_date}` : ''}
        onCancel={closeDetail}
        footer={null}
        width={760}
      >
        {detailPeriod && (
          <>
            {isLinked(detailPeriod) && (
              <Alert type="info" showIcon style={{ marginBottom: 10 }}
                message={detailPeriod.rollover_next_period_id
                  ? '이월을 확정한 기간입니다. 보낸 이월 기록이 있어 배정 수정·삭제가 잠겨 있습니다.'
                  : '이전 기간에서 이월을 받은 기간입니다. 받은 이월은 새 배정과 따로 표시되며 직접 고칠 수 없습니다.'} />
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
              <Button size="small" icon={<PlusCircle size={12} />} onClick={() => { addAllocForm.resetFields(); setAddAllocOpen(true); }}>배분 추가</Button>
            </div>
            <Table
              size="small"
              pagination={false}
              dataSource={detailPeriod.allocations.map(a => ({ ...a, key: a.id }))}
              columns={allocColumns}
              scroll={{ x: 'max-content' }}
            />
            {detailPeriod.allocations.map(a => (
              <div key={a.id} data-testid={`alloc-detail-${a.id}`} style={{ marginTop: 8, fontSize: 12, color: '#374151', display: 'flex', flexDirection: 'column', gap: 2 }}>
                {allocationLines(a, historyNames.get(a.category_id) ?? `#${a.category_id}`).map(l => <div key={l}>{l}</div>)}
              </div>
            ))}
            {(detailPeriod.allocations.some(a => (a.held_correction_count ?? 0) > 0)
              || (history?.status === 'ok' && history.periodId === detailPeriod.id && history.events.some(e => e.status === 'held' && !e.resolved_at))) && (
              <Alert
                type="warning" showIcon style={{ marginTop: 10 }}
                message="거래는 저장됐지만 예산에 아직 반영되지 않은 정정(보류)이 있습니다."
                description="기간·배정이 준비된 뒤 아래 버튼으로 다시 확인하면 현재 기간에만 한 번 반영됩니다. 자동으로 다시 시도하거나 과거 기간을 바꾸지 않습니다."
                action={<Button size="small" loading={recheckBusy} onClick={() => void handleRecheck()}>미반영 차액 다시 확인</Button>}
              />
            )}
            {recheckError && <Alert type="error" showIcon style={{ marginTop: 8 }} message={recheckError} />}
            {recheckResult && (
              <div data-testid="recheck-result" style={{ marginTop: 8, fontSize: 12 }}>
                <div>{`${recheckResult.checked}건 확인 · ${recheckResult.applied}건 반영 · ${recheckResult.still_held}건 보류`}</div>
                {recheckResult.events.filter(e => e.status === 'held').map(e => <div key={e.id} style={{ color: '#d97706' }}>{`정정 #${e.id}: ${e.message ?? '사유를 받지 못했습니다.'}`}</div>)}
              </div>
            )}
            <div style={{ marginTop: 14 }} data-testid="usage-recovery">
              <Text strong>미연결 거래 확인</Text>
              <div style={{ fontSize: 12, color: '#6b7280', margin: '2px 0 6px' }}>
                이 기간 안의 지출 중 예산에 아직 연결되지 않은 거래를 서버 전체에서 찾습니다. 연결해도 거래·원장·계좌 잔액은 바뀌지 않습니다.
              </div>
              <Button size="small" onClick={() => void loadRecovery(detailPeriod.id)}>미연결 거래 확인</Button>
              {recoveryError && <Alert type="error" showIcon style={{ marginTop: 6 }} message={recoveryError} />}
              {recoveryDone && <Alert type="success" showIcon style={{ marginTop: 6 }} message={recoveryDone} />}
              {recovery && recovery.periodId === detailPeriod.id && (
                <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                  {recovery.list.period_note && <Alert type="warning" showIcon message={recovery.list.period_note} />}
                  {recovery.list.has_close_evidence && (
                    <Text type="secondary" style={{ fontSize: 12 }}>마감 기록이 있는 기간입니다. 연결하면 마감 원본은 그대로 두고 현재 기간의 정정으로 한 번 반영됩니다.</Text>
                  )}
                  {recovery.list.items.length === 0 && <div>연결이 필요한 거래가 없습니다.</div>}
                  {recovery.list.items.map(i => (
                    <label key={i.transaction_id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input type="checkbox" disabled={i.state !== 'linkable'}
                        checked={i.transaction_id in recoveryPicked}
                        // 환불은 원지출과 한 묶음: 한 행을 고르면 묶음 전체(다른 페이지 포함)가, 빼면 묶음 전체가 빠진다.
                        onChange={e => toggleRecoveryRow(i, e.target.checked)} />
                      <span>{`${i.occurred_on} · ${i.kind === 'refund' ? '환불 · ' : ''}${historyNames.get(i.category_id) ?? `#${i.category_id}`} · ${i.merchant ?? '가맹점 없음'} · ${i.kind === 'refund' ? '-' : ''}${fmt(i.amount)}`}</span>
                      {i.state === 'linkable' && i.requires_transaction_id != null && <Text type="secondary" style={{ fontSize: 12 }}>{`원지출 #${i.requires_transaction_id}과 함께 연결됩니다`}</Text>}
                      {i.state === 'linked' && <Tag color="green">이미 연결됨</Tag>}
                      {i.state === 'held' && <Text type="warning" style={{ fontSize: 12 }}>{`보류: ${i.reason ?? '사유를 받지 못했습니다.'}`}</Text>}
                    </label>
                  ))}
                  {recovery.list.next_offset !== null && (
                    <div>
                      <Text type="warning" style={{ fontSize: 12 }}>{`후보가 ${recovery.list.limit}건을 넘어 지금까지 ${recovery.list.items.length}건만 표시했습니다.`}</Text>{' '}
                      <Button size="small" disabled={recoveryBusy}
                        onClick={() => void loadRecovery(detailPeriod.id, true, recovery.list.next_offset ?? 0)}>다음 후보 더 보기</Button>
                    </div>
                  )}
                  {Object.keys(recoveryPicked).length > 0 && (
                    <Text type="secondary" style={{ fontSize: 12 }}>{`선택 ${Object.keys(recoveryPicked).length}건 / 한 번에 최대 ${RECOVERY_MAX_PICKS}건 (환불 묶음은 함께만 저장됩니다)`}</Text>
                  )}
                  <div>
                    <Button size="small" type="primary" loading={recoveryBusy} disabled={Object.keys(recoveryPicked).length === 0}
                      onClick={() => void handleRecoveryApply()}>예산에 연결</Button>
                  </div>
                </div>
              )}
            </div>
            <div style={{ marginTop: 14 }}>
              <Text strong>마감 뒤 정정 이력</Text>
              {history?.periodId === detailPeriod.id && history.status === 'loading' && <div style={{ fontSize: 12 }}>정정 이력을 읽는 중입니다…</div>}
              {history?.periodId === detailPeriod.id && history.status === 'error' && (
                <Alert type="warning" showIcon style={{ marginTop: 6 }}
                  message="정정 이력을 읽지 못했습니다. 이력이 없다는 뜻이 아닙니다."
                  action={<Button size="small" onClick={() => void loadHistory(detailPeriod.id)}>다시 읽기</Button>} />
              )}
              {history?.periodId === detailPeriod.id && history.status === 'ok' && history.events.length === 0 && (
                <div style={{ fontSize: 12 }}>정정 이력이 없습니다.</div>
              )}
              {history?.periodId === detailPeriod.id && history.status === 'ok' && history.events.length > 0 && (
                <div data-testid="corr-history" style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  {history.events.length >= HISTORY_LIMIT && (
                    <Text type="warning" style={{ fontSize: 12 }}>{`최근 ${HISTORY_LIMIT}건만 표시합니다. 더 오래된 이력은 이 목록에 없을 수 있습니다.`}</Text>
                  )}
                  {history.events.map(e => <div key={e.id}>{eventLine(e)}</div>)}
                </div>
              )}
            </div>
          </>
        )}
      </Modal>

      {/* Add allocation modal */}
      <Modal open={addAllocOpen} title="배분 추가" onCancel={() => setAddAllocOpen(false)} onOk={() => addAllocForm.submit()} okText="추가" cancelText="취소" confirmLoading={submitting}>
        <Form form={addAllocForm} layout="vertical" onFinish={handleAddAlloc}>
          <Form.Item name="category_id" label="카테고리" rules={[{ required: true }]}>
            <Select placeholder="카테고리 선택">
              {categories.map(c => <Select.Option key={c.id} value={c.id}>{c.name}</Select.Option>)}
            </Select>
          </Form.Item>
          <Form.Item name="allocated" label="예산 (원)" rules={[{ required: true }]}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="protection_policy" label="정책" initialValue="spendable">
            <Select>
              <Select.Option value="spendable">일반</Select.Option>
              <Select.Option value="protected">보호</Select.Option>
              <Select.Option value="carryover">이월</Select.Option>
            </Select>
          </Form.Item>
        </Form>
      </Modal>

      {/* Edit allocation modal */}
      <Modal
        open={editAlloc !== null}
        title="배분 편집"
        onCancel={() => setEditAlloc(null)}
        onOk={handleUpdateAlloc}
        okText="저장"
        cancelText="취소"
        confirmLoading={submitting}
      >
        {editAlloc && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 4 }}>예산 (원)</div>
              <InputNumber style={{ width: '100%' }} min={0} value={editAlloc.allocated} onChange={v => setEditAlloc(e => e ? { ...e, allocated: v ?? 0 } : null)} />
            </div>
            <div>
              <div style={{ fontSize: 12, color: '#6b7280', marginBottom: 4 }}>정책</div>
              <Select style={{ width: '100%' }} value={editAlloc.protection_policy} onChange={v => setEditAlloc(e => e ? { ...e, protection_policy: v } : null)}>
                <Select.Option value="spendable">일반</Select.Option>
                <Select.Option value="protected">보호</Select.Option>
                <Select.Option value="carryover">이월</Select.Option>
              </Select>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
