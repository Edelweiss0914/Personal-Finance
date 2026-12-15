import { useMemo } from 'react';
import { Typography } from 'antd';
import {
  PieChart, Pie, Cell, Tooltip, Legend,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, ResponsiveContainer,
} from 'recharts';
import type { FinancialState } from '../types/finance';
import type { ApiBudgetPeriod } from '../api/types';

const { Title } = Typography;

const PIE_COLORS = ['#2563eb', '#16a34a', '#dc2626', '#d97706', '#7c3aed', '#0891b2', '#be185d', '#65a30d'];

function fmt(n: number) { return n.toLocaleString('ko-KR') + '원'; }

interface Props {
  state: FinancialState;
  currentPeriod: ApiBudgetPeriod | null;
}

export function ChartsPanel({ state, currentPeriod }: Props) {
  const categoryMap = useMemo(() => {
    const m = new Map<number, string>();
    if (currentPeriod) {
      currentPeriod.allocations.forEach((alloc, i) => {
        const budget = state.budgets[i];
        if (budget) m.set(alloc.category_id, budget.category);
      });
    }
    return m;
  }, [currentPeriod, state.budgets]);

  const pieData = useMemo(() => {
    if (!currentPeriod) return [];
    return currentPeriod.allocations
      .filter(a => a.recognized_expense > 0)
      .map(a => ({
        name: categoryMap.get(a.category_id) ?? `카테고리 #${a.category_id}`,
        value: a.recognized_expense,
      }));
  }, [currentPeriod, categoryMap]);

  const barData = useMemo(() => {
    const monthMap = new Map<string, { income: number; expense: number }>();

    state.transactions.forEach(t => {
      const month = t.date.toISOString().slice(0, 7);
      const entry = monthMap.get(month) ?? { income: 0, expense: 0 };
      if (t.type === 'income') entry.income += t.amount;
      else if (t.type === 'expense' || t.type === 'card_payment') entry.expense += t.amount;
      monthMap.set(month, entry);
    });

    const sorted = Array.from(monthMap.entries()).sort((a, _b) => a[0].localeCompare(_b[0]));
    const last6 = sorted.slice(-6);

    return last6.map(([month, v]) => ({
      month: `${parseInt(month.slice(5))}월`,
      수입: v.income,
      지출: v.expense,
    }));
  }, [state.transactions]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }}>
      {/* Section A */}
      <div>
        <Title level={5} style={{ marginBottom: 16 }}>카테고리별 지출</Title>
        {!currentPeriod || pieData.length === 0 ? (
          <span style={{ color: '#6b7280' }}>진행 중인 예산 기간 없음</span>
        ) : (
          <ResponsiveContainer width="100%" height={320}>
            <PieChart>
              <Pie
                data={pieData}
                dataKey="value"
                nameKey="name"
                cx="50%"
                cy="50%"
                outerRadius={110}
                label={({ name, value }: { name?: string; value?: number }) => `${name ?? ''} ${fmt(Number(value ?? 0))}`}
                labelLine={false}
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

      {/* Section B */}
      <div>
        <Title level={5} style={{ marginBottom: 16 }}>월별 수입/지출</Title>
        {barData.length === 0 ? (
          <span style={{ color: '#6b7280' }}>거래 데이터 없음</span>
        ) : (
          <ResponsiveContainer width="100%" height={320}>
            <BarChart data={barData} margin={{ top: 8, right: 16, left: 16, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="month" />
              <YAxis tickFormatter={(v: number) => v.toLocaleString('ko-KR') + '원'} width={90} />
              <Tooltip formatter={(v: unknown) => fmt(Number(v ?? 0))} />
              <Legend />
              <Bar dataKey="수입" fill="#16a34a" />
              <Bar dataKey="지출" fill="#dc2626" />
            </BarChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
}
