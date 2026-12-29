const testEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
import { afterEach, describe, expect, it } from 'vitest';
import { koreaDateKey } from '../logic/businessDate';
import { todayExpense } from '../logic/calculations';
import type { Transaction } from '../types/finance';

const savedTz = testEnv.TZ;
afterEach(() => { if (savedTz === undefined) delete testEnv.TZ; else testEnv.TZ = savedTz; });
const boundaries = [
  ['2026-12-29T14:59:59Z', '2026-12-29'],
  ['2026-12-29T15:00:00Z', '2026-12-30'],
  ['2026-12-29T15:30:00Z', '2026-12-30'],
  ['2026-12-29T23:59:59Z', '2026-12-30'],
  ['2026-12-30T00:00:00Z', '2026-12-30'],
  ['2026-12-31T15:00:00Z', '2027-01-01'],
  ['2028-02-28T15:00:00Z', '2028-02-29'],
  ['2028-02-29T15:00:00Z', '2028-03-01'],
  ['2027-02-28T15:00:00Z', '2027-03-01'],
];
for (const tz of ['UTC', 'Asia/Seoul', 'America/Los_Angeles']) {
  describe(`Korea business date with host ${tz}`, () => {
    it.each(boundaries)('%s maps to %s', (instant, expected) => {
      testEnv.TZ = tz;
      expect(koreaDateKey(new Date(instant))).toBe(expected);
    });
    it('compares date-only transactions against the Korea reference day', () => {
      testEnv.TZ = tz;
      const tx = (id: string, day: string, amount: number): Transaction => ({ id, date: new Date(day), amount, type: 'expense', category: 'test', accountId: '1' });
      const rows = [tx('1', '2026-12-29', 100), {...tx('2', '2026-12-30', 200), netAmount: 150}, tx('3', '2026-12-31', 300),
        {...tx('4', '2026-12-30', 50), isRefundRow: true}, {...tx('5', '2026-12-30', 400), type: 'card_payment' as const}, tx('6', 'invalid', 900)];
      expect(todayExpense(rows, new Date('2026-12-29T14:59:59Z'))).toBe(100);
      expect(todayExpense(rows, new Date('2026-12-29T15:00:00Z'))).toBe(150);
      expect(todayExpense(rows, new Date('invalid'))).toBe(0);
    });
  });
}
it('rejects invalid reference dates', () => { expect(koreaDateKey(new Date('invalid'))).toBe(''); });
