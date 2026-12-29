import type { Account, PurposeFund, Obligation, Budget, FinancialState, Transaction } from '../types/finance';
import { koreaDateKey } from './businessDate';

/**
 * Sum of all account balances.
 * Returns null if any account has unknown balance (null !== 0).
 */
export function totalBalance(accounts: Account[]): number | null {
  for (const a of accounts) {
    if (a.balance === null) return null;
  }
  return accounts.reduce((sum, a) => sum + (a.balance as number), 0);
}

/**
 * Sum of all protected purpose fund amounts.
 * Returns null if any protected fund has unknown amount.
 */
export function protectedAmount(purposeFunds: PurposeFund[]): number | null {
  const protected_ = purposeFunds.filter(f => f.isProtected);
  for (const f of protected_) {
    if (f.amount === null) return null;
  }
  return protected_.reduce((sum, f) => sum + (f.amount as number), 0);
}

/**
 * Sum of all outstanding obligations.
 * Returns null if calculation cannot proceed (empty is 0).
 */
export function totalObligations(obligations: Obligation[]): number | null {
  return obligations.reduce((sum, o) => sum + o.remainingAmount, 0);
}

/**
 * Remaining budget coverage needed: E
 *
 * For each budget:
 *   remaining = max(targetAmount - recognizedExpense, 0)
 *   subtract any obligation linked to this budget (not yet recognized as expense)
 *   to avoid double-deducting obligations already in U
 *
 * Rule: if an obligation has a budgetId, it represents future spending not yet
 * recognized in recognizedExpense. We subtract it from remaining to avoid
 * counting both E and U for the same future spending.
 *
 * If an obligation is already reflected in recognizedExpense (card expense recognized),
 * do NOT subtract it again here — the recognizedExpense already reduced E.
 *
 * Returns null if any linked obligation creates unresolvable ambiguity.
 */
export function remainingBudgetCoverage(
  budgets: Budget[],
  obligations: Obligation[]
): number | null {
  let total = 0;

  for (const budget of budgets) {
    const remaining = Math.max(budget.targetAmount - budget.recognizedExpense, 0);

    // Obligations linked to this budget that are NOT yet recognized as expense
    // (i.e., they are in U and represent future/pending spending for this budget)
    const linkedObligations = obligations.filter(o => o.budgetId === budget.id);

    // Subtract linked obligations from remaining budget coverage needed
    // These are already counted in U, so we don't want to double-count in E
    const linkedSum = linkedObligations.reduce((sum, o) => sum + o.remainingAmount, 0);

    const budgetContribution = Math.max(remaining - linkedSum, 0);
    total += budgetContribution;
  }

  return total;
}

export interface FreeAmountResult {
  amount: number | null;
  isPending: boolean;
  reasons: string[];
}

/**
 * Free unallocated amount: B - P - U - E
 *
 * isPending = true if any input is null/unknown.
 */
export function freeAmount(state: FinancialState): FreeAmountResult {
  const reasons: string[] = [];

  const B = totalBalance(state.accounts);
  const P = protectedAmount(state.purposeFunds);
  const U = totalObligations(state.obligations);
  const E = remainingBudgetCoverage(state.budgets, state.obligations);

  if (B === null) reasons.push('계좌 잔액 미확인');
  if (P === null) reasons.push('보호 자금 미확인');
  if (U === null) reasons.push('미결제 의무 미확인');
  if (E === null) reasons.push('남은 예산 미확인');

  const isPending = reasons.length > 0;

  if (isPending) {
    return { amount: null, isPending, reasons };
  }

  const amount = (B as number) - (P as number) - (U as number) - (E as number);
  return { amount, isPending: false, reasons: [] };
}

// ── M5 / D018 / D031: 자유 사용 가능액 ─────────────────────────────────────────
// 자유 사용 가능액 = 포함 지정 계좌(급여계좌+용돈계좌 등) 잔액 합계 − 보호자금(포함 계좌 안의 보호 금액) − 미결제 카드 채무
//                  − 수동 의무 − 이번 급여기간 납부 예정 − 필수예산(is_essential 카테고리)의 남은 몫
// 용돈계좌 잔액은 따로 공제하지 않는다. 포함 계좌는 계좌 설정(include_in_spendable), 필수 여부는 카테고리 설정(is_essential)에
// 저장된 값이며(spendableScopeFromFlags), 화면에서 매번 고르지 않는다. 항목별 결정(중복 여부·날짜 미정 예정 등)만 화면 안 임시값이다.
//
// 결과는 세 가지다.
//  - blocked(기반 부재): 계산의 바탕이 없다 → 숫자를 내지 않고 이유와 해야 할 일(blockers)만 낸다.
//  - provisional(잠정): 바탕은 있으나 확인되지 않은 값이 있다 → 가능한 값으로 계산한 숫자 + 미확인 사유(provisional) 목록.
//    미확인 값을 0으로 확정하지 않는다. 금액이 확인됐지만 사용자 결정이 아직 없는 항목은 안전한 쪽(공제)으로 계산한다.
//  - ok: 모든 사유가 해소됨.

