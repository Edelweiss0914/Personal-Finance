import { api } from './client';
import type {
  ApiAccount, ApiCategory, ApiTransaction, ApiBudgetPeriod,
  ApiPurposeFund, ApiObligation, ApiDashboard,
  AccountCreate, TransactionCreate, PurposeFundCreate,
  ObligationCreate, CategoryCreate, ApiIngestionEvent,
  ApiCard, ApiSubscription, ApiPurchaseGoal,
  CardCreate, SubscriptionCreate, PurchaseGoalCreate,
  ApiCardStatement, ApiStatementCandidates, StatementCreate, StatementPaymentBody,
  RolloverBody, RolloverResult,
  ApiPaymentPlan, ApiPaymentPlanList, PaymentPlanCreate, PaymentPlanUpdate, PaymentPlanLinkBody,
  ApiCorrectionEvent, ApiCorrectionOperation, ApiRecheckResult, CorrectionQuery, UsageLinkParams, UsageLinkResult,
  TransactionUpdateBody, AccountUpdate, CategoryUpdate,
} from './types';

// Accounts
export const getAccounts = () => api.get<ApiAccount[]>('/accounts');
export const createAccount = (body: AccountCreate) => api.post<ApiAccount>('/accounts', body);
export const updateAccount = (id: number, body: AccountUpdate) =>
  api.patch<ApiAccount>(`/accounts/${id}`, body);

// Categories
export const getCategories = (kind?: string) =>
  api.get<ApiCategory[]>(kind ? `/categories?kind=${kind}` : '/categories');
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
  for (let page = 0; page < maxPages; page++) {
    const rows = await getTransactions({ limit: pageSize, offset: page * pageSize });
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
  const open = periods.filter(p => p.status === 'open');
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
export const updateObligation = (id: number, body: Partial<{ description: string; remaining_amount: number; due_date: string; settled: boolean }>) =>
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
export const getCards = () => api.get<ApiCard[]>('/cards');
export const createCard = (body: CardCreate) => api.post<ApiCard>('/cards', body);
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
export const updateSubscription = (id: number, body: Partial<{ expected_amount: number; next_due: string; active: boolean; note: string }>) =>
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
export const updatePurchaseGoal = (id: number, body: Partial<{ name: string; price: number; priority: number; target_date: string; note: string; status: string }>) =>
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
export const ignoreIngestionEvent = (id: number) =>
  api.patch<ApiIngestionEvent>(`/ingestion/notifications/${id}/ignore`, {});
