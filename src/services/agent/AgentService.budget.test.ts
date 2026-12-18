import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../../types/agent';

const bridge = vi.hoisted(() => ({ readFile: vi.fn(), listDir: vi.fn(async () => []) }));
vi.mock('../tauriBridge', () => ({ tauriBridge: bridge }));

import { recordSpendThb, resetSpendForTests, todaySpendThb } from '../spendLedger';
import { MultiProviderAgentService } from './AgentService';
import { AgentAbortError, type AgentCallbacks } from './types';

// $10 per 1M input tokens at 1 baht per dollar: every 1M-token request costs ฿10
const settings = (patch: Partial<AppSettings> = {}) =>
  ({
    cwd: 'D:\\proj',
    provider: 'openai',
    model: 'gpt-6.1-sol',
    language: 'en',
    apiKeys: { openai: 'k' },
    usdToThb: 1,
    priceOverrides: [{ model: 'gpt-6.1-sol', input: 10, output: 10 }],
    ...patch,
  }) as AppSettings;

/** A tool call response with the given prompt token count (1M = ฿10 in these tests) */
function toolCallWithUsage(promptTokens = 1_000_000, tool: [string, Record<string, unknown>] = ['list_directory', {}]) {
  const call = {
    choices: [{ delta: { tool_calls: [{ index: 0, id: `c${Math.random()}`, function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } }],
  };
  const usage = { choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens } };
  return new Response(`data: ${JSON.stringify(call)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`, { status: 200 });
}

function textWithUsage(text: string, promptTokens = 0) {
  const chunks: unknown[] = [{ choices: [{ delta: { content: text } }] }];
  if (promptTokens > 0) chunks.push({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens } });
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
}

function callbacks(
  asked: string[],
  decision: 'reject' | 'once' | 'always' = 'reject',
  extra: Partial<AgentCallbacks> = {}
): AgentCallbacks {
  return {
    onTextChunk: () => {},
    onToolStart: () => {},
    onToolUpdate: () => {},
    onRequestApproval: async (tool) => {
      asked.push(tool.name);
      return decision;
    },
    ...extra,
  };
}

