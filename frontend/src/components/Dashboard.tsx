import { useMemo } from 'react';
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
  remainingBudgetCoverage,
  freeAmount,
  budgetOverrun,
  totalIncome,
  totalExpense,
  todayExpense,
  isSpending,
  periodAmount,
  spendingBreakdown,
  unconfirmedCancelCount,
} from '../logic/calculations';

const { Title, Text } = Typography;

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

function fmtDate(d: Date): string {
  return d.toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' });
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
  const PERIOD_START = currentPeriod ? new Date(currentPeriod.start_date) : new Date();
  const PERIOD_END = currentPeriod ? new Date(currentPeriod.end_date) : new Date();
  const B = useMemo(() => totalBalance(state.accounts), [state.accounts]);
  const P = useMemo(() => protectedAmount(state.purposeFunds), [state.purposeFunds]);
  const U = useMemo(() => totalObligations(state.obligations), [state.obligations]);
  const E = useMemo(
    () => remainingBudgetCoverage(state.budgets, state.obligations),
    [state.budgets, state.obligations]
  );
  const freeResult = useMemo(() => freeAmount(state), [state]);

  const income = useMemo(
    () => totalIncome(state.transactions, PERIOD_START, PERIOD_END),
    [state.transactions]
  );
  const expense = useMemo(
    () => totalExpense(state.transactions, PERIOD_START, PERIOD_END),
    [state.transactions]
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
    { title: '예산', dataIndex: 'targetAmount', key: 'targetAmount', align: 'right' as const, render: (v: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</span> },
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
      title: '초과',
      dataIndex: 'overrun',
      key: 'overrun',
      align: 'right' as const,
      render: (v: number) => v > 0
        ? <Text style={{ color: '#dc2626', fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</Text>
        : <Text type="secondary">-</Text>,
    },
  ];

  const budgetData = state.budgets.map(b => ({
    key: b.id,
    category: b.category,
    targetAmount: b.targetAmount,
    recognizedExpense: b.recognizedExpense,
    remaining: Math.max(b.targetAmount - b.recognizedExpense, 0),
    overrun: budgetOverrun(b),
  }));

  // ── Calc breakdown table ──────────────────────────────────────────
  const calcColumns = [
    { dataIndex: 'label', key: 'label' },
    { dataIndex: 'value', key: 'value', align: 'right' as const },
  ];

  const fmtOrUnknown = (v: number | null) =>
    v === null ? <Text type="warning">미확인</Text> : <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmt(v)}</span>;

  const calcData = [
    { key: 'B', label: '계좌 잔액 합계 (B)', value: fmtOrUnknown(B) },
    { key: 'P', label: <Text type="secondary">- 보호 자금 (P)</Text>, value: <Text style={{ color: '#dc2626' }}>{B !== null ? fmtOrUnknown(P) : fmtOrUnknown(null)}</Text> },
    { key: 'U', label: <Text type="secondary">- 미결제 의무 (U)</Text>, value: <Text style={{ color: '#dc2626' }}>{fmtOrUnknown(U)}</Text> },
    { key: 'E', label: <Text type="secondary">- 남은 예산 커버 필요액 (E)</Text>, value: <Text style={{ color: '#dc2626' }}>{fmtOrUnknown(E)}</Text> },
    {
      key: 'free',
      label: '= 미배정 여유',
      value: freeResult.isPending
        ? <Text style={{ color: '#d97706', fontWeight: 700 }}>계산 보류</Text>
        : <Text style={{ color: freeResult.amount !== null && freeResult.amount < 0 ? '#dc2626' : freeResult.amount !== null && freeResult.amount > 0 ? '#16a34a' : undefined, fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>{fmt(freeResult.amount as number)}</Text>,
    },
  ];

  // ── 확인할 정보 ───────────────────────────────────────────────────
  type CheckItem = { key: string; icon: ReactNode; text: string; color: string };
  const checkItems: CheckItem[] = [];

  state.accounts.filter(a => a.balance === null).forEach(a => {
    checkItems.push({ key: `unk-acc-${a.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `미확인 잔액: ${a.name}`, color: '#d97706' });
  });
  state.purposeFunds.filter(f => f.amount === null).forEach(f => {
    checkItems.push({ key: `unk-pf-${f.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `미확인 목적자금: ${f.purpose}`, color: '#d97706' });
  });
  const budgetCategories = new Set(state.budgets.map(b => b.category));
  state.transactions.filter(t => isSpending(t) && periodAmount(t) > 0 && t.categoryId != null && !budgetCategories.has(t.category) && currentPeriod && t.date >= new Date(currentPeriod.start_date) && t.date <= new Date(currentPeriod.end_date)).forEach(t => {
    checkItems.push({ key: `warn-tx-${t.id}`, icon: <AlertTriangle size={14} strokeWidth={1.5} />, text: `예산 미연결 소비: ${t.category} ${fmt(periodAmount(t))} (${fmtDate(t.date)})`, color: '#d97706' });
  });
  // 이 기간에 받은 환불 중 같은 분류의 예산 배정이 없는 것: 원장·소비에는 반영됐지만 예산에는 반영되지 않았다.
  const unbudgetedRefunds = currentPeriod
    ? state.transactions.filter(t => t.type === 'expense' && t.isRefundRow && !t.unconfirmedCancel && periodAmount(t) < 0
        && (t.categoryId == null || !budgetCategories.has(t.category))
        && t.date >= PERIOD_START && t.date <= PERIOD_END)
    : [];
  if (unbudgetedRefunds.length > 0) {
    const sum = unbudgetedRefunds.reduce((acc, t) => acc + -periodAmount(t), 0);
    checkItems.push({ key: 'refund-no-budget', icon: <Info size={14} strokeWidth={1.5} />, text: `예산에는 반영되지 않은 환불 ${unbudgetedRefunds.length}건 (${fmt(sum)}): 이 기간에 같은 분류의 예산 배정이 없어 원장·소비에는 반영됐지만 예산 사용액은 그대로입니다`, color: '#2563eb' });
  }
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
            <Text type="secondary" style={{ fontSize: 12 }}>카드대금 포함</Text>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card
            size="small"
            className="card-highlight"
            style={{ height: '100%', borderLeft: '3px solid #2563eb' }}
          >
            {freeResult.isPending ? (
              <>
                <div style={{ fontSize: 12, color: '#4b5565', marginBottom: 8 }}>
                  <TrendingUp size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />미배정 여유
                </div>
                <Text style={{ color: '#d97706', fontWeight: 700, fontSize: 22 }}>계산 보류</Text>
                {freeResult.reasons.length > 0 && (
                  <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                    {freeResult.reasons.join(', ')}
                  </Text>
                )}
              </>
            ) : (
              <Statistic
                title={<span><TrendingUp size={14} strokeWidth={1.5} color="currentColor" style={{ verticalAlign: 'middle', marginRight: 6 }} />미배정 여유</span>}
                value={freeResult.amount !== null ? freeResult.amount : undefined}
                formatter={v => v !== undefined ? fmt(v as number) : <Text type="warning">미확인</Text>}
                valueStyle={{
                  fontSize: 22,
                  fontWeight: 700,
                  color: freeResult.amount !== null && freeResult.amount < 0
                    ? '#dc2626'
                    : freeResult.amount !== null && freeResult.amount > 0
                    ? '#2563eb'
                    : undefined,
                }}
              />
            )}
          </Card>
        </Col>
      </Row>

      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 20 }}>
        ※ 총 잔액은 자유소비 가능액이 아닙니다.
      </Text>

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
                    title: '출금 계좌', dataIndex: 'settlementAccountId', key: 'settlementAccountId',
                    render: (v: string) => state.accounts.find(a => a.id === v)?.name ?? v,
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
      <Card title="여유 계산 상세" style={sectionStyle} styles={{ body: cardBodyStyle }}>
        <Table
          size="small"
          showHeader={false}
          pagination={false}
          scroll={{ x: 'max-content' }}
          dataSource={calcData}
          columns={calcColumns}
          rowClassName={row => row.key === 'free' ? 'calc-result' : ''}
        />
        {freeResult.isPending && freeResult.reasons.length > 0 && (
          <div style={{ marginTop: 10, padding: '8px 12px', background: '#fffbeb', borderRadius: 8, fontSize: 12, color: '#d97706' }}>
            {freeResult.reasons.map(r => <div key={r}>· {r}</div>)}
          </div>
        )}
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
