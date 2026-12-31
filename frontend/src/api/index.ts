import { api, BinaryApiError } from './client';
import type {
  ApiAccount, ApiCategory, ApiTransaction, ApiBudgetPeriod,
  ApiPurposeFund, ApiObligation, ApiDashboard,
  AccountCreate, TransactionCreate, PurposeFundCreate,
  ObligationCreate, CategoryCreate, ApiIngestionEvent,
  ApiCard, ApiSubscription, ApiPurchaseGoal,
  CardCreate, SubscriptionCreate, PurchaseGoalCreate,
  CardUpdate, ApiPaymentCandidate,
  ApiCardStatement, ApiStatementCandidates, StatementCreate, StatementPaymentBody,
  RolloverBody, RolloverResult,
  ApiPaymentPlan, ApiPaymentPlanList, PaymentPlanCreate, PaymentPlanUpdate, PaymentPlanLinkBody,
  ApiCorrectionEvent, ApiCorrectionOperation, ApiRecheckResult, CorrectionQuery, UsageLinkParams, UsageLinkResult,
  ApiUsageRecoveryList, ApiUsageRecoveryResult,
  TransactionUpdateBody, AccountUpdate, CategoryUpdate,
  BackupDownload, BackupPreview, BackupRestoreResult, LedgerResetPreview, LedgerResetResult,
} from './types';

// Accounts
export const getAccounts = (opts?: { includeInactive?: boolean }) =>
  api.get<ApiAccount[]>(opts?.includeInactive ? '/accounts?include_inactive=true' : '/accounts');
export const createAccount = (body: AccountCreate) => api.post<ApiAccount>('/accounts', body);
export const updateAccount = (id: number, body: AccountUpdate) =>
  api.patch<ApiAccount>(`/accounts/${id}`, body);

// Categories
// 기본은 활성 분류만(새 선택용). includeInactive=true 는 과거 거래·예산·대시보드 이력 표시용 opt-in.
export const getCategories = (kind?: string, opts?: { includeInactive?: boolean }) => {
  const q = new URLSearchParams();
  if (kind) q.set('kind', kind);
  if (opts?.includeInactive) q.set('include_inactive', 'true');
  const qs = q.toString();
  return api.get<ApiCategory[]>(`/categories${qs ? '?' + qs : ''}`);
};
export const createCategory = (body: CategoryCreate) => api.post<ApiCategory>('/categories', body);
export const updateCategory = (id: number, body: CategoryUpdate) => api.patch<ApiCategory>(`/categories/${id}`, body);
export const reorderCategories = (items: { id: number; sort_order: number }[]) =>
  api.post<void>('/categories/reorder', items);

// Transactions
export const getTransactions = (params?: { limit?: number; offset?: number }) => {
  const q = new URLSearchParams();
  if (params?.limit) q.set('limit', String(params.limit));
  if (params?.offset) q.set('offset', String(params.offset));
  const qs = q.toString();
  return api.get<ApiTransaction[]>(`/transactions${qs ? '?' + qs : ''}`);
};
export const createTransaction = (body: TransactionCreate) =>
  api.post<ApiTransaction>('/transactions', body);
export const updateTransaction = (id: number, body: TransactionUpdateBody) =>
  api.patch<ApiTransaction>(`/transactions/${id}`, body);
// DELETE는 204(본문 없음). 요청 키는 쿼리이며, 결과는 getBudgetCorrectionOperation(key)로 읽는다.
export const deleteTransaction = (id: number, requestKey?: string) =>
  api.delete(`/transactions/${id}${requestKey ? `?request_key=${encodeURIComponent(requestKey)}` : ''}`);
// 환불/취소는 원거래 기준으로 서버가 종류·계좌를 정한다. amount 없음 = 남은 전액.
export type ReverseBody = { occurred_on: string; memo?: string; amount?: number; expected_remaining?: number };
export const reverseTransaction = (id: number, body: ReverseBody) =>
  api.post<ApiTransaction>(`/transactions/${id}/reverse`, body);
export const getTransactionRefunds = (id: number) =>
  api.get<ApiTransaction[]>(`/transactions/${id}/refunds`);