export interface SpendableScope {
  /** 현금으로 합산할 계좌 ID (카드 채무계좌 제외). 저장된 '자유 사용 가능액에 포함' 설정에서 만든다. */
  cashAccountIds: string[];
  /** 필수로 지정된 예산 ID. 저장된 카테고리 '필수예산' 설정에서 만든다. */
  essentialBudgetIds: string[];
  /** 포함 계좌에 확인된 보호자금이 없음을 사용자가 확인함 (미입력과 구분) */
  confirmNoProtected: boolean;
  /** 필수예산이 없음을 사용자가 확인함 */
  confirmNoEssential: boolean;
  /** 미연결 납부 예정별 선택: 이번에 확보 / 범위 밖 */
  planDecisions: Record<string, 'include' | 'out'>;
  /** 중복 의심 수동 의무별 선택: 별개로 공제 / 중복이라 제외 */
  obligationDecisions: Record<string, 'separate' | 'duplicate'>;
  /** 'obl:<id>' | 'plan:<id>' → 그 항목이 들어 있는 필수 예산 ID */
  itemBudgets: Record<string, string>;
  /** 납부 예정 ID → 같은 건인 수동 의무 ID (한 번만 공제) */
  planSameAs: Record<string, string>;
}

/** 범위(계좌·필수예산)를 뺀, 항목별 사용자 결정. 화면 안에서만 쓰며 저장하지 않는다. */
export type SpendableDecisions = Omit<SpendableScope, 'cashAccountIds' | 'essentialBudgetIds'>;

export const EMPTY_DECISIONS: SpendableDecisions = {
  confirmNoProtected: false,
  confirmNoEssential: false,
  planDecisions: {},
  obligationDecisions: {},
  itemBudgets: {},
  planSameAs: {},
};

/** 저장된 계좌·카테고리 설정(includeInSpendable / isEssential)과 항목별 결정으로 계산 입력(scope)을 만든다. */
export function spendableScopeFromFlags(state: FinancialState, decisions: SpendableDecisions = EMPTY_DECISIONS): SpendableScope {
  return {
    ...decisions,
    cashAccountIds: state.accounts.filter(a => a.includeInSpendable === true).map(a => a.id),
    essentialBudgetIds: state.budgets.filter(b => b.isEssential === true).map(b => b.id),
  };
}

export interface SpendableLine {
  key: string;
  label: string;
  kind: 'deduct' | 'excluded' | 'next' | 'evidence';
  /** 실제로 공제한 금액 (제외·참고는 0) */
  amount: number;
  /** 원래 금액 (표시용) */
  listed?: number;
  reason?: string;
}

export interface SpendableParts {
  cash: number;
  protectedTotal: number;
  cardDebt: number;
  obligations: number;
  plans: number;
  /** 남은 필수예산 중 별도 공제분을 뺀 추가 확보액 */
  budgetReserve: number;
}

export interface SpendableResult {
  status: 'ok' | 'provisional' | 'blocked';
  /** blocked면 null. provisional이면 가능한 값으로 계산한 잠정값. 음수는 부호를 유지한다. */
  amount: number | null;
  /** 결과가 음수일 때의 부족액(양수). blocked면 null. */
  shortfall: number | null;
  /** 기반 부재 사유와 해야 할 일 (비어 있지 않으면 blocked) */
  blockers: string[];
  /** 잠정 사유 = 미확인 항목 목록 (비어 있지 않으면 provisional 이하) */
  provisional: string[];
  /** blockers + provisional (모든 미해소 사유) */
  reasons: string[];
  /** 결과를 바꾸지 않는 참고·확인 항목 */
  notes: string[];
  lines: SpendableLine[];
  /** blocked면 null */
  parts: SpendableParts | null;
  /** 화면에서 사용자가 직접 확인해야 하는 항목: 중복 의심 의무(ID → 의심 이유), 이번 기간 미연결 예정 ID */
  review: { obligations: Record<string, string[]>; plans: string[] };
  /** M6/M7이 재사용할 기준일·기간·범위·출처 ID */
  basis: {
    referenceDate: string;
    periodStart: string | null;
    periodEnd: string | null;
    accountIds: string[];
    budgetIds: string[];
    obligationIds: string[];
    planIds: string[];
  };
}

