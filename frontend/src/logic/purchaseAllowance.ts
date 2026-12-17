import type { ApiBudgetAllocation, ApiBudgetPeriod, ApiCategory, ApiTransaction } from '../api/types';

/** 용돈으로 구매목표 한 건 비교. 읽기 전용 계산이며 아무것도 저장하지 않는다. */

export interface HoldReason { code: string; message: string }

export interface AllowanceInput {
  /** 기준일 YYYY-MM-DD (화면에서는 오늘) */
  today: string;
  periods: ApiBudgetPeriod[];
  categories: ApiCategory[];
  transactions: ApiTransaction[];
  /** 사용자가 직접 고른 용돈 지출 분류 */
  categoryId: number | null;
  /** 이 분류가 용돈 전용이고 저축·생활비·보호자금이 섞이지 않았다고 사용자가 확인했는지 */
  usageOnlyConfirmed: boolean;
  /** 사용자가 확인한 실제 남은 용돈. 미입력은 null, 확인한 0원은 0 */
  actualRemaining: number | null;
  price: number;
}

/** 가격과 무관한 현재 재원 검증 입력(단일·복수 비교가 공유) */
export type CurrentBasisInput = Omit<AllowanceInput, 'price'>;

export type BasisResult =
  | { status: 'hold'; reasons: HoldReason[] }
  | {
      status: 'ok';
      periodStart: string;
      periodEnd: string;
      allocated: number;
      carryIn: number;
      netUsed: number;
      budgetRemaining: number;
      overrun: number;
      actualRemaining: number;
      /** 예산 잔여와 실제 남은 용돈 중 작은 값 */
      basis: number;
    };

export type AllowanceResult =
  | { status: 'hold'; reasons: HoldReason[] }
  | {
      status: 'ok';
      periodStart: string;
      periodEnd: string;
      allocated: number;
      carryIn: number;
      netUsed: number;
      budgetRemaining: number;
      overrun: number;
      actualRemaining: number;
      /** 예산 잔여와 실제 남은 용돈 중 작은 값 */
      basis: number;
      price: number;
      shortfall: number;
      leftover: number;
    };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function validDate(s: string | null | undefined): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function isMoney(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n);
}
const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;

function hold(code: string, message: string): { status: 'hold'; reasons: HoldReason[] } {
  return { status: 'hold', reasons: [{ code, message }] };
}

/** 단일 목표 비교: 가격을 먼저 확인한 뒤 공유 현재 재원 검증에 맡기고 가격 비교만 덧붙인다. */
export function computePurchaseAllowance(input: AllowanceInput): AllowanceResult {
  const { price, ...rest } = input;
  if (!isMoney(price) || price <= 0) return hold('price_invalid', '목표 가격이 올바르지 않아 계산할 수 없습니다.');
  const b = computeCurrentBasis(rest);
  if (b.status === 'hold') return b;
  return { ...b, price, shortfall: Math.max(price - b.basis, 0), leftover: Math.max(b.basis - price, 0) };
}