// 화면 집계용: 기존 페이지 조회를 끝까지 이어 읽어 한 페이지 제한과 환불 행 누락의 영향을 없앤다.
export const getAllTransactions = async (pageSize = 200, maxPages = 500): Promise<ApiTransaction[]> => {
  const all: ApiTransaction[] = [];
  const seen = new Set<number>();
  for (let page = 0; page < maxPages; page++) {
    const rows = await getTransactions({ limit: pageSize, offset: page * pageSize });
    // 읽는 사이 목록이 바뀌어 같은 거래가 두 페이지에 나타나면(offset 밀림) 합계가 이중으로 잡히므로 확정하지 않는다.
    for (const r of rows) {
      if (seen.has(r.id)) throw new Error('목록을 읽는 사이 거래가 바뀌어 같은 거래가 두 번 읽혔습니다. 합계를 확정하지 않았으니 다시 조회하세요.');
      seen.add(r.id);
    }
    all.push(...rows);
    if (rows.length < pageSize) return all;
  }
  throw new Error('거래가 너무 많아 전체를 읽지 못했습니다. 합계가 정확하지 않을 수 있습니다.');
};

// Budget periods
export const getBudgetPeriods = () => api.get<ApiBudgetPeriod[]>('/budget-periods');
// 진행 중인 기간이 정확히 하나일 때만 현재 예산으로 쓴다. 없거나 겹쳐 하나로 정할 수 없으면
// 예정 기간 등 다른 예산을 대신 보여주지 않는다 (예정은 예산 관리 화면에서 확인).
function pickCurrent(periods: ApiBudgetPeriod[]): ApiBudgetPeriod | null {
  // 날짜상 진행 중이어도 실제로 마감(저장 상태 closed)한 기간은 열린 현재 예산으로 쓰지 않는다.
  const open = periods.filter(p => p.status === 'open' && p.stored_status !== 'closed');
  return open.length === 1 ? open[0] : null;
}
export const getCurrentBudgetPeriod = async (): Promise<ApiBudgetPeriod | null> => pickCurrent(await getBudgetPeriods());
// 현재 기간과 같은 한 번의 조회에서 받은 전체 기간 목록(이월 경로 확인용). 선택 규칙은 getCurrentBudgetPeriod와 같다.
export const getBudgetPeriodContext = async (): Promise<{ period: ApiBudgetPeriod | null; periods: ApiBudgetPeriod[] }> => {
  const periods = await getBudgetPeriods();
  return { period: pickCurrent(periods), periods };
};
export const rolloverBudgetPeriod = (id: number, body: RolloverBody) =>
  api.post<RolloverResult>(`/budget-periods/${id}/rollover`, body);
export const deleteBudgetPeriod = (id: number) => api.delete(`/budget-periods/${id}`);
export const closeBudgetPeriod = (id: number) => api.post<ApiBudgetPeriod>(`/budget-periods/${id}/close`, {});
export const createBudgetPeriod = (body: {
  start_date: string;
  end_date: string;
  allocations?: { category_id: number; allocated: number; protection_policy?: string }[];
}) => api.post<ApiBudgetPeriod>('/budget-periods', body);

// D027/D028 마감 뒤 정정 이력. 목록은 최신순이며 limit까지만 담긴다(전체라고 가정하지 않는다).
export const getBudgetCorrections = (query?: CorrectionQuery) => {
  const q = new URLSearchParams();
  if (query?.request_key !== undefined) q.set('request_key', query.request_key);
  if (query?.transaction_id !== undefined) q.set('transaction_id', String(query.transaction_id));
  if (query?.period_id !== undefined) q.set('period_id', String(query.period_id));
  if (query?.status !== undefined) q.set('status', query.status);
  if (query?.limit !== undefined) q.set('limit', String(query.limit));
  const qs = q.toString();
  return api.get<ApiCorrectionEvent[]>(`/budget-periods/corrections${qs ? '?' + qs : ''}`);
};
// 저장된 작업 영수증(삭제 결과 포함). 없으면 404.
export const getBudgetCorrectionOperation = (requestKey: string) =>
  api.get<ApiCorrectionOperation>(`/budget-periods/corrections/operations/${encodeURIComponent(requestKey)}`);
