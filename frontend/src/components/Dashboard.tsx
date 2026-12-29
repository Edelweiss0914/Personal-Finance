import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Alert,
  Card,
  Col,
  Row,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Calendar,
  CheckCircle,
  Clock,
  CreditCard,
  Info,
  Landmark,
  Lock,
  Shield,
  TrendingUp,
} from 'lucide-react';
import type { FinancialState } from '../types/finance';
import type { ApiBudgetPeriod } from '../api/types';
import {
  totalBalance,
  protectedAmount,
  totalObligations,
  spendableAmount,
  budgetOverrun,
  totalIncome,
  totalExpense,
  todayExpense,
  isSpending,
  periodAmount,
  spendingBreakdown,
  unconfirmedCancelCount,
} from '../logic/calculations';
import { EMPTY_DECISIONS, spendableScopeFromFlags } from '../logic/calculations';
import type { SpendableDecisions } from '../logic/calculations';

const { Title, Text } = Typography;

function withKey<T>(rec: Record<string, T>, key: string, value: T | ''): Record<string, T> {
  const next = { ...rec };
  if (value === '') delete next[key]; else next[key] = value;
  return next;
}

interface Props {
  state: FinancialState;
  currentPeriod: ApiBudgetPeriod | null;
  onReload: () => void;
}

function fmt(n: number): string {
  return n.toLocaleString('ko-KR') + '원';
}

/** 마이너스(환불이 더 큼)를 0으로 자르지 않고 부호 그대로 보여준다. */
function fmtSigned(n: number): string {
  return (n < 0 ? '-' : '') + Math.abs(n).toLocaleString('ko-KR') + '원';
}

/** 분류별 소비 표의 한 줄. 예산(targetAmount)은 유효 예산이며 정정을 다시 더하지 않는다. */
interface BudgetRow {
  key: string; category: string; targetAmount: number; recognizedExpense: number; remaining: number; overrun: number;
  allocated?: number; carryIn?: number; correctionTotal?: number;
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Seoul' });
}

function statusTag(status: string): ReactNode {
  const map: Record<string, { color: string; label: string }> = {
    demo:    { color: 'purple', label: 'demo' },
    known:   { color: 'green',  label: 'known' },
    unknown: { color: 'orange', label: 'unknown' },
  };
  const cfg = map[status] ?? { color: 'default', label: status };
  return <Tag color={cfg.color}>{cfg.label}</Tag>;
}

