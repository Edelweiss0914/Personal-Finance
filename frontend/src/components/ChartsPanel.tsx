import { useMemo } from 'react';
import { Alert, Typography } from 'antd';
import {
  PieChart, Pie, Cell, Tooltip, Legend,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, ResponsiveContainer, ReferenceLine,
} from 'recharts';
import type { FinancialState } from '../types/finance';
import type { ApiBudgetPeriod } from '../api/types';
import {
  countInvalidDates, expenseByCategory, isValidRange, monthlySpendingBreakdown, monthlyTotals,
  spendingBreakdown, unconfirmedCancelCount,
} from '../logic/calculations';

const { Title } = Typography;

const PIE_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#d97706', '#7c3aed', '#0891b2', '#be185d', '#65a30d'];

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

/** 마이너스(환불이 더 큼)를 0으로 자르지 않고 부호 그대로 보여준다. */
function fmtSigned(n: number) { return (n < 0 ? '-' : '') + Math.abs(n).toLocaleString('ko-KR') + '원'; }

interface Props {
  state: FinancialState;
  currentPeriod: ApiBudgetPeriod | null;
}

export function ChartsPanel({ state, currentPeriod }: Props) {
  const invalidDateCount = useMemo(() => countInvalidDates(state.transactions), [state.transactions]);
  // 원거래와 연결되지 않은 옛 취소: 확정 합계에서 빠져 있으므로 0원으로 확정해 보이지 않게 알린다.
  const unconfirmedCount = useMemo(() => unconfirmedCancelCount(state.transactions), [state.transactions]);

  // Invalid period bounds are reported separately and never treated as "0원".
  const periodRange = useMemo(() => {
    if (!currentPeriod) return null;
    const from = new Date(currentPeriod.start_date);
    const to = new Date(currentPeriod.end_date);
    return isValidRange(from, to) ? { from, to } : 'invalid' as const;
  }, [currentPeriod]);

  // 분류별 순소비. 환불만 있는 분류는 음수 그대로 두고, 원형 차트에는 양수만 그린다.
  const categoryNet = useMemo(() => {
    if (!periodRange || periodRange === 'invalid') return [];
    return expenseByCategory(state.transactions, periodRange.from, periodRange.to);
  }, [periodRange, state.transactions]);
  const pieData = useMemo(() => categoryNet.filter(c => c.value > 0), [categoryNet]);
  const hasNegativeCategory = categoryNet.some(c => c.value < 0);

  // 실제 지출 / 받은 환불 / 순소비를 구분한다. 거래가 없는 기간(rows 0)과 순액만 0원인 기간을 섞지 않는다.
  const breakdown = useMemo(() => {
    if (!periodRange || periodRange === 'invalid') return null;
    return spendingBreakdown(state.transactions, periodRange.from, periodRange.to);
  }, [periodRange, state.transactions]);
  const monthlyDetail = useMemo(() => monthlySpendingBreakdown(state.transactions).slice(-6), [state.transactions]);

  const barData = useMemo(() => {
    return monthlyTotals(state.transactions).slice(-6).map(v => ({
      month: `${parseInt(v.month.slice(5))}월`,
      수입: v.income,
      순소비: v.expense,
    }));
  }, [state.transactions]);

  const unconfirmedInPeriod = useMemo(() => {
    if (!periodRange || periodRange === 'invalid') return 0;
    return unconfirmedCancelCount(state.transactions, periodRange.from, periodRange.to);
  }, [periodRange, state.transactions]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }}>
      {unconfirmedCount > 0 && (
        <Alert
          type="warning"
          showIcon
          message={`미연결 취소 내역 ${unconfirmedCount}건이 있어 합계가 미확정입니다. 원거래와 연결되지 않은 옛 취소라 자동으로 수정하거나 0원으로 확정하지 않았습니다.`}
        />
      )}
      {invalidDateCount > 0 && (
        <Alert
          type="warning"
          showIcon
          message={`날짜가 올바르지 않은 거래 ${invalidDateCount}건을 차트 집계에서 제외했습니다. 아래 합계는 확정값이 아닙니다.`}
        />
      )}
      {/* Section A */}
      <div>
        <Title level={5} style={{ marginBottom: 4 }}>급여기간별 분류 순소비 (환불 반영)</Title>
        {currentPeriod && periodRange !== 'invalid' && (
          <div style={{ color: '#6b7280', fontSize: 13, marginBottom: 12 }}>
            {`급여 예산 기간 ${currentPeriod.start_date} ~ ${currentPeriod.end_date} (10일~다음 달 9일 기준)`}
          </div>
        )}
        {!currentPeriod ? (
          <span style={{ color: '#6b7280' }}>진행 중인 급여 예산 기간이 없거나 하나로 정할 수 없습니다. 예정 기간은 예산 관리에서 확인하세요.</span>
        ) : periodRange === 'invalid' ? (
          <span style={{ color: '#b45309' }}>예산 기간 날짜가 올바르지 않아 차트를 표시할 수 없음</span>
        ) : (breakdown?.rows ?? 0) === 0 && invalidDateCount > 0 ? (
          <span style={{ color: '#b45309' }}>표시할 수 있는 지출 없음 (날짜 오류 거래 {invalidDateCount}건은 집계 제외, 0원으로 확정할 수 없음)</span>
        ) : (breakdown?.rows ?? 0) === 0 && unconfirmedInPeriod > 0 ? (
          <span style={{ color: '#b45309' }}>표시할 수 있는 지출 없음 (미연결 취소 내역 {unconfirmedInPeriod}건은 확정 집계에서 제외, 0원으로 확정할 수 없음)</span>
        ) : (breakdown?.rows ?? 0) === 0 ? (
          <span style={{ color: '#6b7280' }}>지출 내역 없음 (인식된 지출 0원)</span>
        ) : (
          <div>
            <div style={{ marginBottom: 8 }}>
              {`실제 지출 ${fmt(breakdown!.spent)} · 받은 환불 ${fmt(breakdown!.refunded)} · 순소비 ${fmtSigned(breakdown!.net)}`}
            </div>
            {pieData.length === 0 && (
              <div style={{ color: '#6b7280', marginBottom: 8 }}>원형 차트로 표시할 양수 소비가 없습니다. 아래 목록에서 확인하세요.</div>
            )}
            {(hasNegativeCategory || pieData.length === 0) && (
              <ul style={{ margin: '0 0 8px', paddingLeft: 20 }} aria-label="분류별 순소비 목록">
                {categoryNet.map(c => (
                  <li key={c.name} style={{ color: c.value < 0 ? '#2563eb' : undefined }}>{`${c.name} ${fmtSigned(c.value)}`}</li>
                ))}
                {categoryNet.length === 0 && <li>{'분류별 순소비 0원 (실제 지출과 환불이 같음)'}</li>}
              </ul>
            )}
          {pieData.length > 0 && (
          <ResponsiveContainer width="100%" height={320}>
            <PieChart>
              <Pie
                data={pieData}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                outerRadius={110}
              >
                {pieData.map((_, i) => (
                  <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                ))}
              </Pie>
              <Tooltip formatter={(v: unknown) => fmt(Number(v ?? 0))} />
              <Legend formatter={(name: string) => name} />
            </PieChart>
          </ResponsiveContainer>
          )}
          </div>
        )}
      </div>

      {/* Section B */}
      <div>
        <Title level={5} style={{ marginBottom: 4 }}>달력월 소비 (1일~말일): 월별 수입 / 순소비</Title>
        <div style={{ color: '#6b7280', fontSize: 13, marginBottom: 12 }}>급여기간과 별개로 달력 기준이며, 환불은 받은 달에서 차감합니다.</div>
        {barData.length === 0 && invalidDateCount > 0 ? (
          <span style={{ color: '#b45309' }}>표시할 수 있는 거래 없음 (날짜 오류 거래 {invalidDateCount}건 제외)</span>
        ) : barData.length === 0 ? (
          <span style={{ color: '#6b7280' }}>거래 데이터 없음</span>
        ) : (
          <ResponsiveContainer width="100%" height={320}>
            <BarChart data={barData} margin={{ top: 8, right: 16, left: 16, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="month" />
              <YAxis tickFormatter={(v: number) => v.toLocaleString('ko-KR') + '원'} width={90} />
              <Tooltip formatter={(v: unknown) => fmt(Number(v ?? 0))} />
              <Legend />
              <ReferenceLine y={0} stroke="#6b7280" />
              <Bar dataKey="수입" fill="#16a34a" />
              <Bar dataKey="순소비" fill="#dc2626" />
            </BarChart>
          </ResponsiveContainer>
        )}
        {monthlyDetail.length > 0 && (
          <ul style={{ margin: '8px 0 0', paddingLeft: 20, fontSize: 13 }} aria-label="월별 순소비 목록">
            {monthlyDetail.map(m => (
              <li key={m.month} style={{ color: m.net < 0 ? '#2563eb' : undefined }}>
                {`${parseInt(m.month.slice(5))}월 순소비 ${fmtSigned(m.net)} (실제 지출 ${fmt(m.spent)} · 받은 환불 ${fmt(m.refunded)})`}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