// '미반영 차액 다시 확인': null = 미해결 전체. 현재 기간에만 한 번 반영되며 반복해도 안전하다.
export const recheckBudgetCorrections = (eventIds: number[] | null) =>
  api.post<ApiRecheckResult>('/budget-periods/corrections/recheck', { event_ids: eventIds });
// 뒤늦은 usage 연결. 값과 요청 키는 모두 쿼리, 본문은 비어 있다. (현재 화면 호출처 없음 — 계약만 연결)
export const linkBudgetUsage = (periodId: number, p: UsageLinkParams) => {
  const q = new URLSearchParams({
    allocation_id: String(p.allocation_id), transaction_id: String(p.transaction_id), amount: String(p.amount),
  });
  if (p.request_key) q.set('request_key', p.request_key);
  return api.post<UsageLinkResult>(`/budget-periods/${periodId}/usage?${q.toString()}`, {});
};

// Purpose funds
export const getPurposeFunds = (account_id?: number) =>
  api.get<ApiPurposeFund[]>(account_id !== undefined ? `/purpose-funds?account_id=${account_id}` : '/purpose-funds');
export const createPurposeFund = (body: PurposeFundCreate) =>
  api.post<ApiPurposeFund>('/purpose-funds', body);
export const updatePurposeFund = (id: number, body: Partial<{ purpose: string; is_protected: boolean; amount: number; active: boolean }>) =>
  api.patch<ApiPurposeFund>(`/purpose-funds/${id}`, body);
export const deletePurposeFund = (id: number) => api.delete(`/purpose-funds/${id}`);

// Obligations
export const getObligations = (settled = false) =>
  api.get<ApiObligation[]>(`/obligations?settled=${settled}`);
export const createObligation = (body: ObligationCreate) =>
  api.post<ApiObligation>('/obligations', body);
export const updateObligation = (id: number, body: Partial<{ description: string; remaining_amount: number; due_date: string | null; settled: boolean }>) =>
  api.patch<ApiObligation>(`/obligations/${id}`, body);
export const deleteObligation = (id: number) => api.delete(`/obligations/${id}`);

// Budget allocations
export const addAllocation = (periodId: number, body: { category_id: number; allocated: number; protection_policy?: string }) =>
  api.post<ApiBudgetPeriod>(`/budget-periods/${periodId}/allocations`, body);
export const updateAllocation = (allocId: number, body: { allocated?: number; protection_policy?: string }) =>
  api.patch<unknown>(`/budget-periods/allocations/${allocId}`, body);
export const deleteAllocation = (allocId: number) =>
  api.delete(`/budget-periods/allocations/${allocId}`);

// Cards
export const getCards = (opts?: { includeInactive?: boolean }) =>
  api.get<ApiCard[]>(opts?.includeInactive ? '/cards?include_inactive=true' : '/cards');
export const createCard = (body: CardCreate) => api.post<ApiCard>('/cards', body);
export const updateCard = (id: number, body: CardUpdate) => api.patch<ApiCard>(`/cards/${id}`, body);
export const deleteCard = (id: number) => api.delete(`/cards/${id}`);
export const getStatementPaymentCandidates = (statementId: number) =>
  api.get<ApiPaymentCandidate[]>(`/card-statements/${statementId}/payment-candidates`);
export const getCardStatements = (cardId?: number) =>
  api.get<ApiCardStatement[]>(cardId !== undefined ? `/card-statements?card_id=${cardId}` : '/card-statements');
export const getCardCandidates = (cardId: number, range?: { cycle_start: string; cycle_end: string }) =>
  api.get<ApiStatementCandidates>(
    `/cards/${cardId}/statement-candidates` + (range ? `?cycle_start=${range.cycle_start}&cycle_end=${range.cycle_end}` : ''),
  );
export const createCardStatement = (body: StatementCreate) => api.post<ApiCardStatement>('/card-statements', body);
export const payCardStatement = (id: number, body: StatementPaymentBody) =>
  api.post<ApiCardStatement>(`/card-statements/${id}/payments`, body);