function numberLabel(n: number): string {
  return n.toLocaleString('ko-KR') + '원';
}

function localDateKey(d: Date): string {
  return koreaDateKey(d);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function spendableAmount(
  state: FinancialState,
  period: { start: Date; end: Date } | null,
  scope: SpendableScope
): SpendableResult {
  const blockers: string[] = [];
  const provisional: string[] = [];
  const notes: string[] = [];
  const lines: SpendableLine[] = [];
  const review: SpendableResult['review'] = { obligations: {}, plans: [] };
  const addBlocker = (r: string) => { if (!blockers.includes(r)) blockers.push(r); };
  const addReason = (r: string) => { if (!provisional.includes(r)) provisional.push(r); };

  // 1. 조회 상태와 기간 (기반 부재)
  if (state.coreLoad !== 'ok') {
    addBlocker(state.coreLoad === 'failed'
      ? '조회 실패: 계좌·거래·예산 자료를 새로 읽지 못해 이전 자료일 수 있습니다 — 새로고침 후에도 같으면 서버 상태를 확인하세요'
      : '조회 상태 미확인: 자료를 아직 확인하지 못했습니다 — 새로고침하세요');
  }
  const periodOk = period !== null && isValidRange(period.start, period.end);
  if (!periodOk) addBlocker('유효한 급여 예산 기간이 없거나 하나로 정할 수 없습니다 (기간 없음·겹침) — 예산 관리에서 진행 중인 급여 예산 기간을 하나만 두세요');

  // 2. 포함 계좌: 설정에서 포함으로 저장된 계좌의 잔액을 계좌별로 더한다 (용돈계좌도 따로 공제하지 않는다)
  const accountById = new Map(state.accounts.map(a => [a.id, a]));
  const cashIds = Array.from(new Set(scope.cashAccountIds));
  let cash = 0;
  let usableCash = 0;
  if (cashIds.length === 0) addBlocker('자유 사용 가능액에 포함할 계좌가 없습니다 — 계좌 관리에서 급여계좌·용돈계좌에 "자유 사용 가능액에 포함"을 체크하세요');
  const cashSet = new Set<string>();
  for (const id of cashIds) {
    const a = accountById.get(id);
    if (!a) { addBlocker(`포함 계좌를 찾을 수 없습니다 (${id}) — 계좌 관리에서 설정을 확인하세요`); continue; }
    if (a.kind === 'card') { addReason(`카드 계좌는 현금으로 포함할 수 없습니다: ${a.name} — 계좌 관리에서 포함을 해제하세요 (카드 채무는 별도로 공제됩니다)`); continue; }
    usableCash += 1;
    cashSet.add(id);
    if (a.balance === null || !Number.isFinite(a.balance)) { addBlocker(`계좌 잔액 미확인: ${a.name} — 잔액을 확인할 수 없어 합계를 낼 수 없습니다`); continue; }
    cash += a.balance;
  }
  if (cashIds.length > 0 && usableCash === 0) addBlocker('현금으로 합산할 계좌가 없습니다 — 카드가 아닌 계좌(급여계좌 등)에 "자유 사용 가능액에 포함"을 체크하세요');

  // 3. 보호자금: 포함한 계좌 안의 확인된 금액만 한 번 차감
  let protectedTotal = 0;
  let protectedCount = 0;
  let outsideProtected = 0;
  for (const f of state.purposeFunds) {
    if (!f.isProtected) continue;
    if (!cashSet.has(f.accountId)) {
      if (f.amount !== null && Number.isFinite(f.amount)) outsideProtected += f.amount;
      continue;
    }
    protectedCount += 1;
    if (f.amount === null || !Number.isFinite(f.amount)) { addReason(`보호 자금 미확인: ${f.purpose} — 목적자금에서 금액을 확인하세요 (잠정 계산에서는 공제하지 못했습니다)`); continue; }
    protectedTotal += f.amount;
  }
  if (usableCash > 0 && protectedCount === 0 && !scope.confirmNoProtected) {
    addReason('보호자금 미등록: 포함 계좌에 보호자금이 있는지 확인하세요 — 있다면 목적자금에 등록, 없다면 아래에서 "보호자금 없음"을 확인');
  }
  if (outsideProtected > 0) notes.push(`포함하지 않은 계좌의 보호자금 ${numberLabel(outsideProtected)}은 다시 빼지 않았습니다`);

  // 4. 전체 카드 채무: 카드 계좌의 음수 장부 잔액을 계좌당 한 번 (카드 자료가 없어도 계좌 잔액으로 공제)
  const cards = state.cards;
  if (cards === null) addReason('카드 자료를 읽지 못했습니다: 카드 연결을 확인할 수 없어 카드 채무는 계좌 잔액 기준으로만 공제했습니다');
  else if (cards === undefined) addReason('카드 자료 조회 상태 미확인: 카드 연결을 확인하지 못했습니다');
  const cardAccounts = state.accounts.filter(a => a.kind === 'card');
  const liabilityIds = new Set<string>(cardAccounts.map(a => a.id));
  let cardDebt = 0;
  if (cards) {
    for (const c of cards) {
      liabilityIds.add(c.liabilityAccountId);
      if (!accountById.has(c.liabilityAccountId)) addReason(`카드 채무계좌를 확인할 수 없습니다: ${c.name}`);
      if (c.outstanding > 0) {
        notes.push(`${c.name}: 대조된 청구 미납 ${numberLabel(c.outstanding)}${c.nextDueDate ? ` (결제일 ${c.nextDueDate})` : ''} — 카드 채무에 포함되어 추가 공제 0원`);
      }
      if (c.unverifiedCount > 0) notes.push(`${c.name}: 대조·납부 연결 미확인 ${c.unverifiedCount}건 (확인 항목, 공제액은 장부 잔액 기준)`);
      if (c.recheckCount > 0) notes.push(`${c.name}: 환불 재대조 ${c.recheckCount}건 (확인 항목)`);
    }
  }
  for (const a of cardAccounts) {
    if (a.balance === null || !Number.isFinite(a.balance)) { addReason(`카드 채무 잔액 미확인: ${a.name} — 채무를 공제하지 못했습니다`); continue; }
    if (cards) {
      const linked = cards.filter(c => c.liabilityAccountId === a.id);
      if (linked.length > 1) addReason(`카드 연결 중복: ${a.name}에 카드 ${linked.length}장이 연결되어 있습니다`);
      if (a.balance < 0 && linked.length === 0) addReason(`카드 연결 누락: ${a.name}에 연결된 카드가 없습니다`);
    }
    if (a.balance < 0) cardDebt += -a.balance;
    else if (a.balance > 0) notes.push(`${a.name}: 양수 잔액 ${numberLabel(a.balance)}은 현금에 더하거나 다른 카드 채무와 상계하지 않았습니다`);
  }

  // 5. 필수 예산: 카테고리 설정(is_essential)으로 지정된 예산의 남은 몫
  const budgetById = new Map(state.budgets.map(b => [b.id, b]));
  const essentialIds = Array.from(new Set(scope.essentialBudgetIds));
  if (essentialIds.length === 0 && !scope.confirmNoEssential) {
    addReason('필수예산 미지정: 카테고리 관리에서 필수 지출 카테고리에 "필수예산"을 체크하세요 (없다면 아래에서 "필수예산 없음"을 확인)');
  }
  const essential: { id: string; name: string; remaining: number }[] = [];
  for (const id of essentialIds) {
    const b = budgetById.get(id);
    if (!b) { addReason(`지정한 필수예산을 찾을 수 없습니다 (${id}) — 이번 기간 예산 배정을 확인하세요`); continue; }
    const remaining = b.remaining ?? Math.max(b.targetAmount - b.recognizedExpense, 0);
    if (!Number.isFinite(remaining)) { addReason(`필수예산 금액 미확인: ${b.category}`); continue; }

    // D028: 마감 뒤 정정은 서버가 계산한 유효 예산(targetAmount)·남은 예산(remaining)에 이미 한 번 들어 있다.
    // 여기서 다시 더하거나 현금에서 또 빼지 않고, 값이 서로 맞는지와 미반영(보류) 정정만 확인한다.
    const derived = b.targetAmount - b.recognizedExpense;
    const parts = [b.allocated, b.carryIn, b.correctionTotal];
    const inconsistent =
      (b.balance !== undefined && b.balance !== derived)
      || (b.balance !== undefined && remaining !== Math.max(derived, 0))
      || (b.overrun !== undefined && b.overrun !== Math.max(-derived, 0))
      || (parts.every(p => p !== undefined) && (b.allocated as number) + (b.carryIn as number) + (b.correctionTotal as number) !== b.targetAmount);
    // 근거 불명이면 서버 값과 계산 값 중 큰 남은액을 써서 확보액을 줄이지 않는다.
    let usable = remaining;
    if (inconsistent) {
      addReason(`필수예산 값이 서로 맞지 않습니다(유효 예산·정정·잔액): ${b.category} — 더 큰 남은액으로 잠정 계산했습니다`);
      if (Number.isFinite(derived)) usable = Math.max(remaining, Math.max(derived, 0));
    }
    if (b.heldCorrections === null) {
      addReason(`미반영 정정 여부를 확인하지 못했습니다: ${b.category} — 마감 기간 거래 정정의 반영 보류를 읽지 못해 남은 필수예산이 잠정입니다`);
    } else if (typeof b.heldCorrections === 'number' && b.heldCorrections > 0) {
      addReason(`미반영 정정 ${b.heldCorrections}건: ${b.category} — 마감 기간 거래 정정 차액의 예산 반영이 보류되어 있어 남은 필수예산이 잠정입니다. 예산 관리에서 '미반영 차액 다시 확인'을 하세요`);
    }
    if (b.correctionTotal !== undefined && b.correctionTotal !== 0) {
      const sgn = b.correctionTotal > 0 ? '+' : '-';
      notes.push(`${b.category}: 정정 반영 ${sgn}${numberLabel(Math.abs(b.correctionTotal))}은 필수 예산 남은액에 이미 포함되어 현금에서 다시 빼지 않았습니다 (추가 공제 0원)`);
    }
    if (derived < 0) {
      notes.push(`${b.category}: 부족 ${numberLabel(-derived)}은 남은 필수 예산 0원으로 보고 새 의무로 더하지 않았습니다`);
    }
    essential.push({ id, name: b.category, remaining: Math.max(usable, 0) });
  }
  const usageOf = (budgetId: string) => budgetById.get(budgetId)?.usageTransactionIds;
  const allUsage = new Set<string>();
  let usageUnknown = false;
  for (const b of state.budgets) {
    if (b.usageTransactionIds === undefined) usageUnknown = true;
    else b.usageTransactionIds.forEach(t => allUsage.add(t));
  }

  // 6. 납부 예정(M4) 조회 상태
  const plans = state.paymentPlans;
  if (plans === null) addReason('납부 예정을 읽지 못했습니다: 예정 확보액을 확정할 수 없습니다');
  else if (plans === undefined) addReason('납부 예정 조회 상태 미확인');
  const linkedPlanTx = new Set<string>((plans ?? []).filter(p => p.transactionId !== null).map(p => p.transactionId as string));

  // 7. 수동 의무: 날짜와 상관없이 확인된 금액 확보, 중복 의심은 사용자 확인 후 한 번만 (확인 전에는 안전하게 공제하고 잠정)
  type Item = { key: string; label: string; amount: number; budgetId?: string; sourceTx?: string };
  const deducted: Item[] = [];
  const includedObligation = new Set<string>();
  let obligationsTotal = 0;
  for (const o of state.obligations) {
    const key = `obl:${o.id}`;
    const amt = o.remainingAmount;
    if (typeof amt !== 'number' || !Number.isFinite(amt) || amt < 0) { addReason(`의무 금액 미확인: ${o.description} — 잠정 계산에서 공제하지 못했습니다`); continue; }
    if (amt === 0) continue;
    const suspects: string[] = [];
    if (liabilityIds.has(o.accountId)) suspects.push('카드 채무 계좌의 의무');
    if (o.sourceTransactionId !== undefined) {
      if (allUsage.has(o.sourceTransactionId)) suspects.push('예산 사용에 이미 반영된 거래');
      if (linkedPlanTx.has(o.sourceTransactionId)) suspects.push('납부 예정에 연결된 거래');
      if (usageUnknown) addReason(`예산 사용 근거 미확인: ${o.description}의 중복 여부를 확인할 수 없습니다`);
    }
    let reason: string | undefined;
    if (suspects.length > 0) {
      review.obligations[o.id] = suspects;
      const d = scope.obligationDecisions[o.id];
      if (d === undefined) {
        addReason(`중복 확인 필요: ${o.description} (${suspects.join(', ')}) — 확인 전에는 안전하게 공제해 잠정 계산했습니다`);
        reason = '중복 확인 전 — 잠정 계산에서 안전하게 공제';
      } else if (d === 'duplicate') {
        lines.push({ key, label: o.description, kind: 'excluded', amount: 0, listed: amt, reason: `중복으로 제외 (${suspects.join(', ')})` });
        continue;
      }
    }
    obligationsTotal += amt;
    includedObligation.add(o.id);
    deducted.push({ key, label: o.description, amount: amt, budgetId: scope.itemBudgets[key], sourceTx: o.sourceTransactionId });
    lines.push({ key, label: o.description, kind: 'deduct', amount: amt, listed: amt, reason });
  }

  // 8. 납부 예정 분류
  let plansTotal = 0;
  if (plans && periodOk && period) {
    for (const p of plans) {
      const key = `plan:${p.id}`;
      const validAmount = typeof p.expectedAmount === 'number' && Number.isFinite(p.expectedAmount) && p.expectedAmount > 0;
      if (p.state === 'refund_check' || p.refundCheckNeeded) {
        addReason(`환불 확인 필요: ${p.name} — 연결은 유지하고 재납부 여부를 확인하세요 (확인 전에는 공제하지 않았습니다)`);
        lines.push({ key, label: p.name, kind: 'excluded', amount: 0, listed: validAmount ? p.expectedAmount : undefined, reason: '환불 확인 전 — 잠정 계산에서 공제하지 않음' });
        continue;
      }
      if (p.transactionId !== null) {
        lines.push({ key, label: p.name, kind: 'evidence', amount: 0, listed: validAmount ? p.expectedAmount : undefined,
          reason: `이미 거래 #${p.transactionId}에 연결됨 — 현금 지출 또는 카드 채무에 반영되어 추가 공제 0원` });
        continue;
      }
      if (!validAmount) { addReason(`예정 금액 누락: ${p.name} — 공제하지 못했습니다`); continue; }
      let due: Date | null = null;
      if (p.dueDate !== null) {
        due = ISO_DATE.test(p.dueDate) ? new Date(p.dueDate) : null;
        if (!isValidDate(due)) { addReason(`예정일 형식을 확인할 수 없습니다: ${p.name} — 공제하지 못했습니다`); continue; }
      }
      if (due !== null && due.getTime() > period.end.getTime()) {
        lines.push({ key, label: p.name, kind: 'next', amount: 0, listed: p.expectedAmount,
          reason: `다음 기간 예정(${p.dueDate}) — 이번 계산에서 제외` });
        continue;
      }
      review.plans.push(p.id);
      const decision = scope.planDecisions[p.id];
      let reason: string | undefined = due === null ? '날짜 미정 — 이번에 확보(사용자 선택)' : undefined;
      if (decision === 'out') {
        lines.push({ key, label: p.name, kind: 'excluded', amount: 0, listed: p.expectedAmount, reason: '범위 밖(사용자 선택) — 공제하지 않음' });
        continue;
      }
      if (decision === undefined) {
        addReason(due === null
          ? `날짜 미정: ${p.name} — '이번에 확보' 또는 '범위 밖'을 선택하세요 (선택 전에는 안전하게 공제해 잠정 계산)`
          : `확인 필요: ${p.name} — 이번 기간 미연결 예정을 확보할지, 이미 기록된 거래·의무와 겹치는지 선택하세요 (선택 전에는 안전하게 공제해 잠정 계산)`);
        reason = '확인 전 — 잠정 계산에서 안전하게 공제';
      } else {
        const sameAs = scope.planSameAs[p.id];
        if (sameAs) {
          const ob = state.obligations.find(o => o.id === sameAs);
          if (!ob || !includedObligation.has(sameAs)) {
            addReason(`같은 수동 의무를 찾을 수 없거나 제외되었습니다: ${p.name} — 안전하게 공제해 잠정 계산했습니다`);
            reason = '같은 수동 의무를 확인하지 못함 — 잠정 계산에서 안전하게 공제';
          } else {
            lines.push({ key, label: p.name, kind: 'excluded', amount: 0, listed: p.expectedAmount,
              reason: `같은 수동 의무(${ob.description})와 같은 건 — 의무에서 한 번만 공제` });
            continue;
          }
        }
      }
      plansTotal += p.expectedAmount;
      deducted.push({ key, label: p.name, amount: p.expectedAmount, budgetId: scope.itemBudgets[key] });
      lines.push({ key, label: p.name, kind: 'deduct', amount: p.expectedAmount, listed: p.expectedAmount, reason });
    }
  }

  // 9. 남은 필수예산 중 추가 확보분: 같은 예산 안의 별도 공제분만큼 0원까지만 줄인다
  let budgetReserve = 0;
  for (const e of essential) {
    let covered = 0;
    for (const it of deducted) {
      if (it.budgetId !== e.id) continue;
      if (it.sourceTx !== undefined && usageOf(e.id)?.includes(it.sourceTx)) continue;   // 이미 예산 사용에 반영됨
      covered += it.amount;
    }
    budgetReserve += Math.max(e.remaining - covered, 0);
  }

  const basis: SpendableResult['basis'] = {
    referenceDate: localDateKey(state.referenceDate),
    periodStart: periodOk && period ? period.start.toISOString().slice(0, 10) : null,
    periodEnd: periodOk && period ? period.end.toISOString().slice(0, 10) : null,
    accountIds: cashIds,
    budgetIds: essentialIds,
    obligationIds: Array.from(includedObligation),
    planIds: deducted.filter(d => d.key.startsWith('plan:')).map(d => d.key.slice(5)),
  };
  const reasons = [...blockers, ...provisional];

  if (blockers.length > 0) {
    return { status: 'blocked', amount: null, shortfall: null, blockers, provisional, reasons, notes, lines, parts: null, review, basis };
  }

  const amount = cash - protectedTotal - cardDebt - obligationsTotal - plansTotal - budgetReserve;
  return {
    status: provisional.length > 0 ? 'provisional' : 'ok',
    amount,
    shortfall: amount < 0 ? -amount : null,
    blockers,
    provisional,
    reasons,
    notes,
    lines,
    parts: { cash, protectedTotal, cardDebt, obligations: obligationsTotal, plans: plansTotal, budgetReserve },
    review,
    basis,
  };
}

/**
 * Budget overrun amount for a given budget (0 if not overrun).
 */
export function budgetOverrun(budget: Budget): number {
  return Math.max(budget.recognizedExpense - budget.targetAmount, 0);
}

/**
 * Total income from transactions in a date range.
 */
export function totalIncome(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): number {
  return transactions
    .filter(t => t.type === 'income' && t.date >= from && t.date <= to)
    .reduce((sum, t) => sum + periodAmount(t), 0);
}

/**
 * Amount a row contributes to confirmed totals of ITS OWN date: the original's overall net
 * (principal minus ALL linked refunds). Used only where the net-on-original-date rule applies
 * ("오늘 소비"). Refund rows and unlinked old cancellations contribute 0.
 * Month / pay-period totals use periodAmount() instead.
 */
export function countedAmount(t: Transaction): number {
  if (t.isRefundRow || t.unconfirmedCancel) return 0;
  return t.netAmount ?? t.amount;
}

/**
 * Signed amount a row adds to a calendar-month / pay-period total on its own date.
 * The server's period_amount wins (expense original = principal, linked expense refund = negative
 * refund on the refund date). Rows without it (older data) fall back to the overall net on the
 * original date, with refund rows at 0. Unlinked old cancellations are always 0 (reported separately).
 */
export function periodAmount(t: Transaction): number {
  if (t.unconfirmedCancel) return 0;
  if (t.periodAmount !== undefined) return t.periodAmount;
  if (t.isRefundRow) return 0;
  return t.netAmount ?? t.amount;
}

/** Expense rows that take part in month / pay-period totals: originals AND linked refund rows. */
function isPeriodSpending(t: Transaction): boolean {
  return t.type === 'expense' && !t.unconfirmedCancel;
}

export interface SpendingBreakdown {
  /** 실제 지출 (양수 기여 합계) */
  spent: number;
  /** 받은 환불 (음수 기여의 절댓값 합계) */
  refunded: number;
  /** 순소비 = spent - refunded. 마이너스를 0으로 자르지 않는다. */
  net: number;
  /** 0이 아닌 기여가 있는 지출 행 수 (0이면 "지출 내역 없음") */
  rows: number;
}

/** Actual spending, received refunds and net inside a date range, kept separate. */
export function spendingBreakdown(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): SpendingBreakdown {
  const out: SpendingBreakdown = { spent: 0, refunded: 0, net: 0, rows: 0 };
  if (!isValidRange(from, to)) return out;
  for (const t of transactions) {
    if (!isValidDate(t.date) || !isPeriodSpending(t) || t.date < from || t.date > to) continue;
    const v = periodAmount(t);
    if (v === 0) continue;
    out.rows += 1;
    if (v > 0) out.spent += v; else out.refunded += -v;
    out.net += v;
  }
  return out;
}

/** Same breakdown per calendar month (key 'YYYY-MM', ascending), UTC month like monthlyTotals. */
export function monthlySpendingBreakdown(
  transactions: FinancialState['transactions']
): { month: string; spent: number; refunded: number; net: number }[] {
  const map = new Map<string, { spent: number; refunded: number; net: number }>();
  for (const t of transactions) {
    if (!isValidDate(t.date) || !isPeriodSpending(t)) continue;
    const v = periodAmount(t);
    if (v === 0) continue;
    const month = t.date.toISOString().slice(0, 7);
    const e = map.get(month) ?? { spent: 0, refunded: 0, net: 0 };
    if (v > 0) e.spent += v; else e.refunded += -v;
    e.net += v;
    map.set(month, e);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, v]) => ({ month, ...v }));
}

