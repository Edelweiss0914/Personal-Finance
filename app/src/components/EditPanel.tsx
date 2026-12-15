import { useState } from 'react';
import type { FinancialState, Account } from '../types/finance';

interface Props {
  state: FinancialState;
  onChange: (next: FinancialState) => void;
}

export function EditPanel({ state, onChange }: Props) {
  const [open, setOpen] = useState(false);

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

  return (
    <div className="edit-panel">
      <button className="toggle-btn" onClick={() => setOpen(o => !o)}>
        {open ? '▲ 편집 패널 닫기' : '▼ 계좌 잔액 편집 (메모리 내 — 재시작 시 초기화)'}
      </button>

      {open && (
        <div className="edit-body">
          <p className="edit-note">
            잔액을 직접 입력하면 계산이 즉시 갱신됩니다.
            빈칸 또는 <code>?</code>를 입력하면 미확인으로 처리됩니다.
          </p>
          <table className="data-table">
            <thead>
              <tr>
                <th>계좌</th>
                <th>현재 잔액</th>
                <th>새 잔액 입력</th>
              </tr>
            </thead>
            <tbody>
              {state.accounts.map(acc => (
                <tr key={acc.id}>
                  <td>{acc.name}</td>
                  <td className="num">
                    {acc.balance === null
                      ? <span className="unknown">미확인</span>
                      : acc.balance.toLocaleString('ko-KR') + '원'}
                  </td>
                  <td>
                    <input
                      type="text"
                      className="balance-input"
                      placeholder="금액 (빈칸=미확인)"
                      defaultValue={acc.balance === null ? '' : String(acc.balance)}
                      onChange={e => updateBalance(acc.id, e.target.value)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
