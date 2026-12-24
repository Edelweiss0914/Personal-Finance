import type { ApiBudgetAllocation, ApiBudgetPeriod, ApiCategory, ApiCorrectionEvent, ApiTransaction } from '../api/types';

/** 용돈으로 구매목표 한 건 비교. 읽기 전용 계산이며 아무것도 저장하지 않는다. */

export interface HoldReason { code: string; message: string }

/**
 * 정정 반영액(correction_total)을 설명하는 이력 근거. complete=false(일부만 받음)이면 전체 합으로 쓰지 않는다.
 * 이력 목록은 표시용 조회의 한도까지만 담기므로, 한도에 닿지 않은 응답만 complete=true로 만든다.
 */
export interface CorrectionEvidence { events: ApiCorrectionEvent[]; complete: boolean }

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
  /** 마감 뒤 정정 이력 근거. 정정 반영액이 0이면 쓰지 않는다. null/미지정 = 읽지 못함(0건이 아님). */
  corrections?: CorrectionEvidence | null;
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
      /** 받은 확정 이월(원본) */
      carryIn: number;
      /** 이 배정에 실제 반영된 과거 정정의 부호 있는 합 */
      correctionTotal: number;
      /** 이월에서 남은 유효 재원 = 원본 이월 + 정정 */
      effectiveCarryIn: number;
      /** 유효 예산 = 새 배정 + 원본 이월 + 정정 */
      effectiveBudget: number;
      netUsed: number;
      /** 유효 예산 잔여 = max(유효 예산 − 순사용, 0) */
      budgetRemaining: number;
      /** 부족액 = max(순사용 − 유효 예산, 0) */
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
      correctionTotal: number;
      effectiveCarryIn: number;
      effectiveBudget: number;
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
/** 부호를 지킨 금액: -20,000원 / +5,000원 / 0원 */
export const signedWon = (n: number) => (n < 0 ? `-${won(-n)}` : n > 0 ? `+${won(n)}` : won(0));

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
  const { today, periods, categories, transactions, categoryId, usageOnlyConfirmed, actualRemaining, corrections } = input;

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
  } else if (alloc.carry_in > 0) {
    // 직전 기간 근거가 맞아도, 그 기간의 이월이 다시 앞선 기간에서 왔다면 같은 방식으로 끝까지 확인한다(끊김·순환·중복 ID).
    for (const r of carryPathProblems(period, alloc, periods)) add(r.code, r.message);
  }

  // 3b. D028 마감 뒤 정정: 유효 예산 = 새 배정 + 원본 이월 + 반영된 정정(부호 유지). 원본 이월 검증은 위에서 그대로 한다.
  //     정정 반영액은 이력으로 설명될 때만 쓰고, 이월 경로에 미반영(보류) 정정이 있으면 재원으로 확정하지 않는다.
  let correction = 0;
  const J = alloc.correction_total;
  if (J === undefined) {
    add('correction_unavailable', '마감 뒤 정정 반영액을 받지 못해 0원으로 보지 않고 계산을 보류합니다.');
  } else if (!isMoney(J)) {
    add('correction_invalid', '마감 뒤 정정 반영액이 올바르지 않습니다.');
  } else {
    correction = J;
    // 원본 이월이 0원인데 양수 정정으로 재원이 생겼다면, 그 정정이 나온 이월 경로도 이월과 똑같이 끝까지 확인한다
    // (출처 불명 수동 이월·끊김·순환은 재원으로 확정하지 않는다). 정상 0원 이월·음수 정정은 막지 않는다.
    if (J > 0 && isMoney(alloc.carry_in) && alloc.carry_in === 0) {
      const srcId = period.rollover_source_id;
      const src = srcId === null || srcId === undefined ? undefined : periods.find(p => p.id === srcId);
      const srcAllocs = src ? src.allocations.filter(a => a.category_id === alloc.category_id) : [];
      if (!src || src.rollover_next_period_id !== period.id || srcAllocs.length !== 1
          || periods.filter(p => p.id === src.id).length > 1) {
        add('correction_path_unverified', `정정으로 생긴 재원 ${signedWon(J)}의 근거(이전 기간 연결·이월 경로)를 확인할 수 없습니다.`);
      } else {
        for (const r of carryPathProblems(src, srcAllocs[0], periods)) add(r.code, r.message);
      }
    }
    if (isMoney(alloc.allocated) && isMoney(alloc.carry_in)) {
      const effective = alloc.allocated + alloc.carry_in + J;
      if (alloc.total_budget !== effective
          || (alloc.effective_carry_in !== undefined && alloc.effective_carry_in !== alloc.carry_in + J)
          || (alloc.balance !== undefined && isMoney(alloc.recognized_expense) && alloc.balance !== effective - alloc.recognized_expense)) {
        add('effective_mismatch', '유효 예산·유효 이월·잔액이 새 배정 + 원본 이월 + 정정 반영액과 맞지 않아 계산할 수 없습니다.');
      }
    }
    if (J !== 0) {
      if (!corrections || !corrections.complete) {
        add('correction_unverified', `정정 반영액 ${signedWon(J)}을 설명하는 정정 이력을 전부 확인하지 못했습니다(조회 실패 또는 일부만 받음).`);
      } else {
        const explained = corrections.events
          .filter(e => e.status === 'applied' && e.target_allocation_id === alloc.id)
          .reduce((s, e) => s + e.applied_amount, 0);
        if (explained !== J) {
          add('correction_unexplained', `정정 반영액 ${signedWon(J)}이 정정 이력의 반영 합계 ${signedWon(explained)}와 달라 설명할 수 없습니다.`);
        }
      }
    }
  }
  // 이 배정으로 이어지는 확정 이월 경로(같은 분류)의 마감 배정에 미해결 보류 정정이 있으면 재원 확정 불가.
  // 다른 분류·이어지지 않은 옛 기간의 보류는 보지 않는다(전역 차단 아님).
  {
    const seenP = new Set<number>([period.id]);
    let cur: ApiBudgetPeriod = period;
    let held = 0; let heldUnknown = false;
    while (cur.rollover_source_id !== null && cur.rollover_source_id !== undefined) {
      const src = periods.find(p => p.id === cur.rollover_source_id);
      if (src && seenP.has(src.id)) {
        add('carry_path_cycle', '이월 경로가 순환해 현재 재원의 근거를 확정할 수 없습니다.');
        break;
      }
      if (!src) break;       // 끊긴 경로는 아래 이월 경로 검증이 (관련 있을 때만) 보류한다
      seenP.add(src.id);
      const sa = src.allocations.filter(a => a.category_id === alloc.category_id);
      if (sa.length === 1) {
        const h = sa[0].held_correction_count;
        if (h === undefined || !isMoney(h) || h < 0) heldUnknown = true; else held += h;
      }
      cur = src;
    }
    if (held > 0) add('correction_held', `이월 경로의 마감 기간 거래 정정 ${held}건이 아직 예산에 반영되지 않아(보류) 현재 재원을 확정할 수 없습니다. 예산 관리에서 '미반영 차액 다시 확인'을 하세요.`);
    if (heldUnknown) add('correction_held_unknown', '이월 경로의 마감 배정에서 미반영 정정 건수를 받지 못해 현재 재원을 확정할 수 없습니다.');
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
  const total = alloc.allocated + alloc.carry_in + correction;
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
    correctionTotal: correction,
    effectiveCarryIn: alloc.carry_in + correction,
    effectiveBudget: total,
    netUsed,
    budgetRemaining,
    overrun,
    actualRemaining: actual,
    basis,
  };
}