/**
 * Number of unlinked old cancellations (income/expense) whose totals cannot be confirmed.
 * Without a range every row is counted; with a range only rows dated inside it.
 */
export function unconfirmedCancelCount(
  transactions: FinancialState['transactions'],
  from?: Date,
  to?: Date
): number {
  return transactions.filter(t => {
    if (!t.unconfirmedCancel || (t.type !== 'income' && t.type !== 'expense')) return false;
    if (from === undefined || to === undefined) return true;
    return isValidDate(t.date) && t.date >= from && t.date <= to;
  }).length;
}

/**
 * Single rule for "is this transaction spending?".
 * Only a normal expense counts. card_payment settles debt already recognized at
 * approval time, internal_transfer moves money, income is not spending.
 * Dashboard, charts and budget usage must all use this predicate.
 * Refund rows are never spending (their effect is already in the original's net) and
 * unlinked old cancellations are unconfirmed, not confirmed spending.
 */
export function isSpending(t: Transaction): boolean {
  return t.type === 'expense' && !t.isRefundRow && !t.unconfirmedCancel;
}

/** True only for a real Date with a finite time value. */
export function isValidDate(d: unknown): d is Date {
  return d instanceof Date && Number.isFinite(d.getTime());
}

/** True only when both bounds are real dates and start <= end. */
export function isValidRange(from: unknown, to: unknown): boolean {
  return isValidDate(from) && isValidDate(to) && from.getTime() <= to.getTime();
}