// Subscriptions
export const getSubscriptions = () => api.get<ApiSubscription[]>('/subscriptions');
export const createSubscription = (body: SubscriptionCreate) => api.post<ApiSubscription>('/subscriptions', body);
export const updateSubscription = (id: number, body: Partial<{ expected_amount: number; next_due: string | null; active: boolean; note: string }>) =>
  api.patch<ApiSubscription>(`/subscriptions/${id}`, body);

// Payment plans (M4, 표시 전용: 거래·원장·예산은 바꾸지 않는다)
export const getPaymentPlans = () => api.get<ApiPaymentPlanList>('/subscriptions/payment-plans');
export const createPaymentPlan = (body: PaymentPlanCreate) =>
  api.post<ApiPaymentPlan>('/subscriptions/payment-plans', body);
export const updatePaymentPlan = (id: number, body: PaymentPlanUpdate) =>
  api.patch<ApiPaymentPlan>(`/subscriptions/payment-plans/${id}`, body);
export const deletePaymentPlan = (id: number) => api.delete(`/subscriptions/payment-plans/${id}`);
export const linkPaymentPlan = (id: number, body: PaymentPlanLinkBody) =>
  api.post<ApiPaymentPlan>(`/subscriptions/payment-plans/${id}/link`, body);
// 연결만 해제한다(거래는 그대로). 화면은 응답 대신 목록을 다시 읽는다.
export const unlinkPaymentPlan = (id: number) => api.delete(`/subscriptions/payment-plans/${id}/link`);

// Purchase Goals
export const getPurchaseGoals = () => api.get<ApiPurchaseGoal[]>('/purchase-goals');
export const createPurchaseGoal = (body: PurchaseGoalCreate) => api.post<ApiPurchaseGoal>('/purchase-goals', body);
export const updatePurchaseGoal = (id: number, body: Partial<{ name: string; price: number; priority: number; target_date: string | null; note: string; status: string }>) =>
  api.patch<ApiPurchaseGoal>(`/purchase-goals/${id}`, body);

// Dashboard
export const getDashboard = () => api.get<ApiDashboard>('/dashboard');

// Ingestion
export const getIngestionEvents = (status?: string) =>
  api.get<ApiIngestionEvent[]>(`/ingestion/notifications${status ? '?status=' + status : ''}`);
export const ingestNotification = (body: {
  source: string; external_key: string; merchant?: string | null;
  amount?: number | null; approved_at?: string | null; is_cancel?: boolean; account_id: number;
}) => api.post<ApiIngestionEvent>('/ingestion/notifications', body);
export interface ExistingTransferCandidate {
  id: number; amount: number; occurred_on: string;
  from_account_id: number; to_account_id: number;
  merchant: string | null; memo: string | null;
}
export type TransferConfirmBody = {
  from_account_id: number; to_account_id: number; amount: number; occurred_on: string;
} & (
  | { mode: 'create'; allow_duplicate: boolean }
  | { mode: 'link'; existing_transaction_id: number }
);
export const confirmTransfer = (eventId: number, body: TransferConfirmBody) =>
  api.post<ApiIngestionEvent>(`/ingestion/notifications/${eventId}/confirm-transfer`, body);
export interface ManualConfirmBody {
  kind: 'expense' | 'income'; amount: number; occurred_on: string; account_id: number;
  category_id?: number | null; memo?: string | null;
}
export const confirmManualIngestion = (eventId: number, body: ManualConfirmBody) =>
  api.post<ApiIngestionEvent>(`/ingestion/notifications/${eventId}/confirm-manual`, body);
export const ignoreIngestionEvent = (id: number) =>
  api.patch<ApiIngestionEvent>(`/ingestion/notifications/${id}/ignore`, {});

