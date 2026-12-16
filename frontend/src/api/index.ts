import { api } from './client';
import type {
  ApiAccount, ApiCategory, ApiTransaction, ApiBudgetPeriod,
  ApiPurposeFund, ApiObligation, ApiDashboard,
  AccountCreate, TransactionCreate, PurposeFundCreate,
  ObligationCreate, CategoryCreate, ApiIngestionEvent,
  ApiCard, ApiSubscription, ApiPurchaseGoal,
  CardCreate, SubscriptionCreate, PurchaseGoalCreate,
} from './types';

// Accounts
export const getAccounts = () => api.get<ApiAccount[]>('/accounts');
export const createAccount = (body: AccountCreate) => api.post<ApiAccount>('/accounts', body);
export const updateAccount = (id: number, body: Partial<{ name: string; active: boolean; note: string; opening_balance: number }>) =>
  api.patch<ApiAccount>(`/accounts/${id}`, body);

// Categories
export const getCategories = (kind?: string) =>
  api.get<ApiCategory[]>(kind ? `/categories?kind=${kind}` : '/categories');
export const createCategory = (body: CategoryCreate) => api.post<ApiCategory>('/categories', body);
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
export const updateTransaction = (id: number, body: { merchant?: string; memo?: string; category_id?: number }) =>
  api.patch<ApiTransaction>(`/transactions/${id}`, body);
export const deleteTransaction = (id: number) => api.delete(`/transactions/${id}`);
export const reverseTransaction = (id: number, body: { kind: string; occurred_on: string; memo?: string }) =>
  api.post<ApiTransaction>(`/transactions/${id}/reverse`, body);

// Budget periods
export const getBudgetPeriods = () => api.get<ApiBudgetPeriod[]>('/budget-periods');
export const getCurrentBudgetPeriod = async (): Promise<ApiBudgetPeriod | null> => {
  const periods = await getBudgetPeriods();
  const open = periods.find(p => p.status === 'open');
  if (open) return open;
  // No open period — return most recent pending, or null
  const pending = periods.filter(p => p.status === 'pending');
  return pending.length > 0 ? pending[pending.length - 1] : null;
};
export const deleteBudgetPeriod = (id: number) => api.delete(`/budget-periods/${id}`);
export const closeBudgetPeriod = (id: number) => api.post<ApiBudgetPeriod>(`/budget-periods/${id}/close`, {});
export const createBudgetPeriod = (body: {
  start_date: string;
  end_date: string;
  allocations?: { category_id: number; allocated: number; protection_policy?: string }[];
}) => api.post<ApiBudgetPeriod>('/budget-periods', body);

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

// Subscriptions
export const getSubscriptions = () => api.get<ApiSubscription[]>('/subscriptions');
export const createSubscription = (body: SubscriptionCreate) => api.post<ApiSubscription>('/subscriptions', body);
export const updateSubscription = (id: number, body: Partial<{ expected_amount: number; next_due: string; active: boolean; note: string }>) =>
  api.patch<ApiSubscription>(`/subscriptions/${id}`, body);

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