/** Number of transactions whose date is not a valid Date (excluded from date-based aggregates). */
export function countInvalidDates(transactions: FinancialState['transactions']): number {
  return transactions.filter(t => !isValidDate(t.date)).length;
}

/**
 * Net spending in a date range (excludes internal_transfer and card_payment): original principal on
 * its own date plus linked refunds as negatives on the REFUND date. May be below 0.
 */
export function totalExpense(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): number {
  return transactions
    .filter(t => isPeriodSpending(t) && t.date >= from && t.date <= to)
    .reduce((sum, t) => sum + periodAmount(t), 0);
}

/**
 * Net spending per category inside a date range. Uncategorised rows use '미분류'.
 * Zero-sum categories are omitted; negative categories (refunds only) keep their sign.
 */
export function expenseByCategory(
  transactions: FinancialState['transactions'],
  from: Date,
  to: Date
): { name: string; value: number }[] {
  // An invalid range or date makes every comparison false, which would otherwise
  // let the row through; reject explicitly instead of mixing it into a period.
  if (!isValidRange(from, to)) return [];
  const map = new Map<string, number>();
  for (const t of transactions) {
    if (!isValidDate(t.date)) continue;
    if (!isPeriodSpending(t) || t.date < from || t.date > to) continue;
    const name = t.category || '미분류';
    map.set(name, (map.get(name) ?? 0) + periodAmount(t));
  }
  return Array.from(map.entries())
    .filter(([, v]) => v !== 0)
    .map(([name, value]) => ({ name, value }));
}

