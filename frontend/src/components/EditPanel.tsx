import { Alert, Collapse, Input, Table } from 'antd';
import type { FinancialState, Account } from '../types/finance';

interface Props {
  state: FinancialState;
  onChange: (next: FinancialState) => void;
}

export function EditPanel({ state, onChange }: Props) {
  function updateBalance(accountId: string, raw: string) {
    const trimmed = raw.trim();
    const balance = trimmed === '' || trimmed === '?' ? null : parseInt(trimmed.replace(/,/g, ''), 10);
    const nextAccounts: Account[] = state.accounts.map(a =>
      a.id === accountId
        ? { ...a, balance: isNaN(balance as number) ? null : balance, status: 'known' as const }
        : a
    );
    onChange({ ...state, accounts: nextAccounts });
  }

  const columns = [
    { title: '계좌', dataIndex: 'name', key: 'name' },
    {
      title: '현재 잔액',
      dataIndex: 'balance',
      key: 'balance',
      align: 'right' as const,
      render: (v: number | null) =>
        v === null
          ? <span style={{ color: '#d97706' }}>미확인</span>
          : <span style={{ fontVariantNumeric: 'tabular-nums' }}>{v.toLocaleString('ko-KR') + '원'}</span>,
    },
    {
      title: '새 잔액 입력',
      key: 'input',
      render: (_: unknown, record: { id: string; balance: number | null }) => (
        <Input
          size="small"
          style={{ width: 150 }}
          placeholder="금액 (빈칸=미확인)"
          defaultValue={record.balance === null ? '' : String(record.balance)}
          onChange={e => updateBalance(record.id, e.target.value)}
        />
      ),
    },
  ];

  const dataSource = state.accounts.map(acc => ({
    key: acc.id,
    id: acc.id,
    name: acc.name,
    balance: acc.balance,
  }));

  return (
    <Collapse
      style={{ marginTop: 20 }}
      items={[
        {
          key: 'edit',
          label: '계좌 잔액 편집 (메모리 내 — 재시작 시 초기화)',
          children: (
            <div>
              <Alert
                type="info"
                showIcon={false}
                message="잔액을 직접 입력하면 계산이 즉시 갱신됩니다. 빈칸 또는 ?를 입력하면 미확인(unknown)으로 처리됩니다."
                style={{ marginBottom: 16, fontSize: 12 }}
              />
              <Table
                size="small"
                pagination={false}
                dataSource={dataSource}
                columns={columns}
              />
            </div>
          ),
        },
      ]}
    />
  );
}