/** 현재 배정의 양수 이월을 따라 원기간까지: 각 단계가 확정 연결·같은 금액의 carry_out 이고 끊김·순환·중복 ID가 없는지.
 *  양수 이월이 이어지는 경로만 본다(이월 0인 단계 이후·다른 분류·무관한 옛 기간은 현재 재원을 막지 않는다, D029). */
function carryPathProblems(period: ApiBudgetPeriod, alloc: ApiBudgetAllocation, periods: ApiBudgetPeriod[]): HoldReason[] {
  const out: HoldReason[] = [];
  const count = (id: number) => periods.filter(p => p.id === id).length;
  const seen = new Set<number>([period.id]);
  let cur = period;
  let curAlloc = alloc;
  if (count(period.id) > 1) out.push({ code: 'carry_path_duplicate', message: `예산 기간 #${period.id}이(가) 중복되어 이월 경로를 확정할 수 없습니다.` });
  while (curAlloc.carry_in > 0) {
    const srcId = cur.rollover_source_id;
    if (srcId === null || srcId === undefined) {
      out.push({ code: 'carry_path_broken', message: `기간 #${cur.id}의 이월 ${won(curAlloc.carry_in)}이(가) 어느 이전 기간에서 왔는지 연결이 끊겨 확인할 수 없습니다.` });
      break;
    }
    if (seen.has(srcId)) {
      out.push({ code: 'carry_path_cycle', message: '이월 경로가 순환해 현재 재원의 근거를 확정할 수 없습니다.' });
      break;
    }
    if (count(srcId) > 1) {
      out.push({ code: 'carry_path_duplicate', message: `예산 기간 #${srcId}이(가) 중복되어 이월 경로를 확정할 수 없습니다.` });
      break;
    }
    const src = periods.find(p => p.id === srcId);
    if (!src) {
      out.push({ code: 'carry_path_broken', message: `이월 경로의 이전 기간 #${srcId}을(를) 찾을 수 없어 근거를 확인할 수 없습니다.` });
      break;
    }
    seen.add(srcId);
    if (!carryVerified(cur, curAlloc, periods)) {
      out.push({ code: 'carry_path_unverified', message: `이월 경로의 기간 #${cur.id} 이월 ${won(curAlloc.carry_in)}의 확정 근거를 확인할 수 없습니다.` });
      break;
    }
    const next = src.allocations.filter(a => a.category_id === alloc.category_id);
    if (next.length !== 1) break;
    cur = src;
    curAlloc = next[0];
  }
  return out;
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
