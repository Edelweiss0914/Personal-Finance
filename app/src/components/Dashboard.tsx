import { useMemo, Fragment } from 'react';
import type { FinancialState } from '../types/finance';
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
} from '../logic/calculations';
import { PERIOD_START, PERIOD_END } from '../data/synthetic';

interface Props {
  state: FinancialState;
}

function fmt(n: number): string {
  return n.toLocaleString('ko-KR') + '원';
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function Dashboard({ state }: Props) {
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
  const todayExp = useMemo(
    () => todayExpense(state.transactions, state.referenceDate),
    [state.transactions, state.referenceDate]
  );

  const hasUnknown = state.accounts.some(a => a.balance === null) ||
    state.purposeFunds.some(f => f.amount === null);

  return (
    <div className="dashboard">
      {/* Demo banner */}
      <header className="demo-banner">
        <span className="demo-label">데모 데이터</span>
        <span className="demo-sub">실제 연동 없음 · 합성 데이터 · 재시작 시 초기화</span>
      </header>

      <h1 className="page-title">개인 재정 현황</h1>
      <p className="ref-date">기준일: {fmtDate(state.referenceDate)}</p>
      <p className="period-label">
        기간: {fmtDate(PERIOD_START)} ~ {fmtDate(PERIOD_END)}
      </p>

      {/* Summary cards */}
      <section className="summary-cards">
        <SummaryCard
          label="계좌 잔액 합계"
          value={B}
          note="목적자금 중복 없음"
        />
        <SummaryCard
          label="보호 자금 (P)"
          value={P}
          note="저축·비상금"
        />
        <SummaryCard
          label="미결제·예정 의무 (U)"
          value={U}
          note="카드대금 포함"
          danger
        />
        <SummaryCard
          label="미배정 여유"
          value={freeResult.amount}
          isPending={freeResult.isPending}
          pendingReasons={freeResult.reasons}
          highlight
        />
      </section>

      <p className="disclaimer">※ 총 잔액은 자유소비 가능액이 아닙니다.</p>

      {/* Period summary */}
      <section className="section">
        <h2>이번 기간</h2>
        <table className="data-table">
          <tbody>
            <tr><td>수입</td><td className="num">{fmt(income)}</td></tr>
            <tr><td>소비</td><td className="num danger">{fmt(expense)}</td></tr>
            <tr><td>오늘 소비 ({fmtDate(state.referenceDate)})</td><td className="num">{fmt(todayExp)}</td></tr>
          </tbody>
        </table>
      </section>

      {/* Accounts & purpose funds */}
      <section className="section">
        <h2>계좌·목적자금</h2>
        {hasUnknown && (
          <p className="unknown-warning">미확인 잔액이 있습니다. 계산이 보류될 수 있습니다.</p>
        )}
        <table className="data-table">
          <thead>
            <tr>
              <th>계좌</th>
              <th>잔액</th>
              <th>기준 시각</th>
              <th>상태</th>
            </tr>
          </thead>
          <tbody>
            {state.accounts.map(acc => {
              const funds = state.purposeFunds.filter(f => f.accountId === acc.id);
              return (
                <Fragment key={acc.id}>
                  <tr>
                    <td>{acc.name}</td>
                    <td className={`num ${acc.balance === null ? 'unknown' : ''}`}>
                      {acc.balance === null ? '미확인' : fmt(acc.balance)}
                    </td>
                    <td>{fmtDate(acc.balanceAt)}</td>
                    <td><span className={`status-badge status-${acc.status}`}>{acc.status}</span></td>
                  </tr>
                  {funds.map(f => (
                    <tr key={f.id} className="purpose-fund-row">
                      <td className="indent">└ {f.purpose}{f.isProtected ? <span className="protected-mark" title="보호 자금" /> : null}</td>
                      <td className={`num ${f.amount === null ? 'unknown' : ''}`}>
                        {f.amount === null ? '미확인' : fmt(f.amount)}
                      </td>
                      <td></td>
                      <td><span className={`status-badge status-${f.status}`}>{f.status}</span></td>
                    </tr>
                  ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </section>

      {/* Obligations */}
      <section className="section">
        <h2>앞으로 나갈 돈</h2>
        {state.obligations.length === 0 ? (
          <p className="empty">미결제 의무 없음</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>항목</th>
                <th>남은 금액</th>
                <th>납부일</th>
                <th>출금 계좌</th>
                <th>예산 연결</th>
                <th>상태</th>
              </tr>
            </thead>
            <tbody>
              {state.obligations.map(obl => {
                const acc = state.accounts.find(a => a.id === obl.accountId);
                const budget = obl.budgetId
                  ? state.budgets.find(b => b.id === obl.budgetId)
                  : null;
                return (
                  <tr key={obl.id}>
                    <td>{obl.description}</td>
                    <td className="num danger">{fmt(obl.remainingAmount)}</td>
                    <td>{obl.dueDate ? fmtDate(obl.dueDate) : '미정'}</td>
                    <td>{acc?.name ?? obl.accountId}</td>
                    <td>{budget ? budget.category : <span className="unknown">미연결</span>}</td>
                    <td><span className={`status-badge status-${obl.status}`}>{obl.status}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {/* Budget vs actual */}
      <section className="section">
        <h2>분류별 소비</h2>
        <table className="data-table">
          <thead>
            <tr>
              <th>분류</th>
              <th>예산</th>
              <th>소비</th>
              <th>남은 예산</th>
              <th>초과</th>
            </tr>
          </thead>
          <tbody>
            {state.budgets.map(b => {
              const remaining = Math.max(b.targetAmount - b.recognizedExpense, 0);
              const overrun = budgetOverrun(b);
              return (
                <tr key={b.id} className={overrun > 0 ? 'overrun-row' : ''}>
                  <td>{b.category}</td>
                  <td className="num">{fmt(b.targetAmount)}</td>
                  <td className="num">{fmt(b.recognizedExpense)}</td>
                  <td className={`num ${remaining === 0 ? 'danger' : ''}`}>{fmt(remaining)}</td>
                  <td className="num danger">{overrun > 0 ? fmt(overrun) : '-'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {/* Free amount breakdown */}
      <section className="section">
        <h2>여유 계산 상세</h2>
        <table className="data-table calc-breakdown">
          <tbody>
            <tr>
              <td>계좌 잔액 합계 (B)</td>
              <td className="num">{B !== null ? fmt(B) : <span className="unknown">미확인</span>}</td>
            </tr>
            <tr>
              <td className="indent">- 보호 자금 (P)</td>
              <td className="num danger">{P !== null ? fmt(P) : <span className="unknown">미확인</span>}</td>
            </tr>
            <tr>
              <td className="indent">- 미결제 의무 (U)</td>
              <td className="num danger">{U !== null ? fmt(U) : <span className="unknown">미확인</span>}</td>
            </tr>
            <tr>
              <td className="indent">- 남은 예산 커버 필요액 (E)</td>
              <td className="num danger">{E !== null ? fmt(E) : <span className="unknown">미확인</span>}</td>
            </tr>
            <tr className="result-row">
              <td>= 미배정 여유</td>
              <td className={`num ${freeResult.amount !== null && freeResult.amount < 0 ? 'danger' : freeResult.amount !== null && freeResult.amount > 0 ? 'positive' : ''}`}>
                {freeResult.isPending
                  ? <span className="pending">계산 보류</span>
                  : fmt(freeResult.amount as number)}
              </td>
            </tr>
          </tbody>
        </table>
        {freeResult.isPending && freeResult.reasons.length > 0 && (
          <ul className="pending-reasons">
            {freeResult.reasons.map(r => <li key={r}>{r}</li>)}
          </ul>
        )}
      </section>

      {/* Items to check */}
      <section className="section">
        <h2>확인할 정보</h2>
        <ul className="check-list">
          {state.accounts.filter(a => a.balance === null).map(a => (
            <li key={a.id} className="unknown">미확인 잔액: {a.name}</li>
          ))}
          {state.purposeFunds.filter(f => f.amount === null).map(f => (
            <li key={f.id} className="unknown">미확인 목적자금: {f.purpose}</li>
          ))}
          {state.transactions.filter(t => !t.budgetId && t.type === 'expense').map(t => (
            <li key={t.id} className="warn">예산 미연결 소비: {t.category} {fmt(t.amount)} ({fmtDate(t.date)})</li>
          ))}
          {state.obligations.filter(o => !o.dueDate).map(o => (
            <li key={o.id} className="warn">납부일 미정: {o.description}</li>
          ))}
          {state.obligations.filter(o => !o.budgetId).map(o => (
            <li key={o.id} className="info">예산 미연결 의무: {o.description} — 카드 소비 인식 후 중복 방지 처리됨</li>
          ))}
          {state.accounts.filter(a => a.balance === null).length === 0 &&
           state.purposeFunds.filter(f => f.amount === null).length === 0 &&
           state.transactions.filter(t => !t.budgetId && t.type === 'expense').length === 0 &&
           state.obligations.filter(o => !o.dueDate).length === 0 && (
            <li className="ok">확인 필요 항목 없음</li>
          )}
        </ul>
      </section>
    </div>
  );
}

interface SummaryCardProps {
  label: string;
  value: number | null;
  note?: string;
  danger?: boolean;
  highlight?: boolean;
  isPending?: boolean;
  pendingReasons?: string[];
}

function SummaryCard({ label, value, note, danger, highlight, isPending, pendingReasons }: SummaryCardProps) {
  return (
    <div className={`summary-card ${highlight ? 'highlight' : ''}`}>
      <div className="card-label">{label}</div>
      <div className={`card-value ${danger ? 'danger' : ''} ${highlight && value !== null && value > 0 ? 'positive' : ''} ${highlight && value !== null && value < 0 ? 'danger' : ''}`}>
        {isPending
          ? <span className="pending">계산 보류</span>
          : value === null
          ? <span className="unknown">미확인</span>
          : value.toLocaleString('ko-KR') + '원'}
      </div>
      {note && <div className="card-note">{note}</div>}
      {isPending && pendingReasons && pendingReasons.length > 0 && (
        <div className="card-note pending">{pendingReasons.join(', ')}</div>
      )}
    </div>
  );
}
