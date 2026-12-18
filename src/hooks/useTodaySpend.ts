import { useSyncExternalStore } from 'react';
import { subscribeSpend, todaySpendThb } from '../services/spendLedger';

/** Also wakes the listener just after local midnight, when "today" starts again at zero */
function subscribe(listener: () => void): () => void {
  const unsubscribe = subscribeSpend(listener);
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
    timer = setTimeout(() => {
      listener();
      arm();
    }, next.getTime() - now.getTime());
  };
  arm();
  return () => {
    clearTimeout(timer);
    unsubscribe();
  };
}

/** Today's estimated spend in baht; re-renders whenever the agent adds to it, and at midnight */
export function useTodaySpend(): number {
  return useSyncExternalStore(subscribe, () => todaySpendThb());
}
