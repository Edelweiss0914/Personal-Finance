import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
vi.mock('../api', () => ({ getAccounts:vi.fn(), getCategories:vi.fn(),getAllTransactions:vi.fn(),getBudgetPeriodContext:vi.fn(),getPurposeFunds:vi.fn(),getObligations:vi.fn(),getCards:vi.fn(),getCardStatements:vi.fn(),getPaymentPlans:vi.fn(),getBudgetCorrections:vi.fn() }));
import * as api from '../api';
import { useFinancialData } from '../hooks/useFinancialData';
const m = api as unknown as Record<string,ReturnType<typeof vi.fn>>;
const account = (balance:number) => ({id:1,name:'synthetic',kind:'checking',active:true,balance,opening_balance:balance,opening_date:'2027-01-01',include_in_spendable:true});
beforeEach(() => {
  vi.useFakeTimers();vi.setSystemTime(new Date('2027-01-01T14:59:59Z'));
  Object.values(m).forEach(f=>f.mockReset());
  for(const key of Object.keys(m))m[key].mockResolvedValue([]);
  m.getAccounts.mockResolvedValue([account(100)]);
  m.getBudgetPeriodContext.mockResolvedValue({period:null,periods:[]});
  m.getPaymentPlans.mockResolvedValue({items:[],as_of:'2027-01-01'});
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
  vi.spyOn(navigator,'onLine','get').mockReturnValue(true);
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.useRealTimers();});
const settle = async()=>{await act(async()=>{});};
describe('financial freshness',()=>{
  it('records successful core fetch time and retains it on failure',async()=>{
    const v=renderHook(()=>useFinancialData());await settle();
    const first=v.result.current.lastUpdated?.getTime();expect(first).toBe(Date.now());
    vi.setSystemTime(new Date('2027-01-01T15:00:01Z'));
    m.getAccounts.mockRejectedValueOnce(new Error('synthetic failure'));
    await act(async()=>{await v.result.current.reload();});
    expect(v.result.current.lastUpdated?.getTime()).toBe(first);
    expect(v.result.current.state.coreLoad).toBe('failed');
    await act(async()=>{await v.result.current.reload();});
    expect(v.result.current.lastUpdated?.getTime()).toBe(Date.now());
  });
  it('coalesces focus/visibility/online while a fetch is pending',async()=>{
    const v=renderHook(()=>useFinancialData());await settle();
    let release!:(value:unknown)=>void;
    m.getAccounts.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    await act(async()=>{
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    expect(m.getAccounts).toHaveBeenCalledTimes(2);
    await act(async()=>release([account(200)]));await settle();
    expect(v.result.current.state.accounts[0].balance).toBe(200);
  });
  it('skips hidden/offline auto requests and reloads when visible/online',async()=>{
    renderHook(()=>useFinancialData());await settle();
    vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');
    await act(async()=>window.dispatchEvent(new Event('focus')));
    expect(m.getAccounts).toHaveBeenCalledTimes(1);
    vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
    vi.spyOn(navigator,'onLine','get').mockReturnValue(false);
    await act(async()=>document.dispatchEvent(new Event('visibilitychange')));
    expect(m.getAccounts).toHaveBeenCalledTimes(1);
    vi.spyOn(navigator,'onLine','get').mockReturnValue(true);
    await act(async()=>window.dispatchEvent(new Event('online')));await settle();
    expect(m.getAccounts).toHaveBeenCalledTimes(2);
  });
  it('refreshes at Korea midnight, rearms once and cleans up on unmount',async()=>{
    const v=renderHook(()=>useFinancialData());await settle();
    await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
    expect(m.getAccounts).toHaveBeenCalledTimes(2);
    expect(v.result.current.state.referenceDate.toISOString()).toBe('2027-01-01T15:00:00.000Z');
    await act(async()=>{await vi.advanceTimersByTimeAsync(86400000);});
    expect(m.getAccounts).toHaveBeenCalledTimes(3);
    v.unmount();
    await act(async()=>{window.dispatchEvent(new Event('focus'));window.dispatchEvent(new Event('online'));await vi.advanceTimersByTimeAsync(86400000);});
    expect(m.getAccounts).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('an older manual reload cannot overwrite a newer result or timestamp',async()=>{
    const v=renderHook(()=>useFinancialData());await settle();
    let release!:(value:unknown)=>void;
    m.getAccounts.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    let older!:Promise<unknown>;
    await act(async()=>{older=v.result.current.reload();});
    m.getAccounts.mockResolvedValueOnce([account(300)]);
    await act(async()=>{await v.result.current.reload();});
    const stamp=v.result.current.lastUpdated;
    await act(async()=>{release([account(200)]);await older;});
    expect(v.result.current.state.accounts[0].balance).toBe(300);
    expect(v.result.current.lastUpdated).toBe(stamp);
  });
});

it('auto refresh remains active after StrictMode setup/cleanup replay',async()=>{
  const v=renderHook(()=>useFinancialData(), {wrapper:StrictMode});await settle();
  expect(v.result.current.loading).toBe(false);
  const count=m.getAccounts.mock.calls.length;
  await act(async()=>window.dispatchEvent(new Event('focus')));await settle();
  expect(m.getAccounts).toHaveBeenCalledTimes(count+1);
  expect(v.result.current.lastUpdated).not.toBeNull();
});

it('a midnight crossing during a pending fetch queues exactly one catch-up',async()=>{
  let release!:(value:unknown)=>void;
  m.getAccounts.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
  renderHook(()=>useFinancialData());await settle();
  await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
  expect(m.getAccounts).toHaveBeenCalledTimes(1);
  await act(async()=>release([account(100)]));await settle();
  expect(m.getAccounts).toHaveBeenCalledTimes(2);
});

it('a hidden midnight catch-up is consumed by the next visible refresh',async()=>{
  let release!:(value:unknown)=>void;
  m.getAccounts.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
  renderHook(()=>useFinancialData());await settle();
  await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
  vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');
  await act(async()=>release([account(100)]));await settle();
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
  await act(async()=>window.dispatchEvent(new Event('focus')));await settle();
  expect(m.getAccounts).toHaveBeenCalledTimes(2);
});
