/**
 * Estimated spend per local day, in baht, kept in localStorage so the daily budget survives restarts.
 * The agent adds to it after every model request; the UI reads today's total.
 */

const STORAGE_KEY = 'dex_daily_spend_v1';
/** Days kept; older ones are dropped whenever spend is added */
export const SPEND_KEEP_DAYS = 31;

export type SpendLedger = Record<string, number>;

/** YYYY-MM-DD in the user's own time zone */
export function localDateKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Adds spend to a day and drops all but the newest `keepDays` days (pure) */
export function addToLedger(ledger: SpendLedger, day: string, thb: number, keepDays = SPEND_KEEP_DAYS): SpendLedger {
  const next: SpendLedger = { ...ledger };
  if (Number.isFinite(thb) && thb > 0) next[day] = (next[day] ?? 0) + thb;
  const days = Object.keys(next).sort().reverse();
  for (const old of days.slice(keepDays)) delete next[old];
  return next;
}

function parseLedger(raw: string | null): SpendLedger {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const clean: SpendLedger = {};
    for (const [day, thb] of Object.entries(value as Record<string, unknown>)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && typeof thb === 'number' && Number.isFinite(thb) && thb > 0) clean[day] = thb;
    }
    return clean;
  } catch {
    return {};
  }
}

// Fallback when localStorage is unavailable (tests, a locked-down WebView)
let memoryLedger: SpendLedger = {};
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readLedger(): SpendLedger {
  const store = storage();
  if (!store) return memoryLedger;
  try {
    return parseLedger(store.getItem(STORAGE_KEY));
  } catch {
    return memoryLedger;
  }
}

function writeLedger(ledger: SpendLedger) {
  memoryLedger = ledger;
  const store = storage();
  try {
    store?.setItem(STORAGE_KEY, JSON.stringify(ledger));
  } catch (e) {
    console.warn('Failed to save daily spend:', e);
  }
}

export function todaySpendThb(now: Date = new Date()): number {
  return readLedger()[localDateKey(now)] ?? 0;
}

export function recordSpendThb(thb: number, now: Date = new Date()) {
  if (!Number.isFinite(thb) || thb <= 0) return;
  writeLedger(addToLedger(readLedger(), localDateKey(now), thb));
  for (const listener of listeners) listener();
}

/** For useSyncExternalStore */
export function subscribeSpend(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Only for tests */
export function resetSpendForTests() {
  memoryLedger = {};
  storage()?.removeItem(STORAGE_KEY);
}
