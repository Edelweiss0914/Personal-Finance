import { isMoney, validDate } from './purchaseAllowance';

/**
 * 여러 구매목표의 순차 배분 비교. 순수 계산이며 조회·저장을 하지 않는다.
 * 대안(지금 / 다음 급여 이후 / 모아서 구매)은 서로 독립이라 결과와 잔액을 합치지 않는다.
 * 현재 재원(basis)은 M6 현재 재원 검증이 이미 반영한 값이므로 확정 이월·거래를 다시 더하거나 빼지 않는다.
 */

export interface PlanGoal { id: number; name: string; price: number; targetDate: string | null }
export interface PlanHold { code: string; message: string }

export interface FutureInput {
  /** 다음 10일 입금 가정(입금 지연·변경 소식 없음)을 사용자가 확인했는지 */
  assumptionConfirmed: boolean;
  /** 예상 새 용돈 / 그 기간 일상 유보 / 구매에 보탤 금액. 미입력은 null, 명시한 0원은 0 */
  income: number | null;
  reserve: number | null;
  contribution: number | null;
  /** 사용자가 정한 마지막 가상 급여일(YYYY-MM-DD) */
  lastPayday: string | null;
}

export interface PlanInput {
  /** 사용자가 정한 비교 순서 */
  goals: PlanGoal[];
  /** M6 현재 기준액(예산 잔여와 실제 남은 용돈 중 작은 값) */
  basis: number;
  periodStart: string;
  periodEnd: string;
  /** 이번 기간 앞으로 일상 소비로 남길 추가 유보. 미입력은 null */
  currentReserve: number | null;
  future: FutureInput;
}

export type TargetJudgment = 'by_target' | 'after_target' | 'none' | 'unknown';
export interface SeqItem { goal: PlanGoal; status: 'funded' | 'short' | 'waiting'; shortfall: number }
export interface SeqResult { items: SeqItem[]; leftover: number }

export interface NextResult extends SeqResult {
  date: string;
  startBalance: number;
  contribution: number;
  available: number;
  judgments: Record<number, TargetJudgment>;
}
export interface CollectRow {
  date: string;
  startBalance: number;
  contribution: number;
  funded: { goal: PlanGoal; price: number }[];
  endBalance: number;
  /** 이 기간 뒤에도 기다리는 가장 앞 목표와 모자란 금액 */
  waitingFor: { goal: PlanGoal; shortfall: number } | null;
}
export interface CollectResult {
  rows: CollectRow[];
  items: { goal: PlanGoal; fundedOn: string | null; judgment: TargetJudgment }[];
  allFundedOn: string | null;
  finalBalance: number;
  lastPayday: string;
}

export type FuturePart =
  | { status: 'hold'; reasons: PlanHold[] }
  | { status: 'zero' }
  | { status: 'ok'; next: NextResult; collect: CollectResult };

export interface CurrentPart extends SeqResult {
  basis: number;
  reserve: number;
  /** 현재 기준액 − 추가 유보 (최저 0원) */
  share: number;
  /** 유보가 기준액보다 큰 만큼 */
  reserveShortfall: number;
}

export type PlanResult =
  | { status: 'hold'; reasons: PlanHold[] }
  | { status: 'ok'; current: CurrentPart; future: FuturePart };

const PAYDAY = 10;

const pad = (n: number) => String(n).padStart(2, '0');
const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;

