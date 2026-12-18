import { describe, expect, it, vi } from 'vitest';
import type { ApprovalDecision, AppSettings, ToolCallRecord } from '../../types/agent';
import { createTurnBudget, type SpendStore } from './budget';
import type { AgentCallbacks } from './types';

type BudgetSettings = Pick<AppSettings, 'usdToThb' | 'priceOverrides' | 'dailyBudgetThb'>;

function setup(opts: { spent?: number; settings?: BudgetSettings; decision?: ApprovalDecision; model?: string }) {
  let spent = opts.spent ?? 0;
  const store: SpendStore = { today: () => spent, add: (thb) => (spent += thb) };
  const tools: ToolCallRecord[] = [];
  const callbacks = {
    onTextChunk: vi.fn(),
    onToolStart: vi.fn((t: ToolCallRecord) => tools.push(t)),
    onToolUpdate: vi.fn((t: ToolCallRecord) => tools.push(t)),
    onRequestApproval: vi.fn(async () => opts.decision ?? 'once'),
    onRaiseDailyBudget: vi.fn(),
  } satisfies AgentCallbacks;
  let settings: BudgetSettings = opts.settings ?? { usdToThb: 30 };
  const budget = createTurnBudget({ model: opts.model ?? 'claude-opus-5-5', settings: () => settings, callbacks, store });
  return {
    budget,
    callbacks,
    tools,
    spent: () => spent,
    setSettings: (s: BudgetSettings) => (settings = s),
  };
}

// 1M input tokens of Claude Opus 5.5 = $4 = ฿120 at 30 baht per dollar
const usage = (promptTokens: number) => ({ promptTokens, completionTokens: 0, totalTokens: promptTokens });

describe('createTurnBudget', () => {
  it('adds each completed step incrementally to today’s spend', () => {
    const s = setup({});
    s.budget.add(usage(100_000));
    expect(s.spent()).toBeCloseTo(12, 10);
    s.budget.add(usage(150_000));
    expect(s.spent()).toBeCloseTo(30, 10);
    // Smaller subsequent steps (e.g. a subagent step) are still added
    s.budget.add(usage(50_000));
    expect(s.spent()).toBeCloseTo(36, 10);
    // Zero-token usage adds nothing
    s.budget.add(usage(0));
    expect(s.spent()).toBeCloseTo(36, 10);
  });

  it('adds nothing for a model with no known price', () => {
    const s = setup({ model: 'gpt-6.1-sol' });
    s.budget.add(usage(1_000_000));
    expect(s.spent()).toBe(0);
  });

  it('does not ask without a budget or under it', async () => {
    expect(await setup({ spent: 500 }).budget.allow()).toBe(true);
    const s = setup({ spent: 49, settings: { dailyBudgetThb: 50 } });
    expect(await s.budget.allow()).toBe(true);
    expect(s.callbacks.onRequestApproval).not.toHaveBeenCalled();
  });

  it('stops when the user rejects at the limit and does not prompt again', async () => {
    const s = setup({ spent: 50, settings: { dailyBudgetThb: 50 }, decision: 'reject' });
    expect(await s.budget.allow()).toBe(false);
    expect(await s.budget.allow()).toBe(false);
    expect(s.callbacks.onRequestApproval).toHaveBeenCalledTimes(1);
    const card = s.tools[0];
    expect(card.name).toBe('budget_check');
    expect(card.approvalReason).toBe('daily_budget');
    expect(card.args).toEqual({ spent_thb: 50, budget_thb: 50, raise_to_thb: 80 });
    expect(s.tools.at(-1)?.status).toBe('rejected');
  });

  it('asks once per turn when the user continues with once or session', async () => {
    const s = setup({ spent: 60, settings: { dailyBudgetThb: 50 }, decision: 'once' });
    expect(await s.budget.allow()).toBe(true);
    s.budget.add(usage(1_000_000));
    expect(await s.budget.allow()).toBe(true);
    expect(s.callbacks.onRequestApproval).toHaveBeenCalledTimes(1);
    expect(s.callbacks.onRaiseDailyBudget).not.toHaveBeenCalled();
    expect(s.tools.at(-1)?.status).toBe('completed');
  });

  it('raises the budget and enforces the new higher limit in the same turn', async () => {
    const s = setup({ spent: 60, settings: { usdToThb: 30, dailyBudgetThb: 50 }, decision: 'always' });
    expect(await s.budget.allow()).toBe(true);
    expect(s.callbacks.onRaiseDailyBudget).toHaveBeenCalledWith(90);

    // Still under the raised floor (฿90), even before settings updates: allowed without asking
    s.budget.add(usage(200_000)); // +฿24 → ฿84
    expect(await s.budget.allow()).toBe(true);
    expect(s.callbacks.onRequestApproval).toHaveBeenCalledTimes(1);

    // Crossing the raised floor (฿90) asks again with the new limit
    s.budget.add(usage(100_000)); // +฿12 → ฿96
    s.callbacks.onRequestApproval.mockResolvedValueOnce('reject');
    expect(await s.budget.allow()).toBe(false);
    expect(s.callbacks.onRequestApproval).toHaveBeenCalledTimes(2);
    const secondCard = s.tools.filter((t) => t.status === 'pending_approval')[1];
    expect(secondCard.args).toEqual({ spent_thb: 96, budget_thb: 90, raise_to_thb: 150 });
  });

  it('deduplicates concurrent allow() calls into a single approval prompt', async () => {
    let resolveDecision!: (d: ApprovalDecision) => void;
    const s = setup({ spent: 60, settings: { dailyBudgetThb: 50 } });
    s.callbacks.onRequestApproval.mockImplementationOnce(
      () => new Promise<ApprovalDecision>((resolve) => (resolveDecision = resolve))
    );

    const p1 = s.budget.allow();
    const p2 = s.budget.allow();
    const p3 = s.budget.allow();
    expect(s.callbacks.onRequestApproval).toHaveBeenCalledTimes(1);

    resolveDecision('once');
    expect(await Promise.all([p1, p2, p3])).toEqual([true, true, true]);
    expect(s.callbacks.onRequestApproval).toHaveBeenCalledTimes(1);
  });

  it('reads the budget on every call', async () => {
    const s = setup({ spent: 60, settings: {} });
    expect(await s.budget.allow()).toBe(true);
    s.setSettings({ dailyBudgetThb: 50 });
    s.callbacks.onRequestApproval.mockResolvedValueOnce('reject');
    expect(await s.budget.allow()).toBe(false);
  });
});
