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

interface Props {
  onChanged?: () => void;
}

export function ManagePanel({ onChanged }: Props) {
  const [catVersion, setCatVersion] = useState(0);
  const tabs = [
    { key: 'accounts',      label: '계좌',     children: <AccountsManager onChanged={onChanged} /> },
    { key: 'transactions',  label: '거래',     children: <TransactionsManager onChanged={onChanged} /> },
    { key: 'categories',    label: '카테고리', children: <CategoriesManager onChanged={() => { setCatVersion(v => v + 1); onChanged?.(); }} /> },
    { key: 'purpose-funds', label: '목적자금', children: <PurposeFundsManager onChanged={onChanged} /> },
    { key: 'budgets',       label: '예산 기간', children: <BudgetPeriodsManager key={catVersion} onChanged={onChanged} /> },
    { key: 'ingestion',     label: '알림 수신',  children: <IngestionManager onChanged={onChanged} /> },
    { key: 'cards',         label: '카드',       children: <CardsManager onChanged={onChanged} /> },
    { key: 'subscriptions', label: '구독',       children: <SubscriptionsManager onChanged={onChanged} /> },
    { key: 'purchase-goals',label: '구매 목표',  children: <PurchaseGoalsManager onChanged={onChanged} /> },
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
