import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
vi.mock('../api',()=>({getAccounts:vi.fn(),createAccount:vi.fn(),updateAccount:vi.fn()}));
import * as api from '../api';
import { AccountsManager } from '../components/manage/AccountsManager';
const m=api as unknown as Record<string,ReturnType<typeof vi.fn>>;
const active={id:1,name:'Active synthetic',kind:'checking',opening_date:'2026-12-01',opening_balance:10000,balance:9000,active:true,note:null,include_in_spendable:true,created_at:''};
const archived={...active,id:2,name:'Archived synthetic',active:false};
beforeAll(()=>{
  (globalThis as unknown as {ResizeObserver:unknown}).ResizeObserver=class {observe(){} unobserve(){} disconnect(){}};
  Object.defineProperty(window,'matchMedia',{writable:true,value:(q:string)=>({matches:false,media:q,onchange:null,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){},dispatchEvent:()=>false})});
});
beforeEach(()=>{vi.resetAllMocks();m.getAccounts.mockImplementation((opts?:{includeInactive?:boolean})=>Promise.resolve(opts?.includeInactive?[active,archived]:[active]));});
afterEach(()=>{cleanup();vi.restoreAllMocks();});
async function showArchived(){
  await screen.findByText(active.name);
  fireEvent.click(screen.getByRole('checkbox',{name:'보관 계좌 포함'}));
  return (await screen.findByText(archived.name)).closest('tr') as HTMLElement;
}
async function confirmReactivate(row:HTMLElement){
  fireEvent.click(within(row).getByRole('button',{name:'재활성화'}));
  await screen.findByText(/저장된 자유 사용 가능액 포함 설정/);
  const buttons=screen.getAllByRole('button',{name:'재활성화'});
  return buttons[buttons.length-1];
}
describe('archived accounts',()=>{
  it('fetches archives only on opt-in and offers no historical edit on archived rows',async()=>{
    render(<AccountsManager/>);await screen.findByText(active.name);
    expect(m.getAccounts.mock.calls[0][0]).toBeUndefined();
    expect(screen.queryByText(archived.name)).toBeNull();
    const row=await showArchived();
    expect(m.getAccounts).toHaveBeenLastCalledWith({includeInactive:true});
    expect(within(row).getByText('보관')).toBeTruthy();
    expect(within(row).queryByRole('button',{name:'편집'})).toBeNull();
  });
  it('confirmed reactivation patches only active, refreshes both views and preserves displayed balance',async()=>{
    const changed=vi.fn();m.updateAccount.mockImplementation(async()=>{
      m.getAccounts.mockResolvedValue([active,{...archived,active:true}]);return {...archived,active:true};
    });
    render(<AccountsManager onChanged={changed}/>);const row=await showArchived();
    const confirm=await confirmReactivate(row);expect(m.updateAccount).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(()=>expect(changed).toHaveBeenCalledTimes(1));
    expect(m.updateAccount).toHaveBeenCalledExactlyOnceWith(2,{active:true});
    const updated=(await screen.findByText(archived.name)).closest('tr')!;
    expect(within(updated).getByText('활성')).toBeTruthy();
    expect(within(updated).getByText('9,000원')).toBeTruthy();
  });
  it('write failure keeps the archived row and does not pretend it is active',async()=>{
    m.updateAccount.mockRejectedValue(new Error('synthetic failure'));
    render(<AccountsManager/>);const row=await showArchived();fireEvent.click(await confirmReactivate(row));
    await screen.findByText(/재활성화하지 못했습니다/);
    expect(within(row).getByText('보관')).toBeTruthy();
    expect(m.getAccounts).toHaveBeenCalledTimes(2);
  });
  it('reload retry after reactivation never repeats the mutation',async()=>{
    m.updateAccount.mockResolvedValue({...archived,active:true});
    render(<AccountsManager/>);const row=await showArchived();const confirm=await confirmReactivate(row);
    m.getAccounts.mockRejectedValueOnce(new Error('read failure'));fireEvent.click(confirm);
    fireEvent.click(await screen.findByRole('button',{name:'다시 불러오기'}));
    await waitFor(()=>expect(m.getAccounts).toHaveBeenCalledTimes(4));
    expect(m.updateAccount).toHaveBeenCalledTimes(1);
  });
  it('a late archive response cannot replace the active-only view',async()=>{
    render(<AccountsManager/>);await screen.findByText(active.name);
    let release!:(value:unknown)=>void;m.getAccounts.mockReturnValueOnce(new Promise(r=>{release=r;}));
    const checkbox=screen.getByRole('checkbox',{name:'보관 계좌 포함'});fireEvent.click(checkbox);fireEvent.click(checkbox);
    await waitFor(()=>expect(m.getAccounts).toHaveBeenCalledTimes(3));
    await act(async()=>release([active,archived]));
    expect(screen.queryByText(archived.name)).toBeNull();
  });
  it('API helper retains the original endpoint unless archives are explicitly requested',async()=>{
    const actual=await vi.importActual<typeof import('../api')>('../api');
    const {api:transport}=await import('../api/client');const get=vi.spyOn(transport,'get').mockResolvedValue([]);
    await actual.getAccounts();await actual.getAccounts({includeInactive:false});await actual.getAccounts({includeInactive:true});
    expect(get.mock.calls.map(c=>c[0])).toEqual(['/accounts','/accounts','/accounts?include_inactive=true']);
  });
});