// Backups (CSV ZIP). 서버 계약은 backend/app/api/v1/backups.py. 성공 응답도 필드를 검증해 어긋나면 malformed.
// 서버(backend/app/services/backup_format.py TABLE_ORDER)의 정확한 20개 테이블명. 이 목록만 허용한다.
const BACKUP_TABLES = [
  'categories', 'accounts', 'transactions', 'ledger_entries', 'cards', 'card_statements',
  'card_statement_items', 'budget_periods', 'budget_allocations', 'budget_movements',
  'budget_close_snapshots', 'budget_correction_operations', 'budget_correction_events',
  'budget_correction_entries', 'subscriptions', 'payment_plans', 'purchase_goals',
  'purpose_funds', 'obligations', 'ingestion_events',
] as const;
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const malformed = (what: string) => new BinaryApiError('malformed', 200, null, `${what} 응답 형식이 올바르지 않습니다.`);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readTables(v: unknown, what: string): { tables: Record<string, number>; total: number } {
  if (!isObj(v)) throw malformed(what);
  // 누락·추가·치환(__proto__/constructor 등)을 모두 거부: 키 집합이 허용 목록과 정확히 같고 전부 own 속성이어야 한다.
  const keys = Object.keys(v);
  if (keys.length !== BACKUP_TABLES.length || !keys.every(k => (BACKUP_TABLES as readonly string[]).includes(k))) throw malformed(what);
  const tables: Record<string, number> = {};
  let total = 0;
  for (const name of BACKUP_TABLES) {
    if (!hasOwn(v, name)) throw malformed(what);
    const n = v[name];
    if (!isCount(n)) throw malformed(what);
    tables[name] = n;
    total += n;
  }
  return { tables, total };
}

export const downloadBackup = (): Promise<BackupDownload> => api.getBlob('/backups/download');

export const previewBackup = async (file: File): Promise<BackupPreview> => {
  const r = await api.postBinary('/backups/preview', file);
  if (!isObj(r) || r.status !== 'ok') throw malformed('미리보기');
  const { tables, total } = readTables(r.tables, '미리보기');
  if (typeof r.confirm_token !== 'string' || !r.confirm_token) throw malformed('미리보기');
  if (typeof r.created_at !== 'string' || !r.created_at) throw malformed('미리보기');
  if (r.total_rows !== total || r.no_change !== (total === 0)) throw malformed('미리보기');
  if (typeof r.expires_in_seconds !== 'number' || !(r.expires_in_seconds > 0)) throw malformed('미리보기');
  if (typeof r.format_version !== 'number' || typeof r.schema_revision !== 'string') throw malformed('미리보기');
  return {
    status: 'ok', format_version: r.format_version, schema_revision: r.schema_revision, created_at: r.created_at,
    tables, total_rows: total, no_change: total === 0, confirm_token: r.confirm_token,
    expires_in_seconds: r.expires_in_seconds, message: typeof r.message === 'string' ? r.message : '',
  };
};

/** 같은 File 원본 + 확인 헤더 + 미리보기 토큰. 한 번만 호출하며 어떤 실패에서도 자동 재전송하지 않는다. */
export const restoreBackup = async (file: File, token: string): Promise<BackupRestoreResult> => {
  const r = await api.postBinary('/backups/restore', file, { 'X-Backup-Confirm': 'RESTORE', 'X-Backup-Confirm-Token': token });
  if (!isObj(r) || (r.status !== 'restored' && r.status !== 'no_change')) throw malformed('복원');
  const { tables, total } = readTables(r.tables, '복원');
  if (r.total_rows !== total || (r.status === 'restored') !== (total > 0)) throw malformed('복원');
  return { status: r.status, tables, total_rows: total, message: typeof r.message === 'string' ? r.message : '' };
};

// 전체 장부 삭제. 서버 계약은 backend/app/api/v1/backups.py. 보호된 postBinary(쿠키·CSRF·no-store·자동 재시도 없음)를 재사용하며
// JSON 을 돌려주는 동작이라 미리보기는 빈 Blob, 삭제는 입력 문구 JSON Blob 을 보낸다. 성공 응답도 필드를 검증한다.
export const LEDGER_RESET_PHRASE = '전체 장부 삭제';

