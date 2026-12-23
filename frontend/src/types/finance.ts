export type DataStatus = 'known' | 'unknown' | 'demo';

export interface Account {
  id: string;
  name: string;
  kind: 'checking' | 'savings' | 'card' | 'other';
  balance: number | null; // null = unknown
  balanceAt: Date;
  status: DataStatus;
  /** D031: 계좌 설정에 저장된 '자유 사용 가능액에 포함'. undefined = 설정을 받지 못함(포함 아님으로 취급). */
  includeInSpendable?: boolean;
}

export interface PurposeFund {
  id: string;
  accountId: string;
  purpose: string;
  isProtected: boolean;
  amount: number | null;
  status: DataStatus;
}

export interface Transaction {
  id: string;
  date: Date;
  type: 'income' | 'expense' | 'internal_transfer' | 'card_payment';
  amount: number; // 원금 (환불이 있어도 바뀌지 않음)
  /** 집계용 순액 = 원금 - 연결된 환불 합계 (서버 계산). 없으면 원금을 쓴다. */
  netAmount?: number;
  /**
   * 월·급여기간 집계에 더하는 부호 있는 금액 (서버 계산, 이 행 자신의 날짜 기준).
   * 지출 원거래 = 원금, 연결된 지출 환불 행 = -환불액(환불일). 전체 순액 netAmount와 섞어 쓰지 않는다.
   */
  periodAmount?: number;
  /** 원거래에 연결된 환불 행. 소비·수입으로 다시 더하지 않는다. */
  isRefundRow?: boolean;
  /** 원거래와 연결되지 않은 옛 취소. 확정 합계에서 분리하고 미확정으로 알린다. */
  unconfirmedCancel?: boolean;
  category: string;
  categoryId?: number | null;
  accountId: string;
  cardId?: string;
  budgetId?: string;
  relatedTransactionId?: string;
}

export interface Obligation {
  id: string;
  sourceTransactionId?: string;
  description: string;
  remainingAmount: number;
  dueDate: Date | null;
  accountId: string;
  budgetId?: string;
  status: DataStatus;
}

export interface Budget {
  id: string;
  category: string;
  periodStart: Date;
  periodEnd: Date;
  targetAmount: number;
  recognizedExpense: number;
  /** D031: 이 예산 배정의 카테고리 */
  categoryId?: number;
  /** D031: 카테고리 설정에 저장된 '필수예산'. 예산 배정은 카테고리의 값으로 판단한다. undefined = 설정을 받지 못함(필수 아님으로 취급). */
  isEssential?: boolean;
  /** 서버가 계산한 남은 예산(양수 부분). 없으면 목표-사용으로 계산한다. */
  remaining?: number;
  /** 이 예산 사용에 반영된 거래 ID. undefined = 근거를 받지 못함(없음과 구분). */
  usageTransactionIds?: string[];
  // ── D028: 마감 뒤 정정. targetAmount는 이미 유효 예산(= 새 배정 + 받은 원본 이월 + 정정 반영)이다. ──
  /** 새 배정(원본) */
  allocated?: number;
  /** 받은 확정 이월(원본, 정정으로 덮어쓰지 않음) */
  carryIn?: number;
  /** 실제 반영된 과거 정정의 부호 있는 합. undefined = 받지 못함(0이 아님). */
  correctionTotal?: number;
  /** 부호 있는 잔액(= targetAmount − recognizedExpense). 음수면 부족. */
  balance?: number;
  /** 부족액 = max(−balance, 0). 남은 예산(remaining)과 따로 둔다. */
  overrun?: number;
  /**
   * 이 예산의 분류에서 아직 반영되지 않은(보류) 정정 건수.
   * undefined = 확인하지 않음(합성·옛 자료), null = 읽지 못했거나 전체인지 알 수 없음(0건으로 보지 않는다).
   */
  heldCorrections?: number | null;
  /**
   * heldCorrections가 null인 이유. read_failed = 보류 목록 조회 실패, incomplete = 한도만큼 받아 전체를 모름,
   * path_unknown = 같은 분류 보류가 있으나 이 예산으로 이어지는 이월 경로(끊김·순환·연결 정보 없음)를 확인할 수 없음.
   */
  heldCorrectionsReason?: 'read_failed' | 'incomplete' | 'path_unknown';
}

/** 화면용 납부 예정(M4). 표시·계산 전용이며 소비·채무·의무를 만들지 않는다. */
export interface PaymentPlanItem {
  id: string;
  name: string;
  /** 서버는 양수만 허용한다. 양수가 아니면 계산을 보류한다. */
  expectedAmount: number;
  /** 'YYYY-MM-DD' 또는 날짜 미정(null) */
  dueDate: string | null;
  state: 'undated' | 'upcoming' | 'today' | 'overdue' | 'linked' | 'refund_check';
  /** 연결된 거래 ID. 연결되어 있으면 이미 원장에 반영된 지출이다. */
  transactionId: string | null;
  refundCheckNeeded: boolean;
}

/**
 * 카드별 명세서 상태 (표시 전용). 미납은 해당 카드 채무의 결제 정보이며 별도 의무 합계에 더하지 않는다.
 * 대조되지 않았거나 납부 연결이 미확인인 명세서는 확정 미납에서 빼고 따로 센다.
 */
export interface CardSummary {
  cardId: string;
  name: string;
  settlementAccountId: string;
  /** 미납이 남은 명세서가 저장한 출금 계좌들(여러 기준이면 둘 이상). 없으면 카드 현재 설정. 단일 계좌로 단정하지 않는다. */
  settlementAccountIds?: string[];
  /** 카드 채무가 쌓이는 계좌. 전체 채무는 이 계좌의 음수 장부 잔액으로 한 번만 공제한다. */
  liabilityAccountId: string;
  /** 대조·연결이 확인된 명세서의 미납 합계 */
  outstanding: number;
  /** 미납이 남은 확정 명세서 중 가장 이른 입력 결제일 */
  nextDueDate: string | null;
  /** 대조되지 않았거나 납부 연결이 미확인인 명세서 수 */
  unverifiedCount: number;
  /** 확정 후 환불이 있어 재대조가 필요한 명세서 수 */
  recheckCount: number;
}

export interface FinancialState {
  accounts: Account[];
  purposeFunds: PurposeFund[];
  transactions: Transaction[];
  budgets: Budget[];
  obligations: Obligation[];
  referenceDate: Date;
  /** undefined = 카드 자료를 쓰지 않는 화면, null = 카드 자료를 읽지 못함(0원이 아니라 미확인) */
  cards?: CardSummary[] | null;
  /** undefined = 조회 상태 미확인, null = 납부 예정을 읽지 못함(없음이 아님) */
  paymentPlans?: PaymentPlanItem[] | null;
  /**
   * 계좌·거래·예산·목적자금·의무 조회 결과. 'failed'면 보이는 값은 이전 응답일 수 있다.
   * undefined = 아직 확인되지 않음. 'ok'가 아니면 자유소비 가능액을 확정하지 않는다.
   */
  coreLoad?: 'ok' | 'failed';
}