/** 현재 재원(M6 기준액) 검증. 가격은 보지 않는다. 읽기 전용이며 아무것도 저장하지 않는다. */
export function computeCurrentBasis(input: CurrentBasisInput): BasisResult {
  const { today, periods, categories, transactions, categoryId, usageOnlyConfirmed, actualRemaining } = input;

  if (!validDate(today)) return hold('today_invalid', '기준일을 알 수 없어 계산할 수 없습니다.');

  // 1. 기준일이 속한 급여기간: 정확히 하나, 진행 중
  for (const p of periods) {
    if (!validDate(p.start_date) || !validDate(p.end_date) || p.start_date > p.end_date) {
      return hold('period_invalid', '예산 기간의 날짜가 올바르지 않아 계산할 수 없습니다.');
    }
  }
  const containing = periods.filter(p => p.start_date <= today && today <= p.end_date);
  if (containing.length === 0) {
    return hold('period_none', `${today}에 해당하는 예산 기간이 없습니다. 지난 기간의 잔액을 대신 쓰지 않습니다.`);
  }
  if (containing.length > 1) {
    return hold('period_overlap', '예산 기간이 겹쳐 현재 기간을 하나로 정할 수 없습니다.');
  }
  const period = containing[0];
  if (period.status !== 'open' || period.stored_status === 'closed') {
    return hold('period_not_open', '현재 기간이 진행 중이 아니거나 이미 마감되어 계산할 수 없습니다.');
  }

  // 2. 분류와 배정
  const cat = categories.find(c => c.id === categoryId);
  if (categoryId === null || !cat || cat.kind !== 'expense' || !cat.active) {
    return hold('category_invalid', '활성 지출 분류를 직접 골라야 합니다.');
  }
  const allocs = period.allocations.filter(a => a.category_id === cat.id);
  if (allocs.length === 0) return hold('allocation_missing', `이번 기간에 '${cat.name}' 예산 배정이 없습니다.`);
  if (allocs.length > 1) return hold('allocation_duplicate', `이번 기간에 '${cat.name}' 배정이 중복되어 하나로 정할 수 없습니다.`);
  const alloc = allocs[0];
  if (alloc.protection_policy === 'protected') {
    return hold('protected', `'${cat.name}'은(는) 보호 배정이라 구매 재원으로 쓰지 않습니다.`);
  }
  if (!usageOnlyConfirmed) {
    return hold('not_confirmed_usage_only', `'${cat.name}'이(가) 용돈 전용이며 저축·생활비·보호자금이 섞이지 않았는지 확인해 주세요.`);
  }

  const reasons: HoldReason[] = [];
  const add = (code: string, message: string) => reasons.push({ code, message });

  // 3. 양수 이월은 확정 연결된 원기간 기록이 있어야 한다. 현재 배정의 carry_in만 쓴다.
  if (!isMoney(alloc.allocated) || !isMoney(alloc.carry_in) || alloc.carry_in < 0 || alloc.allocated < 0) {
    add('amount_invalid', '예산 배정 금액이 올바르지 않습니다.');
  } else if (alloc.carry_in > 0 && !carryVerified(period, alloc, periods)) {
    add('carry_unverified', `받은 이월 ${won(alloc.carry_in)}의 확정 근거(이전 기간 연결·이월 기록)를 확인할 수 없습니다.`);
  }

  // 4. 사용 근거: 사용 기록의 거래 연결·중복·금액 일치
  const usage = (alloc.movements ?? []).filter(mv => mv.kind === 'usage');
  if (alloc.movements === undefined) add('usage_unavailable', '예산 사용 기록을 받지 못했습니다.');
  const seen = new Set<number>();
  const txById = new Map<number, ApiTransaction>();
  const txDup = new Set<number>();
  for (const t of transactions) { if (txById.has(t.id)) txDup.add(t.id); txById.set(t.id, t); }
  let usageSum = 0;
  for (const mvm of usage) {
    if (!isMoney(mvm.amount)) { add('usage_mismatch', '사용 기록의 금액이 올바르지 않습니다.'); continue; }
    usageSum += mvm.amount;
    if (mvm.transaction_id === null) { add('usage_unlinked', '거래가 연결되지 않은 사용 기록이 있습니다.'); continue; }
    if (seen.has(mvm.transaction_id)) { add('usage_duplicate', `거래 #${mvm.transaction_id}이(가) 사용액에 두 번 연결되어 있습니다.`); continue; }
    seen.add(mvm.transaction_id);
    const t = txById.get(mvm.transaction_id);
    if (!t || txDup.has(t.id)) { add('usage_missing_tx', `사용 기록의 거래 #${mvm.transaction_id}을(를) 거래 목록에서 하나로 찾을 수 없습니다.`); continue; }
    const expected = t.original_id !== null ? -t.amount : t.amount;
    if (t.kind !== 'expense' || t.category_id !== cat.id || mvm.amount !== expected
        || t.occurred_on < period.start_date || t.occurred_on > period.end_date) {
      add('usage_mismatch', `거래 #${t.id}의 분류·날짜·금액이 예산 사용 기록과 맞지 않습니다.`);
    }
    if (t.unconfirmed_cancel) add('cancel_unconfirmed', `거래 #${t.id}은(는) 취소 연결이 확인되지 않았습니다.`);
  }
  if (isMoney(alloc.recognized_expense) && alloc.recognized_expense !== usageSum) {
    add('usage_total_mismatch', '예산 순사용액과 사용 기록 합계가 달라 계산할 수 없습니다.');
  }
  // 사용 기록 없는 같은 분류·같은 기간 지출/환불은 임의로 더하거나 빼지 않고 보류
  const catOf = (t: ApiTransaction): number | null =>
    t.category_id ?? (t.original_id !== null ? txById.get(t.original_id)?.category_id ?? null : null);
  for (const t of transactions) {
    if (t.kind !== 'expense' || seen.has(t.id)) continue;
    if (t.occurred_on < period.start_date || t.occurred_on > period.end_date) continue;
    if (catOf(t) !== cat.id) continue;
    if (t.original_id !== null) add('unlinked_refund', `환불 #${t.id}이(가) 예산에 연결되지 않아 반영 여부를 알 수 없습니다.`);
    else add('unlinked_expense', `예산 사용에 연결되지 않은 지출 #${t.id}이(가) 있어 누락 여부를 알 수 없습니다.`);
  }
  for (const t of transactions) if (t.unconfirmed_cancel && !seen.has(t.id) && catOf(t) === cat.id
      && t.occurred_on >= period.start_date && t.occurred_on <= period.end_date) {
    add('cancel_unconfirmed', `거래 #${t.id}은(는) 취소 연결이 확인되지 않았습니다.`);
  }

  // 5. 실제 남은 용돈 (확인한 0원과 미입력은 다르다)
  if (actualRemaining === null || actualRemaining === undefined) {
    add('actual_missing', '지금 실제로 남은 용돈을 입력해 주세요.');
  } else if (!isMoney(actualRemaining) || actualRemaining < 0) {
    add('actual_invalid', '실제 남은 용돈은 0원 이상의 정수여야 합니다.');
  }

  if (reasons.length > 0) return { status: 'hold', reasons: dedupe(reasons) };

  // 6. 계산: 예산 잔여와 실제 확인액 중 작은 값. 더하지 않고 이미 반영된 소비를 다시 빼지 않는다.
  const netUsed = usageSum;
  const total = alloc.allocated + alloc.carry_in;
  const budgetRemaining = Math.max(total - netUsed, 0);
  const overrun = Math.max(netUsed - total, 0);
  const actual = actualRemaining as number;
  const basis = Math.min(budgetRemaining, actual);
  return {
    status: 'ok',
    periodStart: period.start_date,
    periodEnd: period.end_date,
    allocated: alloc.allocated,
    carryIn: alloc.carry_in,
    netUsed,
    budgetRemaining,
    overrun,
    actualRemaining: actual,
    basis,
  };
}

function carryVerified(period: ApiBudgetPeriod, alloc: ApiBudgetAllocation, periods: ApiBudgetPeriod[]): boolean {
  if (alloc.protection_policy !== 'carryover') return false;
  if (period.rollover_source_id === null || period.rollover_source_id === undefined) return false;
  const src = periods.find(p => p.id === period.rollover_source_id);
  if (!src || src.rollover_next_period_id !== period.id) return false;
  const srcAllocs = src.allocations.filter(a => a.category_id === alloc.category_id);
  if (srcAllocs.length !== 1 || srcAllocs[0].protection_policy !== 'carryover') return false;
  const out = (srcAllocs[0].movements ?? []).filter(mv => mv.kind === 'carry_out');
  return out.length === 1 && out[0].amount === alloc.carry_in;
}

function dedupe(rs: HoldReason[]): HoldReason[] {
  const seen = new Set<string>();
  return rs.filter(r => { const k = `${r.code}|${r.message}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
