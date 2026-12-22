import { useState } from 'react';
import { Collapse, Tabs } from 'antd';
import { AccountsManager } from './manage/AccountsManager';
import { TransactionsManager } from './manage/TransactionsManager';
import { CategoriesManager } from './manage/CategoriesManager';
import { PurposeFundsManager } from './manage/PurposeFundsManager';
import { BudgetPeriodsManager } from './manage/BudgetPeriodsManager';
import { IngestionManager } from './manage/IngestionManager';
import { CardsManager } from './manage/CardsManager';
import { SubscriptionsManager } from './manage/SubscriptionsManager';
import { PurchaseGoalsManager } from './manage/PurchaseGoalsManager';
import { BackupsManager } from './manage/BackupsManager';

interface Props {
  onChanged?: () => void | Promise<unknown>;
}

export function ManagePanel({ onChanged }: Props) {
  const [catVersion, setCatVersion] = useState(0);
  // 백업 복원 또는 전체 장부 삭제가 확정되면 올린다. 이미 열려 있던 관리 화면을 key로 다시 만들어 새로 조회하게 한다(백업 탭은 제외).
  const [restoreVersion, setRestoreVersion] = useState(0);
  const rk = (name: string) => `${name}-${restoreVersion}`;
  const tabs = [
    { key: 'accounts',      label: '계좌',     children: <AccountsManager key={rk('accounts')} onChanged={onChanged} /> },
    { key: 'transactions',  label: '거래',     children: <TransactionsManager key={rk('transactions')} onChanged={onChanged} /> },
    { key: 'categories',    label: '카테고리', children: <CategoriesManager key={rk('categories')} onChanged={() => { setCatVersion(v => v + 1); onChanged?.(); }} /> },
    { key: 'purpose-funds', label: '목적자금', children: <PurposeFundsManager key={rk('purpose-funds')} onChanged={onChanged} /> },
    { key: 'budgets',       label: '예산 기간', children: <BudgetPeriodsManager key={`${catVersion}-${restoreVersion}`} onChanged={onChanged} /> },
    { key: 'ingestion',     label: '알림 수신',  children: <IngestionManager key={rk('ingestion')} onChanged={onChanged} /> },
    { key: 'cards',         label: '카드',       children: <CardsManager key={rk('cards')} onChanged={onChanged} /> },
    { key: 'subscriptions', label: '구독',       children: <SubscriptionsManager key={rk('subscriptions')} onChanged={onChanged} /> },
    { key: 'purchase-goals',label: '구매 목표',  children: <PurchaseGoalsManager key={rk('purchase-goals')} onChanged={onChanged} /> },
    { key: 'backups',       label: '백업·복원',  children: <BackupsManager
      onRestored={() => { setRestoreVersion(v => v + 1); return onChanged?.(); }}
      onLedgerReset={() => { setRestoreVersion(v => v + 1); return onChanged?.(); }}
    /> },
  ];

  return (
    <Collapse
      style={{ marginTop: 20 }}
      items={[{
        key: 'manage',
        label: '데이터 관리',
        children: <Tabs size="small" items={tabs} />,
      }]}
    />
  );
}
