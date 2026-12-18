import type { AppSettings, ToolCallRecord, TokenUsage } from '../../types/agent';
import { estimateCost, raisedBudget, sanitizeBudget } from '../pricing';
import { recordSpendThb, todaySpendThb } from '../spendLedger';
import type { AgentCallbacks } from './types';

/** Closes a turn the user stopped at the daily budget */
export function budgetStopNote(language: string): string {
  return language === 'en'
    ? "*(Stopped at your request: today's budget was reached.)*"
    : '*(หยุดตามที่คุณเลือก เพราะใช้ครบงบของวันนี้แล้ว)*';
}

/** Where today's spend is kept — the real one is spendLedger, tests pass their own */
export interface SpendStore {
  today: () => number;
  add: (thb: number) => void;
}

export const LOCAL_SPEND_STORE: SpendStore = { today: () => todaySpendThb(), add: (thb) => recordSpendThb(thb) };

export interface TurnBudget {
  /** Records one completed model request's usage into today's spend */
  add: (usage: TokenUsage) => void;
  /**
   * Before a model request: false = today's budget is reached and the user chose to stop.
   * Concurrent callers share one prompt; "Finish this request" lets the rest of the turn run,
   * while "Raise to ฿X" enforces the newly raised limit for later steps in this turn.
   */
  allow: () => Promise<boolean>;
}

/**
 * Daily budget for one turn. `settings` is read on every call so a limit changed mid-turn applies at once.
 * A model with no known price adds nothing to today's spend, but the budget still counts other models' spend.
 */
export function createTurnBudget(opts: {
  model: string;
  settings: () => Pick<AppSettings, 'usdToThb' | 'priceOverrides' | 'dailyBudgetThb'>;
  callbacks: AgentCallbacks;
  store?: SpendStore;
}): TurnBudget {
  const store = opts.store ?? LOCAL_SPEND_STORE;
  let approved = false;
  let rejected = false;
  let raisedBudgetFloor = 0;
  let checks = 0;
  let pending: Promise<boolean> | null = null;

  const check = async (): Promise<boolean> => {
    if (rejected) return false;
    const configured = sanitizeBudget(opts.settings().dailyBudgetThb);
    if (!configured || approved) return true;
    const budget = Math.max(configured, raisedBudgetFloor);
    const spent = store.today();
    if (spent < budget) return true;

    const raiseTo = raisedBudget(budget, spent);
    const record: ToolCallRecord = {
      id: `budget-${Date.now()}-${++checks}`,
      name: 'budget_check',
      args: { spent_thb: Math.round(spent * 100) / 100, budget_thb: budget, raise_to_thb: raiseTo },
      status: 'pending_approval',
      approvalReason: 'daily_budget',
    };
    opts.callbacks.onToolStart({ ...record });
    const decision = await opts.callbacks.onRequestApproval({ ...record });
    record.approvalReason = undefined;
    record.status = decision === 'reject' ? 'rejected' : 'completed';
    opts.callbacks.onToolUpdate({ ...record });
    if (decision === 'reject') {
      rejected = true;
      return false;
    }
    // 'always' on this card = raise today's limit; 'once'/'session' = just finish this request
    if (decision === 'always') {
      raisedBudgetFloor = Math.max(raisedBudgetFloor, raiseTo);
      opts.callbacks.onRaiseDailyBudget?.(raiseTo);
    } else {
      approved = true;
    }
    return true;
  };

  return {
    add(usage) {
      const cost = estimateCost(usage, opts.model, opts.settings());
      if (!cost || cost.thb <= 0) return;
      store.add(cost.thb);
    },

    allow() {
      if (pending) return pending;
      const promise = check().finally(() => {
        if (pending === promise) pending = null;
      });
      pending = promise;
      return promise;
    },
  };
}