describe('daily budget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSpendForTests();
    bridge.readFile.mockRejectedValue(new Error('not found'));
  });
  afterEach(() => vi.restoreAllMocks());

  it('counts every model request in today’s spend and asks once the budget is reached', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => toolCallWithUsage());
    const asked: string[] = [];
    const agent = new MultiProviderAgentService(settings({ dailyBudgetThb: 10 }));
    const res = await agent.sendMessage({ text: 'look around' }, callbacks(asked));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(asked).toEqual(['budget_check']);
    expect(todaySpendThb()).toBeCloseTo(10, 6);
    expect(res.tokenUsage.promptTokens).toBe(1_000_000);
    expect(res.stopped).toBe(true);
    // The turn closes with an assistant message, so the next turn can go on
    const history = JSON.parse(agent.exportHistory()!).history;
    expect(history[history.length - 1]).toMatchObject({ role: 'assistant' });
    // The closing note names the budget, not the step limit
    expect(res.text).toContain("today's budget was reached");
    expect(res.text).not.toContain('steps at your request');
  });

  it('stops before any request when today is already over budget', async () => {
    recordSpendThb(25);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const asked: string[] = [];
    const agent = new MultiProviderAgentService(settings({ dailyBudgetThb: 20 }));
    await expect(agent.sendMessage({ text: 'hi' }, callbacks(asked))).rejects.toBeInstanceOf(AgentAbortError);
    expect(asked).toEqual(['budget_check']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps counting without asking when there is no budget', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls < 3) return toolCallWithUsage();
      return textWithUsage('done');
    });
    const asked: string[] = [];
    const agent = new MultiProviderAgentService(settings());
    const res = await agent.sendMessage({ text: 'look around' }, callbacks(asked));
    expect(asked).toEqual([]);
    expect(res.stopped).toBeUndefined();
    expect(todaySpendThb()).toBeCloseTo(20, 6);
  });

  it('keeps completed main-step and subagent spend when the turn aborts', async () => {
    const controller = new AbortController();
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      // Main step 0: ฿10, calls subagent
      if (calls === 1) return toolCallWithUsage(1_000_000, ['subagent', { description: 'Scan', prompt: 'Look' }]);
      // Subagent step 0: ฿4, finishes report
      if (calls === 2) return textWithUsage('Found it.', 400_000);
      // Main step 1: user clicks Stop mid-request
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const agent = new MultiProviderAgentService(settings());
    await expect(agent.sendMessage({ text: 'look around' }, callbacks([]), controller.signal)).rejects.toBeInstanceOf(AgentAbortError);
    // Both step 0 (฿10) and the smaller subagent call (฿4) were recorded immediately
    expect(todaySpendThb()).toBeCloseTo(14, 6);
  });

  it('stops a subagent at the daily budget, records its per-step spend, and stops the turn without prompting twice', async () => {
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      // Main step 0: ฿4, calls subagent
      if (calls === 1) return toolCallWithUsage(400_000, ['subagent', { description: 'Scan', prompt: 'Look' }]);
      // Subagent step 0: ฿6 (total ฿10 = budget), calls list_directory to trigger step 1
      return toolCallWithUsage(600_000);
    });
    const asked: string[] = [];
    const agent = new MultiProviderAgentService(settings({ dailyBudgetThb: 10 }));
    const res = await agent.sendMessage({ text: 'investigate' }, callbacks(asked, 'reject'));

    // Main step 0 + subagent step 0 only — subagent step 1 and main step 1 never ran
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(asked).toEqual(['budget_check']);
    expect(todaySpendThb()).toBeCloseTo(10, 6);
    expect(res.stopped).toBe(true);
    expect(res.text).toContain("today's budget was reached");
  });

  it('shows only one budget card when parallel subagents hit the budget simultaneously', async () => {
    const twoSubagents = {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 's1', function: { name: 'subagent', arguments: JSON.stringify({ description: 'A', prompt: 'A' }) } },
              { index: 1, id: 's2', function: { name: 'subagent', arguments: JSON.stringify({ description: 'B', prompt: 'B' }) } },
            ],
          },
        },
      ],
    };
    const mainUsage = { choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 } };
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(`data: ${JSON.stringify(twoSubagents)}\n\ndata: ${JSON.stringify(mainUsage)}\n\ndata: [DONE]\n\n`, { status: 200 });
      }
      return textWithUsage('done', 100_000);
    });
    const asked: string[] = [];
    const agent = new MultiProviderAgentService(settings({ dailyBudgetThb: 10 }));
    const res = await agent.sendMessage({ text: 'scan both' }, callbacks(asked, 'reject'));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(asked).toEqual(['budget_check']);
    expect(res.stopped).toBe(true);
  });

  it('records spend already incurred by a subagent that aborts partway through', async () => {
    const controller = new AbortController();
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      // Main step 0: ฿5, calls subagent
      if (calls === 1) return toolCallWithUsage(500_000, ['subagent', { description: 'Scan', prompt: 'Look' }]);
      // Subagent step 0: ฿3, calls list_directory
      if (calls === 2) return toolCallWithUsage(300_000);
      // Subagent step 1: user clicks Stop mid-subagent
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    });
    const agent = new MultiProviderAgentService(settings());
    await expect(agent.sendMessage({ text: 'scan' }, callbacks([]), controller.signal)).rejects.toBeInstanceOf(AgentAbortError);
    expect(todaySpendThb()).toBeCloseTo(8, 6);
  });

  it('enforces the raised limit when the user raises the budget mid-turn', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      // Each step costs ฿10: step 0 hits ฿10 (raised to ฿15), step 1 hits ฿20 >= ฿15 (rejected)
      toolCallWithUsage(1_000_000)
    );
    const asked: string[] = [];
    const raised: number[] = [];
    const decisions: ('always' | 'reject')[] = ['always', 'reject'];
    const agent = new MultiProviderAgentService(settings({ dailyBudgetThb: 10 }));
    const res = await agent.sendMessage(
      { text: 'keep going' },
      {
        onTextChunk: () => {},
        onToolStart: () => {},
        onToolUpdate: () => {},
        onRequestApproval: async (tool) => {
          asked.push(tool.name);
          return decisions.shift()!;
        },
        onRaiseDailyBudget: (thb) => raised.push(thb),
      }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(raised).toEqual([15]);
    expect(asked).toEqual(['budget_check', 'budget_check']);
    expect(todaySpendThb()).toBeCloseTo(20, 6);
    expect(res.stopped).toBe(true);
  });
});
