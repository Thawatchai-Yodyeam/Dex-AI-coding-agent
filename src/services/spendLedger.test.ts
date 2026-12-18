import { afterEach, describe, expect, it, vi } from 'vitest';
import { addToLedger, localDateKey, recordSpendThb, resetSpendForTests, subscribeSpend, todaySpendThb } from './spendLedger';

describe('localDateKey', () => {
  it('uses the local calendar date', () => {
    expect(localDateKey(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(localDateKey(new Date(2026, 11, 31, 0, 1))).toBe('2026-12-31');
  });
});

describe('addToLedger', () => {
  it('adds to the day and ignores non-positive amounts', () => {
    let ledger = addToLedger({}, '2026-12-01', 1.5);
    ledger = addToLedger(ledger, '2026-12-01', 2);
    ledger = addToLedger(ledger, '2026-12-01', -5);
    ledger = addToLedger(ledger, '2026-12-01', Number.NaN);
    expect(ledger).toEqual({ '2026-12-01': 3.5 });
  });

  it('keeps only the newest days', () => {
    const ledger = addToLedger({ '2026-11-29': 1, '2026-11-30': 1, '2026-12-01': 1 }, '2026-12-02', 1, 2);
    expect(Object.keys(ledger).sort()).toEqual(['2026-12-01', '2026-12-02']);
  });
});

describe('daily spend store', () => {
  afterEach(() => resetSpendForTests());

  it("records today's spend and notifies listeners", () => {
    const now = new Date(2026, 11, 3, 10);
    const listener = vi.fn();
    const unsubscribe = subscribeSpend(listener);
    recordSpendThb(1.25, now);
    recordSpendThb(0.75, now);
    recordSpendThb(0, now);
    expect(todaySpendThb(now)).toBeCloseTo(2, 10);
    expect(todaySpendThb(new Date(2026, 11, 4, 10))).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    recordSpendThb(1, now);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
