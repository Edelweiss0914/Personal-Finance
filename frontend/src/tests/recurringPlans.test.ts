import { describe, expect, it } from 'vitest';
import type { ApiSubscription } from '../api/types';
import { recurringPlanDates } from '../logic/recurringPlans';

type Schedule = Pick<ApiSubscription, 'recurrence' | 'next_due' | 'payment_day'>;
const monthly: Schedule = { recurrence: 'monthly', next_due: '2027-01-31', payment_day: null };

describe('recurringPlanDates calendar contract', () => {
  it.each<[string, Schedule, string, number, string[]]>([
    ['month 31 clamps then rebounds', monthly, '2027-01-01', 4, ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']],
    ['configured day survives leap February', { ...monthly, next_due: '2028-01-15', payment_day: 31 }, '2028-01-01', 3, ['2028-01-31', '2028-02-29', '2028-03-31']],
    ['configured day cannot precede anchor', { ...monthly, next_due: '2027-01-20', payment_day: 10 }, '2027-01-01', 2, ['2027-02-10', '2027-03-10']],
    ['anchor remains inclusive', monthly, '2027-01-31', 1, ['2027-01-31']],
    ['past monthly anchor is offset', monthly, '2029-02-01', 2, ['2029-02-28', '2029-03-31']],
    ['monthly year boundary', { ...monthly, next_due: '2027-12-31' }, '2027-12-31', 2, ['2027-12-31', '2028-01-31']],
    ['yearly leap date rebounds', { ...monthly, recurrence: 'yearly', next_due: '2028-02-29' }, '2028-02-29', 5, ['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']],
    ['past yearly anchor preserves leap date', { ...monthly, recurrence: 'yearly', next_due: '2028-02-29' }, '2031-03-01', 2, ['2032-02-29', '2033-02-28']],
    ['century is not always leap', { ...monthly, recurrence: 'yearly', next_due: '2096-02-29' }, '2100-01-01', 1, ['2100-02-28']],
    ['weekly crosses year', { ...monthly, recurrence: 'weekly', next_due: '2027-12-29' }, '2027-01-01', 3, ['2027-12-29', '2028-01-05', '2028-01-12']],
    ['weekly crosses leap day', { ...monthly, recurrence: 'weekly', next_due: '2028-02-23' }, '2028-02-24', 2, ['2028-03-01', '2028-03-08']],
    ['past weekly anchor retains weekday', { ...monthly, recurrence: 'weekly', next_due: '2027-01-01' }, '2027-01-17', 2, ['2027-01-22', '2027-01-29']],
    ['year one is not remapped to 1901', { ...monthly, next_due: '0001-01-31' }, '0001-01-01', 3, ['0001-01-31', '0001-02-28', '0001-03-31']],
  ])('%s', (_name, schedule, from, count, expected) => {
    expect(recurringPlanDates(schedule, from, count)).toEqual(expected);
  });

  it('allows the maximum preview count without mutating the subscription', () => {
    const schedule = Object.freeze({ ...monthly });
    const dates = recurringPlanDates(schedule, '2027-01-01', 12);
    expect(dates).toHaveLength(12);
    expect(dates[11]).toBe('2027-12-31');
    expect(schedule).toEqual(monthly);
  });

  it.each<[string, Partial<Schedule>, string, number]>([
    ['impossible anchor', { next_due: '2027-02-29' }, '2027-01-01', 3],
    ['missing anchor', { next_due: null }, '2027-01-01', 3],
    ['noncanonical anchor', { next_due: '2027-1-31' }, '2027-01-01', 3],
    ['year zero', { next_due: '0000-01-01' }, '2027-01-01', 3],
    ['impossible from date', {}, '2027-04-31', 3],
    ['noncanonical from date', {}, '2027-1-01', 3],
    ['unsupported recurrence', { recurrence: 'daily' }, '2027-01-01', 3],
    ['zero day', { payment_day: 0 }, '2027-01-01', 3],
    ['day above 31', { payment_day: 32 }, '2027-01-01', 3],
    ['fractional day', { payment_day: 1.5 }, '2027-01-01', 3],
    ['zero count', {}, '2027-01-01', 0],
    ['excessive count', {}, '2027-01-01', 13],
    ['fractional count', {}, '2027-01-01', 1.5],
    ['NaN count', {}, '2027-01-01', Number.NaN],
    ['infinite count', {}, '2027-01-01', Number.POSITIVE_INFINITY],
    ['result beyond supported year range', { next_due: '9999-12-31' }, '9999-12-31', 2],
  ])('rejects %s', (_name, overrides, from, count) => {
    expect(() => recurringPlanDates({ ...monthly, ...overrides }, from, count)).toThrow();
  });
});