/**
 * Calendar-month income and spending totals (key 'YYYY-MM', ascending).
 * Month is taken from the UTC date string, matching how dates are parsed from
 * the API's date-only strings.
 */
export function monthlyTotals(
  transactions: FinancialState['transactions']
): { month: string; income: number; expense: number }[] {
  const map = new Map<string, { income: number; expense: number }>();
  for (const t of transactions) {
    if (!isValidDate(t.date)) continue;
    const month = t.date.toISOString().slice(0, 7);
    const entry = map.get(month) ?? { income: 0, expense: 0 };
    if (t.type === 'income') entry.income += periodAmount(t);
    else if (isPeriodSpending(t)) entry.expense += periodAmount(t);
    map.set(month, entry);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, v]) => ({ month, ...v }));
}

/**
 * Today's expenses (expense type only). Kept on its own rule on purpose: today's ORIGINAL
 * spending at its overall net. A refund received today for an earlier day's purchase is NOT
 * subtracted here (that would be a different, separately approved "오늘 순소비").
 *
 * Comparison: KST date key of referenceDate instant vs transaction.date ISO date-only carrier.
 */
export function todayExpense(
  transactions: FinancialState['transactions'],
  referenceDate: Date
): number {
  const refKey = koreaDateKey(referenceDate);
  if (!refKey) return 0;
  return transactions
    .filter(t => {
      if (!isSpending(t)) return false;
      if (!isValidDate(t.date)) return false;
      const txKey = t.date.toISOString().slice(0, 10);
      return txKey === refKey;
    })
    .reduce((sum, t) => sum + countedAmount(t), 0);
}
