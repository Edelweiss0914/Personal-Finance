import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
vi.mock('../api',()=>({getAccounts:vi.fn(),createAccount:vi.fn(),updateAccount:vi.fn()}));
import * as api from '../api';
import { AccountsManager } from '../components/manage/AccountsManager';
const m=api as unknown as Record<string,ReturnType<typeof vi.fn>>;
const account={id:1,name:'synthetic baseline',kind:'checking',opening_date:'2026-01-01',opening_balance:10000,balance:10500,active:true,note:null,include_in_spendable:true,created_at:'',reconciliation_adjustment_total:500,has_reconciliation_adjustments:true};
beforeAll(()=>{
 (globalThis as unknown as {ResizeObserver:unknown}).ResizeObserver=class {observe(){} unobserve(){} disconnect(){}};
 Object.defineProperty(window,'matchMedia',{writable:true,value:(q:string)=>({matches:false,media:q,onchange:null,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){},dispatchEvent:()=>false})});
});
beforeEach(()=>{vi.resetAllMocks();m.getAccounts.mockResolvedValue([account]);});
afterEach(cleanup);
it('shows server balance and adjustment separately without adding it again or exposing write controls',async()=>{
 render(<AccountsManager/>);
 const row=(await screen.findByText(account.name)).closest('tr')!;
 expect(within(row).getByText('10,500원')).toBeTruthy();
 expect(within(row).getByText('500원')).toBeTruthy();
 expect(within(row).queryByText('11,000원')).toBeNull();
 expect(screen.queryByRole('button',{name:/조정 적용|대조 저장|조정 취소/})).toBeNull();
 expect(m.updateAccount).not.toHaveBeenCalled();
});
it.each([true,false])('opening balance protection follows history flag %s',async(flag)=>{
 m.getAccounts.mockResolvedValue([{...account,has_reconciliation_adjustments:flag}]);
 render(<AccountsManager/>);
 const row=(await screen.findByText(account.name)).closest('tr')!;
 fireEvent.click(within(row).getByRole('button',{name:'편집'}));
 const dialog=await screen.findByRole('dialog');
 const input=within(dialog).getByRole('spinbutton') as HTMLInputElement;
 expect(input.disabled).toBe(flag);
 expect(input.value).toBe('10000');
 expect(m.updateAccount).not.toHaveBeenCalled();
});
