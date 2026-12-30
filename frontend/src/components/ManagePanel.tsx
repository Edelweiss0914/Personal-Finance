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
import { ObligationsManager } from './manage/ObligationsManager';

interface Props {
  onChanged?: () => void | Promise<unknown>;
}

export function ManagePanel({ onChanged }: Props) {
  const [catVersion, setCatVersion] = useState(0);
  // 백업 복원 또는 전체 장부 삭제가 확정되면 올린다. 이미 열려 있던 관리 화면을 key로 다시 만들어 새로 조회하게 한다(백업 탭은 제외).
  const [restoreVersion, setRestoreVersion] = useState(0);
  const rk = (name: string) => `${name}-${restoreVersion}`;
  // 이미 열려 있는 예산 탭이 거래·분류 변경 뒤 스스로 다시 읽도록 하는 신호(탭을 다시 만들지 않아 입력 중 창이 사라지지 않는다).
  const [budgetRefresh, setBudgetRefresh] = useState(0);
  const bump = (cb?: () => void | Promise<unknown>) => () => { setBudgetRefresh(v => v + 1); return cb?.(); };
  const tabs = [
    { key: 'accounts',      label: '계좌',     children: <AccountsManager key={rk('accounts')} onChanged={onChanged} /> },
    { key: 'transactions',  label: '거래',     children: <TransactionsManager key={`transactions-${catVersion}-${restoreVersion}`} onChanged={bump(onChanged)} /> },
    { key: 'categories',    label: '카테고리', children: <CategoriesManager key={rk('categories')} onChanged={() => { setCatVersion(v => v + 1); setBudgetRefresh(v => v + 1); onChanged?.(); }} /> },
    { key: 'purpose-funds', label: '목적자금', children: <PurposeFundsManager key={rk('purpose-funds')} onChanged={onChanged} /> },
    { key: 'budgets',       label: '예산 기간', children: <BudgetPeriodsManager key={`budgets-${restoreVersion}`} refreshSignal={budgetRefresh} onChanged={onChanged} /> },
    { key: 'ingestion',     label: '알림 수신',  children: <IngestionManager key={rk('ingestion')} onChanged={bump(onChanged)} /> },
    { key: 'cards',         label: '카드',       children: <CardsManager key={rk('cards')} onChanged={onChanged} /> },
    { key: 'subscriptions', label: '구독',       children: <SubscriptionsManager key={rk('subscriptions')} onChanged={onChanged} /> },
    { key: 'purchase-goals',label: '구매 목표',  children: <PurchaseGoalsManager key={rk('purchase-goals')} onChanged={onChanged} /> },
    { key: 'obligations',   label: '의무',       children: <ObligationsManager key={rk('obligations')} onChanged={onChanged} /> },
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