export const previewLedgerReset = async (): Promise<LedgerResetPreview> => {
  const r = await api.postBinary('/backups/reset-preview', new Blob([]));
  if (!isObj(r) || r.status !== 'ok') throw malformed('삭제 미리보기');
  const { tables, total } = readTables(r.tables, '삭제 미리보기');
  if (typeof r.confirm_token !== 'string' || !r.confirm_token) throw malformed('삭제 미리보기');
  if (r.total_rows !== total || r.no_change !== (total === 0)) throw malformed('삭제 미리보기');
  if (typeof r.expires_in_seconds !== 'number' || !(r.expires_in_seconds > 0)) throw malformed('삭제 미리보기');
  return {
    status: 'ok', tables, total_rows: total, no_change: total === 0, confirm_token: r.confirm_token,
    expires_in_seconds: r.expires_in_seconds, message: typeof r.message === 'string' ? r.message : '',
  };
};

/** 한 번만 호출하며 어떤 실패에서도 자동 재전송하지 않는다. 문구·확인이 맞지 않으면 요청 자체를 보내지 않는다(status 0 malformed). */
export const resetLedger = async (token: string, phrase: string, acknowledged: boolean): Promise<LedgerResetResult> => {
  if (!token || phrase !== LEDGER_RESET_PHRASE || acknowledged !== true) {
    throw new BinaryApiError('malformed', 0, null, '삭제 확인 입력이 올바르지 않아 요청을 보내지 않았습니다.');
  }
  const body = new Blob([JSON.stringify({ confirm_phrase: phrase, acknowledged: true })]);
  const r = await api.postBinary('/backups/reset', body, {
    'Content-Type': 'application/json', 'X-Ledger-Reset-Confirm': 'DELETE-LEDGER', 'X-Ledger-Reset-Token': token,
  });
  if (!isObj(r) || r.status !== 'cleared') throw malformed('삭제');
  const { tables, total } = readTables(r.tables, '삭제');
  if (r.total_rows !== total || total === 0) throw malformed('삭제');
  if (typeof r.post_commit_verified !== 'boolean' || typeof r.cleanup_error !== 'boolean') throw malformed('삭제');
  return {
    status: 'cleared', tables, total_rows: total, message: typeof r.message === 'string' ? r.message : '',
    post_commit_verified: r.post_commit_verified, cleanup_error: r.cleanup_error,
  };
};

// 미연결 거래 확인(읽기 전용)과 사용자가 확인한 거래만 예산에 연결(원장은 쓰지 않음).
export const getUsageRecovery = (periodId: number, offset = 0, limit = 100) =>
  api.get<ApiUsageRecoveryList>(`/budget-periods/${periodId}/usage-recovery?offset=${offset}&limit=${limit}`);
export const applyUsageRecovery = (periodId: number, items: { transaction_id: number; amount: number }[], requestKey?: string) =>
  api.post<ApiUsageRecoveryResult>(`/budget-periods/${periodId}/usage-recovery`, { items, request_key: requestKey });



import type { ApiReconciliation, ApiReconciliationPreview, ReconciliationCreate, ReconciliationPreviewRequest } from './types';

export async function getReconciliations(
  accountId: number,
  opts?: { limit?: number; before_id?: number; request_key?: string },
): Promise<ApiReconciliation[]> {
  const p = new URLSearchParams();
  if (opts?.limit != null) p.set('limit', String(opts.limit));
  if (opts?.before_id != null) p.set('before_id', String(opts.before_id));
  if (opts?.request_key != null) p.set('request_key', opts.request_key);
  const qs = p.toString();
  return api.get<ApiReconciliation[]>(`/accounts/${accountId}/reconciliations${qs ? `?${qs}` : ''}`);
}

export async function previewReconciliation(
  accountId: number,
  body: ReconciliationPreviewRequest,
): Promise<ApiReconciliationPreview> {
  return api.post<ApiReconciliationPreview>(`/accounts/${accountId}/reconciliations/preview`, body);
}

export async function createReconciliation(
  accountId: number,
  body: ReconciliationCreate,
): Promise<ApiReconciliation> {
  return api.post<ApiReconciliation>(`/accounts/${accountId}/reconciliations`, body);
}