export function Dashboard({ state, currentPeriod, onReload }: Props) {
  const startDate = currentPeriod?.start_date;
  const endDate = currentPeriod?.end_date;
  const PERIOD_START = useMemo(() => new Date(startDate ?? state.referenceDate), [startDate, state.referenceDate]);
  const PERIOD_END = useMemo(() => new Date(endDate ?? state.referenceDate), [endDate, state.referenceDate]);
  const B = useMemo(() => totalBalance(state.accounts), [state.accounts]);
  const P = useMemo(() => protectedAmount(state.purposeFunds), [state.purposeFunds]);
  const U = useMemo(() => totalObligations(state.obligations), [state.obligations]);
  // D031: 포함 계좌·필수예산은 계좌/카테고리 설정에 저장된 값에서 만든다. 화면 안 임시값은 항목별 결정(중복 여부·날짜 미정 예정 등)뿐이다.
  const [decisions, setDecisions] = useState<SpendableDecisions>(EMPTY_DECISIONS);
  const scope = useMemo(() => spendableScopeFromFlags(state, decisions), [state, decisions]);
  const periodRange = useMemo(
    () => (currentPeriod ? { start: new Date(currentPeriod.start_date), end: new Date(currentPeriod.end_date) } : null),
    [currentPeriod]
  );
  const spend = useMemo(() => spendableAmount(state, periodRange, scope), [state, periodRange, scope]);

  const income = useMemo(
    () => totalIncome(state.transactions, PERIOD_START, PERIOD_END),
    [state.transactions, PERIOD_START, PERIOD_END]
  );
  const expense = useMemo(
    () => totalExpense(state.transactions, PERIOD_START, PERIOD_END),
    [state.transactions, PERIOD_START, PERIOD_END]
  );
  // 실제 지출 / 받은 환불 / 순소비를 구분한다 (환불은 받은 날의 기간에서만 차감).
  const breakdown = spendingBreakdown(state.transactions, PERIOD_START, PERIOD_END);
  const todayExp = useMemo(
    () => todayExpense(state.transactions, state.referenceDate),
    [state.transactions, state.referenceDate]
  );
  // 원거래와 연결되지 않은 옛 취소는 확정 합계에서 빠지므로 합계가 미확정임을 알린다.
  const unconfirmedCount = useMemo(
    () => unconfirmedCancelCount(state.transactions),
    [state.transactions]
  );

  // ── Accounts tree table ───────────────────────────────────────────
  type AccountRow = {
    key: string;
    name: ReactNode;
    balance: ReactNode;
    balanceAt: string;
    status: ReactNode;
    children?: AccountRow[];
  };

  const accountRows: AccountRow[] = state.accounts.map(acc => {
    const funds = state.purposeFunds.filter(f => f.accountId === acc.id);
    const children: AccountRow[] = funds.map(f => ({
      key: f.id,
      name: (
        <span>
          {f.purpose}
          {f.isProtected && (
            <Lock size={11} strokeWidth={1.5} color="#2563eb" style={{ marginLeft: 5, verticalAlign: 'middle', position: 'relative', top: -1 }} />
          )}
        </span>
      ),
      balance: f.amount === null
        ? <Text type="warning">미확인</Text>
        : <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(f.amount)}</span>,
      balanceAt: '',
      status: statusTag(f.status),
    }));
    return {
      key: acc.id,
      name: <span style={{ fontWeight: 500 }}>{acc.name}</span>,
      balance: acc.balance === null
        ? <Text type="warning">미확인</Text>
        : <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(acc.balance)}</span>,
      balanceAt: fmtDate(acc.balanceAt),
      status: statusTag(acc.status),
      children: children.length > 0 ? children : undefined,
    };
  });

  const accountColumns = [
    { title: '계좌', dataIndex: 'name', key: 'name' },
    { title: '잔액', dataIndex: 'balance', key: 'balance', align: 'right' as const },
    { title: '기준 시각', dataIndex: 'balanceAt', key: 'balanceAt' },
    { title: '상태', dataIndex: 'status', key: 'status' },
  ];

  // ── Obligations table ─────────────────────────────────────────────
  const obligationColumns = [
    { title: '항목', dataIndex: 'description', key: 'description' },
    {
      title: '남은 금액',
      dataIndex: 'remainingAmount',
      key: 'remainingAmount',
      align: 'right' as const,
      render: (v: number) => <Text style={{ color: '#dc2626', fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>,
    },
    {
      title: '납부일',
      dataIndex: 'dueDate',
      key: 'dueDate',
      render: (d: Date | null) => d
        ? <span><Calendar size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 4 }} />{fmtDate(d)}</span>
        : <Text type="secondary">미정</Text>,
    },
    { title: '출금 계좌', dataIndex: 'accountName', key: 'accountName' },
    {
      title: '예산 연결',
      dataIndex: 'budgetCategory',
      key: 'budgetCategory',
      render: (v: string | null) => v ?? <Text type="warning">미연결</Text>,
    },
    { title: '상태', dataIndex: 'status', key: 'status', render: (v: string) => statusTag(v) },
  ];

  const obligationData = state.obligations.map(obl => ({
    key: obl.id,
    description: obl.description,
    remainingAmount: obl.remainingAmount,
    dueDate: obl.dueDate,
    accountName: state.accounts.find(a => a.id === obl.accountId)?.name ?? obl.accountId,
    budgetCategory: obl.budgetId
      ? (state.budgets.find(b => b.id === obl.budgetId)?.category ?? null)
      : null,
    status: obl.status,
  }));

  // ── Budget table ──────────────────────────────────────────────────
  const budgetColumns = [
    { title: '분류', dataIndex: 'category', key: 'category' },
    {
      title: '예산(유효)', dataIndex: 'targetAmount', key: 'targetAmount', align: 'right' as const,
      render: (v: number, row: BudgetRow) => (
        <span style={{ fontVariantNumeric: 'tabular-nums', display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end' }}>
          <span>{fmt(v)}</span>
          {row.correctionTotal !== undefined && row.correctionTotal !== 0 && row.allocated !== undefined && row.carryIn !== undefined && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              {`원본 ${fmt(row.allocated + row.carryIn)} · 정정 ${row.correctionTotal > 0 ? '+' : ''}${fmtSigned(row.correctionTotal)}`}
            </Text>
          )}
        </span>
      ),
    },
    { title: '소비', dataIndex: 'recognizedExpense', key: 'recognizedExpense', align: 'right' as const, render: (v: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</span> },
    {
      title: '남은 예산',
      dataIndex: 'remaining',
      key: 'remaining',
      align: 'right' as const,
      render: (v: number) => (
        <Text style={{ color: v === 0 ? '#dc2626' : undefined, fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>
      ),
    },
    {
      title: '부족(초과)',
      dataIndex: 'overrun',
      key: 'overrun',
      align: 'right' as const,
      render: (v: number) => v > 0
        ? <Text style={{ color: '#dc2626', fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>
        : <Text type="secondary">-</Text>,
    },
  ];

  const budgetData: BudgetRow[] = state.budgets.map(b => ({
    key: b.id,
    category: b.category,
    targetAmount: b.targetAmount,
    recognizedExpense: b.recognizedExpense,
    // 정정이 이미 targetAmount(유효 예산)에 들어 있으므로 여기서 다시 더하지 않는다. 남은 예산과 부족은 분리해 표시한다.
    remaining: Math.max(b.targetAmount - b.recognizedExpense, 0),
    overrun: budgetOverrun(b),
    allocated: b.allocated,
    carryIn: b.carryIn,
    correctionTotal: b.correctionTotal,
  }));

  // ── 자유 사용 가능액 상세: 같은 계산 결과(spend)로 요약과 상세를 그린다 ─────────────
  const calcColumns = [
    { dataIndex: 'label', key: 'label' },
    { dataIndex: 'value', key: 'value', align: 'right' as const },
  ];
  const num = (v: number | undefined, color?: string) => (
    v === undefined
      ? <Text type="secondary">-</Text>
      : <Text style={{ color, fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>
  );
  const parts = spend.parts ?? undefined;
  // 포함 계좌를 계좌명별 잔액으로 보여주고 합계를 낸다. 용돈계좌도 이 합계에 들어갈 뿐 따로 공제하지 않는다.
  const includedAccounts = spend.basis.accountIds
    .map(id => state.accounts.find(a => a.id === id))
    .filter((a): a is FinancialState['accounts'][number] => a !== undefined && a.kind !== 'card');
  const accountRowsForSpend = includedAccounts.map(a => ({
    key: `inc-${a.id}`,
    label: <span>{`포함 계좌 · ${a.name}`}</span>,
    value: a.balance === null || !Number.isFinite(a.balance) ? <Text type="warning">미확인</Text> : num(a.balance),
  }));
  const calcData = [
    ...accountRowsForSpend,
    { key: 'cash', label: <span>포함 계좌 잔액 합계</span>, value: num(parts?.cash) },
    { key: 'protected', label: <span><Text type="secondary">− </Text>보호 자금</span>, value: num(parts?.protectedTotal, '#dc2626') },
    { key: 'card', label: <span><Text type="secondary">− </Text>카드 채무</span>, value: num(parts?.cardDebt, '#dc2626') },
    { key: 'obl', label: <span><Text type="secondary">− </Text>수동 의무</span>, value: num(parts?.obligations, '#dc2626') },
    { key: 'plans', label: <span><Text type="secondary">− </Text>납부 예정(M4)</span>, value: num(parts?.plans, '#dc2626') },
    { key: 'budget', label: <span><Text type="secondary">− </Text>남은 필수예산 (추가 확보분)</span>, value: num(parts?.budgetReserve, '#dc2626') },
    {
      key: 'free',
      label: <span>{spend.shortfall !== null ? '= 부족액 (자유 사용 가능액이 마이너스)' : '= 자유 사용 가능액'}</span>,
      value: spend.status === 'blocked'
        ? <Text style={{ color: '#d97706', fontWeight: 700 }}>계산할 수 없음</Text>
        : (
          <span>
            <Text style={{ color: spend.shortfall !== null ? '#dc2626' : '#16a34a', fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>{fmtSigned(spend.amount as number)}</Text>
            {spend.status === 'provisional' && <Tag color="orange" style={{ marginLeft: 6 }}>잠정</Tag>}
          </span>
        ),
    },
  ];
  const deductLines = spend.lines.filter(l => l.kind === 'deduct');
  const otherLines = spend.lines.filter(l => l.kind !== 'deduct');

  // ── 항목별 확인(화면 안 임시값). 계좌·필수예산 선택은 설정에 저장돼 있어 여기서 고르지 않는다 ──────────
  const pendingPlans = (state.paymentPlans ?? []).filter(p => spend.review.plans.includes(p.id));
  const selectStyle = { fontSize: 12, marginLeft: 6, maxWidth: 220 };
  const usableIncluded = includedAccounts.length > 0;
  const protectedInScope = state.purposeFunds.some(f => f.isProtected && scope.cashAccountIds.includes(f.accountId));
  const showNoProtected = usableIncluded && !protectedInScope;
  const showNoEssential = scope.essentialBudgetIds.length === 0;
  const hasDecisions = showNoProtected || showNoEssential || state.obligations.length > 0 || pendingPlans.length > 0;
  const budgetOptions = state.budgets.filter(b => scope.essentialBudgetIds.includes(b.id));
  const budgetSelect = (key: string, name: string) => (
    <select
      aria-label={`필수예산 안 ${name}`}
      style={selectStyle}
      value={scope.itemBudgets[key] ?? ''}
      onChange={e => setDecisions(d => ({ ...d, itemBudgets: withKey(d.itemBudgets, key, e.target.value) }))}
    >
      <option value="">필수예산 밖/모름</option>
      {budgetOptions.map(b => <option key={b.id} value={b.id}>{b.category} 안</option>)}
    </select>
  );

  // ── 확인할 정보 ───────────────────────────────────────────────────
  type CheckItem = { key: string; icon: ReactNode; text: string; color: string };
  const checkItems: CheckItem[] = [];

  state.accounts.filter(a => a.balance === null).forEach(a => {
    checkItems.push({ key: `unk-acc-${a.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `미확인 잔액: ${a.name}`, color: '#d97706' });
  });
  state.purposeFunds.filter(f => f.amount === null).forEach(f => {
    checkItems.push({ key: `unk-pf-${f.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `미확인 목적자금: ${f.purpose}`, color: '#d97706' });
  });
  // 판정은 분류 이름이 아니라 현재 기간의 분류 ID와 실제 사용(usage) 연결로 한다.
  // 사용 근거를 받지 못한 배정은 "연결됨"도 "없음"도 아니므로 한 번만 확인 불가로 알린다.
  const budgetByCategoryId = new Map(state.budgets.filter(b => b.categoryId != null).map(b => [b.categoryId as number, b]));
  let usageEvidenceMissing = false;
  state.transactions.filter(t => isSpending(t) && periodAmount(t) > 0 && t.categoryId != null && currentPeriod && t.date >= new Date(currentPeriod.start_date) && t.date <= new Date(currentPeriod.end_date)).forEach(t => {
    const b = budgetByCategoryId.get(t.categoryId as number);
    if (b && b.usageTransactionIds === undefined) { usageEvidenceMissing = true; return; }
    if (b && b.usageTransactionIds!.includes(String(t.id))) return;
    const text = b
      ? `예산에 연결되지 않은 소비: ${t.category} ${fmt(periodAmount(t))} (${fmtDate(t.date)}) — 예산 배정은 있으나 사용 기록이 없습니다. 예산 기간 상세의 '미연결 거래 확인'에서 연결하세요`
      : `예산 미연결 소비: ${t.category} ${fmt(periodAmount(t))} (${fmtDate(t.date)})`;
    checkItems.push({ key: `warn-tx-${t.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text, color: '#d97706' });
  });
  if (usageEvidenceMissing) {
    checkItems.push({ key: 'usage-evidence-missing', icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: '예산 사용 기록을 읽지 못한 분류가 있어 연결 여부를 확인할 수 없습니다 (연결 없음으로 보지 않음)', color: '#d97706' });
  }
  // 이 기간에 받은 환불 중 같은 분류의 예산 배정이 없는 것: 원장·소비에는 반영됐지만 예산에는 반영되지 않았다.
  const unbudgetedRefunds = currentPeriod
    ? state.transactions.filter(t => t.type === 'expense' && t.isRefundRow && !t.unconfirmedCancel && periodAmount(t) < 0
        && (t.categoryId == null || !budgetByCategoryId.has(t.categoryId))
        && t.date >= PERIOD_START && t.date <= PERIOD_END)
    : [];
  if (unbudgetedRefunds.length > 0) {
    const sum = unbudgetedRefunds.reduce((acc, t) => acc + -periodAmount(t), 0);
    checkItems.push({ key: 'refund-no-budget', icon: <Info size={14} strokeWidth={1.5} />, text: `예산에는 반영되지 않은 환불 ${unbudgetedRefunds.length}건 (${fmt(sum)}): 이 기간에 같은 분류의 예산 배정이 없어 원장·소비에는 반영됐지만 예산 사용액은 그대로입니다`, color: '#2563eb' });
  }
  // 마감 뒤 거래 정정이 예산에 반영되지 않고 보류된 분류. 읽지 못한 경우는 0건으로 보지 않는다.
  state.budgets.forEach(b => {
    if (b.heldCorrections === null) {
      checkItems.push({ key: `held-unk-${b.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `${b.category}: 미반영 정정 여부를 확인하지 못했습니다 (0건으로 보지 않음)`, color: '#d97706' });
    } else if (typeof b.heldCorrections === 'number' && b.heldCorrections > 0) {
      checkItems.push({ key: `held-${b.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `${b.category}: 마감 기간 거래 정정 ${b.heldCorrections}건이 아직 예산에 반영되지 않았습니다 (거래는 저장됨). 예산 관리에서 '미반영 차액 다시 확인'을 하세요`, color: '#d97706' });
    }
  });
  if (unconfirmedCount > 0) {
    checkItems.push({ key: 'unconfirmed-cancel', icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `미연결 취소 내역 ${unconfirmedCount}건: 소비·수입 합계가 미확정입니다 (자동 정정하지 않음)`, color: '#d97706' });
  }
  state.obligations.filter(o => !o.dueDate).forEach(o => {
    checkItems.push({ key: `warn-obl-${o.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `납부일 미정: ${o.description}`, color: '#d97706' });
  });
  state.obligations.filter(o => !o.budgetId).forEach(o => {
    checkItems.push({ key: `info-obl-${o.id}`, icon: <Info size={14} strokeWidth={1.5} />, text: `예산 미연결 의무: ${o.description} — 카드 소비 인식 후 중복 방지 처리됨`, color: '#2563eb' });
  });
  if (checkItems.length === 0) {
    checkItems.push({ key: 'ok', icon: <CheckCircle size={14} strokeWidth={1.5} />, text: '확인 필요 항목 없음', color: '#16a34a' });
  }

  const sectionStyle = { marginBottom: 12 };
  const cardBodyStyle = { padding: '0 24px 24px' };

  return (
    <div>
      {/* Period banner */}
      {!currentPeriod && (
        <Alert
          type="warning"
          showIcon
          message="진행 중인 급여 예산 기간이 없거나 하나로 정할 수 없어 예산 현황을 표시하지 않습니다. 예정 기간은 예산 관리에서 확인하세요."
          style={{ marginBottom: 16 }}
        />
      )}

      {/* Page header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24 }}>
        <div>
          <Title level={3} style={{ marginBottom: 4 }}>개인 재정 현황</Title>
          <Text type="secondary" style={{ display: 'block', marginBottom: 2 }}>기준일: {fmtDate(state.referenceDate)}</Text>
          {currentPeriod && (
            <Text type="secondary" style={{ display: 'block' }}>급여 예산 기간: {fmtDate(PERIOD_START)} ~ {fmtDate(PERIOD_END)}</Text>
          )}
        </div>
        <button
          onClick={onReload}
          style={{ marginTop: 4, padding: '4px 12px', fontSize: 12, cursor: 'pointer', border: '1px solid #d1d5db', borderRadius: 6, background: '#fff' }}
        >
          새로고침
        </button>
      </div>

      {/* Summary cards */}
      <Row gutter={12} className="summary-cards">
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" style={{ height: '100%' }}>
            <Statistic
              title={<span><Landmark size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />계좌 잔액 합계</span>}
              value={B !== null ? B : undefined}
              formatter={v => v !== undefined ? fmt(v as number) : <Text type="warning">미확인</Text>}
              valueStyle={{ fontSize: 22, fontWeight: 700 }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>목적자금 중복 없음</Text>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" style={{ height: '100%' }}>
            <Statistic
              title={<span><Shield size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />보호 자금 (P)</span>}
              value={P !== null ? P : undefined}
              formatter={v => v !== undefined ? fmt(v as number) : <Text type="warning">미확인</Text>}
              valueStyle={{ fontSize: 22, fontWeight: 700 }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>저축·비상금</Text>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" style={{ height: '100%' }}>
            <Statistic
              title={<span><CreditCard size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />미결제·예정 의무 (U)</span>}
              value={U !== null ? U : undefined}
              formatter={v => v !== undefined ? fmt(v as number) : <Text type="warning">미확인</Text>}
              valueStyle={{ fontSize: 22, fontWeight: 700, color: '#dc2626' }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>수동 등록 의무 (카드 채무는 자유 사용 가능액에서 별도 공제)</Text>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card
            size="small"
            className="card-highlight"
            style={{ height: '100%', borderLeft: '3px solid #2563eb' }}
          >
            <div data-testid="spendable-headline">
              <div style={{ fontSize: 12, color: '#4b5565', marginBottom: 8 }}>
                <TrendingUp size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />자유 사용 가능액
                {spend.status === 'provisional' && <Tag color="orange" style={{ marginLeft: 8 }}>잠정</Tag>}
              </div>
              {spend.status === 'blocked' ? (
                <>
                  <Text style={{ color: '#d97706', fontWeight: 700, fontSize: 22 }}>계산할 수 없음</Text>
                  <div style={{ fontSize: 12, marginTop: 4, color: '#6b7280' }}>
                    {spend.blockers.slice(0, 3).map(r => <div key={r}>· {r}</div>)}
                    {spend.blockers.length > 3 && <div>외 {spend.blockers.length - 3}건 (아래 상세 참고)</div>}
                  </div>
                </>
              ) : (
                <>
                  {spend.shortfall !== null ? (
                    <>
                      <Text style={{ color: '#dc2626', fontWeight: 700, fontSize: 12, display: 'block' }}>부족액</Text>
                      <Text style={{ color: '#dc2626', fontWeight: 700, fontSize: 22, fontVariantNumeric: 'tabular-nums' }}>{fmt(spend.shortfall)}</Text>
                    </>
                  ) : (
                    <Text style={{ color: (spend.amount as number) > 0 ? '#2563eb' : undefined, fontWeight: 700, fontSize: 22, fontVariantNumeric: 'tabular-nums' }}>
                      {fmt(spend.amount as number)}
                    </Text>
                  )}
                  {spend.status === 'provisional' && (
                    <div style={{ fontSize: 12, marginTop: 4, color: '#d97706' }}>
                      <div style={{ fontWeight: 600 }}>{`미확인 항목 ${spend.provisional.length}건 — 확인되면 확정됩니다`}</div>
                      {spend.provisional.slice(0, 3).map(r => <div key={r}>· {r}</div>)}
                      {spend.provisional.length > 3 && <div>외 {spend.provisional.length - 3}건 (아래 상세 참고)</div>}
                    </div>
                  )}
                </>
              )}
              <Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 6 }}>
                계좌·카테고리 설정에 저장된 범위 기준
              </Text>
            </div>
          </Card>
        </Col>
      </Row>

      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 20 }}>
        ※ 총 잔액은 자유 사용 가능액이 아닙니다.
      </Text>

      {/* 항목별 확인: 계좌·필수예산은 설정에 저장돼 있으므로 고르지 않는다. 남은 것은 항목마다 사람이 정해야 하는 결정뿐이다(화면 안 임시값). */}
      {hasDecisions && (
        <Card title="자유 사용 가능액 항목 확인" size="small" style={sectionStyle} styles={{ body: cardBodyStyle }}>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
            포함 계좌와 필수예산은 데이터 관리의 계좌·카테고리 설정에 저장된 값을 씁니다. 아래는 항목마다 확인이 필요한 것만 모았고, 이 화면에서만 쓰며 저장하지 않습니다. 정하지 않은 항목은 0원으로 보지 않고 ‘잠정’으로 표시합니다.
          </Text>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
            {(showNoProtected || showNoEssential) && (
              <div>
                <strong>없음 확인</strong>
                {showNoProtected && (
                  <label style={{ marginLeft: 12, color: '#d97706' }}>
                    <input
                      type="checkbox"
                      aria-label="보호자금 없음 확인"
                      checked={decisions.confirmNoProtected}
                      onChange={e => setDecisions(d => ({ ...d, confirmNoProtected: e.target.checked }))}
                    /> 포함 계좌에 보호자금이 없음을 확인
                  </label>
                )}
                {showNoEssential && (
                  <label style={{ marginLeft: 12, color: '#d97706' }}>
                    <input
                      type="checkbox"
                      aria-label="필수 예산 없음 확인"
                      checked={decisions.confirmNoEssential}
                      onChange={e => setDecisions(d => ({ ...d, confirmNoEssential: e.target.checked }))}
                    /> 필수예산이 없음을 확인
                  </label>
                )}
              </div>
            )}
            {state.obligations.length > 0 && (
              <div>
                <strong>수동 의무</strong>
                {state.obligations.map(o => (
                  <div key={o.id} style={{ marginLeft: 12, marginTop: 2 }}>
                    {o.description} {Number.isFinite(o.remainingAmount) ? fmt(o.remainingAmount) : '금액 미확인'}
                    {spend.review.obligations[o.id] && (
                      <select
                        aria-label={`중복 확인 ${o.description}`}
                        style={selectStyle}
                        value={decisions.obligationDecisions[o.id] ?? ''}
                        onChange={e => setDecisions(d => ({ ...d, obligationDecisions: withKey(d.obligationDecisions, o.id, e.target.value as 'separate' | 'duplicate' | '') }))}
                      >
                        <option value="">중복 여부 선택 ({spend.review.obligations[o.id].join(', ')})</option>
                        <option value="separate">카드 채무·예산 사용과 별개 (공제)</option>
                        <option value="duplicate">이미 반영됨 (중복, 제외)</option>
                      </select>
                    )}
                    {budgetSelect(`obl:${o.id}`, o.description)}
                  </div>
                ))}
              </div>
            )}
            {pendingPlans.length > 0 && (
              <div>
                <strong>이번 기간 미연결 납부 예정(M4)</strong>
                {pendingPlans.map(p => (
                  <div key={p.id} style={{ marginLeft: 12, marginTop: 2 }}>
                    {p.name} {fmt(p.expectedAmount)} · {p.dueDate ?? '날짜 미정'}
                    <select
                      aria-label={`예정 확인 ${p.name}`}
                      style={selectStyle}
                      value={decisions.planDecisions[p.id] ?? ''}
                      onChange={e => setDecisions(d => ({ ...d, planDecisions: withKey(d.planDecisions, p.id, e.target.value as 'include' | 'out' | '') }))}
                    >
                      <option value="">선택 안 함 (잠정: 안전하게 공제)</option>
                      <option value="include">이번에 확보</option>
                      <option value="out">범위 밖</option>
                    </select>
                    {decisions.planDecisions[p.id] === 'include' && (
                      <>
                        <select
                          aria-label={`같은 수동 의무 ${p.name}`}
                          style={selectStyle}
                          value={decisions.planSameAs[p.id] ?? ''}
                          onChange={e => setDecisions(d => ({ ...d, planSameAs: withKey(d.planSameAs, p.id, e.target.value) }))}
                        >
                          <option value="">같은 수동 의무 없음</option>
                          {state.obligations.map(o => <option key={o.id} value={o.id}>{o.description}와 같은 건</option>)}
                        </select>
                        {!decisions.planSameAs[p.id] && budgetSelect(`plan:${p.id}`, p.name)}
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      )}

      {/* Period summary */}
      <Card title="이번 기간" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        <Table
          size="small"
          showHeader={false}
          pagination={false}
          scroll={{ x: 'max-content' }}
          dataSource={[
            {
              key: 'income',
              label: <span><ArrowDownLeft size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />수입</span>,
              value: <Text style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(income)}</Text>,
            },
            {
              key: 'expense',
              label: <span><ArrowUpRight size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />순소비 (환불 반영)</span>,
              value: (
                <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
                  <Text style={{ color: expense < 0 ? '#2563eb' : '#dc2626', fontVariantNumeric: 'tabular-nums' }}>{fmtSigned(expense)}</Text>
                  {breakdown.refunded > 0 && (
                    <Text type="secondary" style={{ fontSize: 12 }}>{`실제 지출 ${fmt(breakdown.spent)} · 받은 환불 ${fmt(breakdown.refunded)}`}</Text>
                  )}
                </span>
              ),
            },
            {
              key: 'today',
              label: <span><Clock size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />오늘 소비 ({fmtDate(state.referenceDate)})</span>,
              value: <Text style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(todayExp)}</Text>,
            },
          ]}
          columns={[
            { dataIndex: 'label', key: 'label' },
            { dataIndex: 'value', key: 'value', align: 'right' },
          ]}
        />
      </Card>

      {/* Accounts & purpose funds */}
      <Card title="계좌·목적자금" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        <Table
          size="small"
          pagination={false}
          scroll={{ x: 'max-content' }}
          dataSource={accountRows}
          columns={accountColumns}
          rowClassName={row => {
            // children rows are purpose funds
            const isChild = state.purposeFunds.some(f => f.id === row.key);
            return isChild ? 'purpose-row' : '';
          }}
        />
      </Card>

      {/* Obligations */}
      <Card title="앞으로 나갈 돈" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        {state.obligations.length === 0 ? (
          <Text type="secondary">미결제 의무 없음</Text>
        ) : (
          <Table
            size="small"
            pagination={false}
          scroll={{ x: 'max-content' }}
            dataSource={obligationData}
            columns={obligationColumns}
          />
        )}
      </Card>

      {/* 카드 명세서: 카드 채무에 이미 반영된 결제 정보이므로 '앞으로 나갈 돈'(U)에 더하지 않는다 */}
      {state.cards !== undefined && (
        <Card title="카드 청구·납부" style={sectionStyle} styles={{ body: cardBodyStyle }}>
          {state.cards === null ? (
            <Text type="warning">카드 청구 자료를 불러오지 못했습니다. 미납 0원이 아니라 확인되지 않은 상태입니다.</Text>
          ) : state.cards.length === 0 ? (
            <Text type="secondary">등록된 카드 없음</Text>
          ) : (
            <>
              <Table
                size="small"
                pagination={false}
                scroll={{ x: 'max-content' }}
                dataSource={state.cards.map(c => ({ ...c, key: c.cardId }))}
                columns={[
                  { title: '카드', dataIndex: 'name', key: 'name' },
                  {
                    title: '확정 명세서 미납', dataIndex: 'outstanding', key: 'outstanding', align: 'right' as const,
                    render: (v: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</span>,
                  },
                  {
                    title: '결제일(입력)', dataIndex: 'nextDueDate', key: 'nextDueDate',
                    render: (v: string | null) => v ?? <Text type="secondary">-</Text>,
                  },
                  {
                    title: '출금 계좌', key: 'settlementAccountId',
                    render: (_: unknown, c: { unverifiedCount: number; recheckCount: number; settlementAccountId: string; settlementAccountIds?: string[] }) => {
                      const ids = c.settlementAccountIds ?? [c.settlementAccountId];
                      if (ids.length > 1) return <Text type="secondary">명세서별로 다름({ids.map(i => state.accounts.find(a => a.id === i)?.name ?? i).join(', ')})</Text>;
                      return state.accounts.find(a => a.id === ids[0])?.name ?? ids[0];
                    },
                  },
                  {
                    title: '확인', key: 'check',
                    render: (_: unknown, c: { unverifiedCount: number; recheckCount: number }) => (
                      <span>
                        {c.unverifiedCount > 0 && <Tag color="orange">대조·납부 연결 미확인 {c.unverifiedCount}건</Tag>}
                        {c.recheckCount > 0 && <Tag color="gold">환불 재대조 {c.recheckCount}건</Tag>}
                        {c.unverifiedCount === 0 && c.recheckCount === 0 && <Text type="secondary">-</Text>}
                      </span>
                    ),
                  },
                ]}
              />
              <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 8 }}>
                명세서 미납은 카드 채무의 결제 정보이며 위 ‘미결제·예정 의무’ 합계에 더하지 않습니다.
              </Text>
            </>
          )}
        </Card>
      )}

      {/* Budget vs actual */}
      <Card title="분류별 소비" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        <Table
          size="small"
          pagination={false}
          scroll={{ x: 'max-content' }}
          dataSource={budgetData}
          columns={budgetColumns}
          rowClassName={row => row.overrun > 0 ? 'overrun-row' : ''}
        />
      </Card>

      {/* Free amount breakdown */}
      <Card title="자유 사용 가능액 상세" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        <div data-testid="spendable-detail">
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
            기준일 {spend.basis.referenceDate}
            {spend.basis.periodStart && ` · 급여 기간 ${spend.basis.periodStart} ~ ${spend.basis.periodEnd}`}
            {` · 포함 계좌 ${spend.basis.accountIds.length}개 · 필수예산 ${spend.basis.budgetIds.length}개`}
          </Text>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
            포함 계좌와 필수예산은 데이터 관리의 계좌·카테고리 설정에서 바꿉니다. 용돈계좌 잔액은 따로 빼지 않고 포함 계좌 합계에 더합니다.
          </Text>
          <Table
            size="small"
            showHeader={false}
            pagination={false}
            scroll={{ x: 'max-content' }}
            dataSource={calcData}
            columns={calcColumns}
            rowClassName={row => row.key === 'free' ? 'calc-result' : ''}
          />
          {spend.blockers.length > 0 && (
            <div style={{ marginTop: 10, padding: '8px 12px', background: '#fffbeb', borderRadius: 8, fontSize: 12, color: '#d97706' }}>
              <div style={{ fontWeight: 600 }}>계산할 수 없는 이유와 해야 할 일 — 숫자를 만들지 않습니다</div>
              {spend.blockers.map(r => <div key={r}>· {r}</div>)}
            </div>
          )}
          {spend.provisional.length > 0 && (
            <div style={{ marginTop: 10, padding: '8px 12px', background: '#fffbeb', borderRadius: 8, fontSize: 12, color: '#d97706' }}>
              <div style={{ fontWeight: 600 }}>{`잠정 사유 — 미확인 항목 ${spend.provisional.length}건 (0원이나 확정으로 보지 않습니다)`}</div>
              {spend.provisional.map(r => <div key={r}>· {r}</div>)}
            </div>
          )}
          {deductLines.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 12 }}>
              <div style={{ fontWeight: 600 }}>별도로 공제한 항목</div>
              {deductLines.map(l => (
                <div key={l.key}>· {`${l.label}: ${fmt(l.amount)}${l.reason ? ` (${l.reason})` : ''}`}</div>
              ))}
            </div>
          )}
          {otherLines.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 12, color: '#6b7280' }}>
              <div style={{ fontWeight: 600 }}>공제하지 않은 항목과 이유</div>
              {otherLines.map(l => (
                <div key={l.key}>· {`${l.label}${l.listed !== undefined ? ` ${fmt(l.listed)}` : ''}: ${l.reason ?? ''}`}</div>
              ))}
            </div>
          )}
          {spend.notes.length > 0 && (
            <div style={{ marginTop: 10, fontSize: 12, color: '#2563eb' }}>
              <div style={{ fontWeight: 600 }}>참고·확인 항목 (금액에 더하지 않음)</div>
              {spend.notes.map(n => <div key={n}>· {n}</div>)}
            </div>
          )}
        </div>
      </Card>

      {/* 확인할 정보 */}
      <Card title="확인할 정보" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
          {checkItems.map(item => (
            <div key={item.key} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, color: item.color }}>
              <span style={{ flexShrink: 0, marginTop: 1 }}>{item.icon}</span>
              <span>{item.text}</span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