/** start의 달 기준 k개월 뒤 같은 달 10일 */
function monthDay10(startYear: number, startMonth: number, k: number): string {
  const idx = startYear * 12 + (startMonth - 1) + k;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}-${pad(PAYDAY)}`;
}

function judge(date: string, target: string | null): TargetJudgment {
  if (target === null || target === '') return 'none';
  if (!validDate(target)) return 'unknown';
  return date <= target ? 'by_target' : 'after_target';
}

/** 한 시점에서 순서대로 한 번씩만 차감한다. 앞 목표가 모자라면 뒤 목표는 건너뛰지 않고 대기. */
function allocate(balance: number, goals: PlanGoal[]): SeqResult {
  let bal = balance;
  let blocked = false;
  const items: SeqItem[] = goals.map(goal => {
    if (blocked) return { goal, status: 'waiting' as const, shortfall: 0 };
    if (bal >= goal.price) { bal -= goal.price; return { goal, status: 'funded' as const, shortfall: 0 }; }
    blocked = true;
    return { goal, status: 'short' as const, shortfall: goal.price - bal };
  });
  return { items, leftover: bal };
}

function validateSelection(input: PlanInput): PlanHold[] {
  const reasons: PlanHold[] = [];
  const { goals, basis, periodStart, periodEnd, currentReserve } = input;
  if (goals.length < 2) reasons.push({ code: 'selection_small', message: '비교할 목표를 2개 이상 골라 주세요.' });
  const ids = new Set<number>();
  for (const g of goals) {
    if (ids.has(g.id)) reasons.push({ code: 'goal_duplicate', message: `목표 '${g.name}'이(가) 두 번 선택되었습니다.` });
    ids.add(g.id);
    if (!isMoney(g.price) || g.price <= 0) reasons.push({ code: 'price_invalid', message: `'${g.name}'의 가격이 올바르지 않아 비교할 수 없습니다.` });
  }
  if (!isMoney(basis) || basis < 0) reasons.push({ code: 'basis_invalid', message: '현재 재원이 올바르지 않아 비교할 수 없습니다.' });
  if (!validDate(periodStart) || !validDate(periodEnd) || periodStart > periodEnd) {
    reasons.push({ code: 'period_invalid', message: '현재 급여기간의 날짜가 올바르지 않아 비교할 수 없습니다.' });
  }
  if (currentReserve === null || currentReserve === undefined) {
    reasons.push({ code: 'reserve_missing', message: '이번 기간에 앞으로 일상 소비로 남길 금액을 입력해 주세요. 0원이면 0을 직접 입력합니다.' });
  } else if (!isMoney(currentReserve) || currentReserve < 0) {
    reasons.push({ code: 'reserve_invalid', message: '일상 소비로 남길 금액은 0원 이상의 정수여야 합니다.' });
  }
  return reasons;
}

function planFuture(input: PlanInput, share: number): FuturePart {
  const { goals, periodStart, periodEnd, future } = input;
  const reasons: PlanHold[] = [];
  const add = (code: string, message: string) => reasons.push({ code, message });

  // 날짜: 현재 기간이 매월 10일~다음 달 9일일 때만 10일 입금을 가정한다.
  const sy = Number(periodStart.slice(0, 4)); const sm = Number(periodStart.slice(5, 7)); const sd = Number(periodStart.slice(8, 10));
  const nextPayday = monthDay10(sy, sm, 1);
  const expectedEnd = `${nextPayday.slice(0, 8)}09`;
  const patternOk = sd === PAYDAY && periodEnd === expectedEnd;
  if (!patternOk) add('period_pattern', '현재 급여기간이 매월 10일~다음 달 9일이 아니어서 다음 입금일을 가정하지 않습니다.');
  if (!future.assumptionConfirmed) add('assumption_unconfirmed', '다음 10일 입금 가정(지연·변경 소식 없음)을 확인해 주세요.');

  const money = (v: number | null, code: string, label: string) => {
    if (v === null || v === undefined) { add(`${code}_missing`, `${label}을(를) 입력해 주세요. 0원이면 0을 직접 입력합니다.`); return false; }
    if (!isMoney(v) || v < 0) { add(`${code}_invalid`, `${label}은(는) 0원 이상의 정수여야 합니다.`); return false; }
    return true;
  };
  const incomeOk = money(future.income, 'income', '예상 새 용돈');
  const reserveOk = money(future.reserve, 'future_reserve', '그 기간 일상 소비 유보');
  const contribOk = money(future.contribution, 'contribution', '구매에 보탤 금액');
  if (incomeOk && reserveOk && (future.reserve as number) > (future.income as number)) {
    add('reserve_over_income', '일상 소비 유보가 예상 새 용돈보다 클 수 없습니다.');
  } else if (incomeOk && reserveOk && contribOk
      && (future.contribution as number) > (future.income as number) - (future.reserve as number)) {
    add('contribution_over', `구매에 보탤 금액은 예상 새 용돈 − 일상 유보(${won((future.income as number) - (future.reserve as number))}) 이하여야 합니다.`);
  }

  let count = 0;
  const last = future.lastPayday;
  if (last === null || last === undefined || last === '') {
    add('last_payday_missing', '계산할 마지막 가상 급여일을 입력해 주세요.');
  } else if (!validDate(last)) {
    add('last_payday_invalid', '마지막 급여일이 올바른 날짜가 아닙니다.');
  } else if (Number(last.slice(8, 10)) !== PAYDAY) {
    add('last_payday_not_10', '마지막 급여일은 매월 10일이어야 합니다.');
  } else if (patternOk) {
    count = (Number(last.slice(0, 4)) * 12 + Number(last.slice(5, 7))) - (sy * 12 + sm);
    if (count < 1) add('last_payday_early', `마지막 급여일은 다음 급여일(${nextPayday}) 이후여야 합니다.`);
  }
  if (reasons.length > 0) return { status: 'hold', reasons };

  const contribution = future.contribution as number;
  if (share === 0 && contribution === 0) return { status: 'zero' };

  // 다음 급여 이후: 지금 사지 않고 기다린 가정. 미사용 현재 구매 몫 + 기여액 한 번.
  const available = share + contribution;
  const nextSeq = allocate(available, goals);
  const judgments: Record<number, TargetJudgment> = {};
  for (const g of goals) judgments[g.id] = judge(nextPayday, g.targetDate);
  const next: NextResult = { ...nextSeq, date: nextPayday, startBalance: share, contribution, available, judgments };

  // 모아서 구매: 같은 가정을 마지막 급여까지 반복. 잔액은 하나만 이어간다.
  let bal = share;
  let idx = 0; // 다음에 충당할 목표
  const fundedOn: (string | null)[] = goals.map(() => null);
  const rows: CollectRow[] = [];
  for (let k = 1; k <= count && idx < goals.length; k++) {
    const date = monthDay10(sy, sm, k);
    const start = bal;
    bal += contribution;
    const funded: CollectRow['funded'] = [];
    while (idx < goals.length && bal >= goals[idx].price) {
      bal -= goals[idx].price;
      funded.push({ goal: goals[idx], price: goals[idx].price });
      fundedOn[idx] = date;
      idx++;
    }
    const waitingFor = idx < goals.length ? { goal: goals[idx], shortfall: goals[idx].price - bal } : null;
    rows.push({ date, startBalance: start, contribution, funded, endBalance: bal, waitingFor });
  }
  const collect: CollectResult = {
    rows,
    items: goals.map((goal, i) => ({ goal, fundedOn: fundedOn[i], judgment: fundedOn[i] ? judge(fundedOn[i] as string, goal.targetDate) : 'none' })),
    allFundedOn: idx >= goals.length ? fundedOn[goals.length - 1] : null,
    finalBalance: bal,
    lastPayday: last as string,
  };
  return { status: 'ok', next, collect };
}

export function computePurchasePlan(input: PlanInput): PlanResult {
  const reasons = validateSelection(input);
  if (reasons.length > 0) return { status: 'hold', reasons };

  const { basis, goals } = input;
  const reserve = input.currentReserve as number;
  const share = Math.max(basis - reserve, 0);
  const reserveShortfall = Math.max(reserve - basis, 0);
  const now = allocate(share, goals);
  const current: CurrentPart = { ...now, basis, reserve, share, reserveShortfall };

  const future: FuturePart = reserveShortfall > 0
    ? { status: 'hold', reasons: [{ code: 'reserve_shortfall', message: `일상 소비 유보가 현재 기준액보다 ${won(reserveShortfall)} 큽니다. 부족분을 미래 돈으로 메우지 않으므로 전망을 보류합니다.` }] }
    : planFuture(input, share);
  return { status: 'ok', current, future };
}
