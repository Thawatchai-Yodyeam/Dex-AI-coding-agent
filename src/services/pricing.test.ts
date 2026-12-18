import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../types/agent';
import {
  DEFAULT_USD_TO_THB,
  chatCost,
  estimateCost,
  formatThb,
  normalizeModelId,
  priceFor,
  raisedBudget,
  sanitizeBudget,
  sanitizePriceOverrides,
  sanitizeRate,
  usageCostUsd,
} from './pricing';

describe('normalizeModelId', () => {
  it('matches the same model however an endpoint spells it', () => {
    expect(normalizeModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModelId('Claude-Opus-5-5')).toBe('claude-opus-5-5');
    expect(normalizeModelId('anthropic/claude-opus-5.5')).toBe('claude-opus-5-5');
    expect(normalizeModelId('us.anthropic.claude-opus-5-5-v1:0')).toBe('claude-opus-5-5');
    expect(normalizeModelId('anthropic.claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(normalizeModelId('claude-opus-4-5@20251101')).toBe('claude-opus-4-5');
    expect(normalizeModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(normalizeModelId('llama3.3:latest')).toBe('llama3-3');
  });
});

describe('priceFor', () => {
  it('knows the Claude models Dex offers', () => {
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-1']) {
      expect(priceFor(id)).not.toBeNull();
    }
    expect(priceFor('claude-opus-5-5')).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  });

  it('leaves other providers unknown unless the user adds a price', () => {
    expect(priceFor('gpt-6.1-sol')).toBeNull();
    expect(priceFor('gemini-3.8-flash')).toBeNull();
    expect(priceFor(undefined)).toBeNull();
    expect(priceFor('gpt-6.1-sol', [{ model: 'GPT-6.1-sol', input: 1, output: 2 }])).toEqual({
      input: 1,
      output: 2,
      cacheRead: undefined,
      cacheWrite: undefined,
    });
  });

  it("prefers the user's price over the built-in one", () => {
    expect(priceFor('claude-opus-5-5', [{ model: 'claude-opus-5-5', input: 9, output: 9 }])?.input).toBe(9);
  });

  it('does not match a different model by prefix', () => {
    expect(priceFor('claude-opus-5-7')).toBeNull();
  });
});

describe('usageCostUsd', () => {
  const price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

  it('prices fresh, cached, cache-write and output tokens separately', () => {
    // 1M prompt tokens of which 600k cached and 100k written, plus 100k output
    const usd = usageCostUsd(
      { promptTokens: 1_000_000, completionTokens: 100_000, totalTokens: 1_100_000, cachedTokens: 600_000, cacheWriteTokens: 100_000 },
      price
    );
    // 300k × $4 + 600k × $0.2 + 100k × $5 + 100k × $20 per 1M
    expect(usd).toBeCloseTo(1.2 + 0.12 + 0.5 + 2, 10);
  });

  it('charges cache tokens at the input price when the model has no cache price', () => {
    const usd = usageCostUsd({ promptTokens: 1_000_000, completionTokens: 0, totalTokens: 0, cachedTokens: 500_000 }, { input: 1, output: 2 });
    expect(usd).toBeCloseTo(1, 10);
  });

  it('never counts more cached tokens than prompt tokens', () => {
    const usd = usageCostUsd({ promptTokens: 100, completionTokens: 0, totalTokens: 100, cachedTokens: 500 }, price);
    expect(usd).toBeCloseTo((100 * 0.2) / 1_000_000, 12);
  });
});

describe('estimateCost', () => {
  const usage = { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 };

  it('converts to baht with the default or the user rate', () => {
    expect(estimateCost(usage, 'claude-opus-5-5')).toEqual({ usd: 4, thb: 4 * DEFAULT_USD_TO_THB });
    expect(estimateCost(usage, 'claude-opus-5-5', { usdToThb: 35 })?.thb).toBe(140);
  });

  it('returns null when the price is unknown or there is no usage', () => {
    expect(estimateCost(usage, 'deepseek-flash')).toBeNull();
    expect(estimateCost(undefined, 'claude-opus-5-5')).toBeNull();
  });
});

describe('chatCost', () => {
  const msg = (over: Partial<ChatMessage>): ChatMessage => ({ id: 'x', role: 'assistant', content: '', timestamp: 0, ...over });

  it('sums answers with a known price and flags the rest', () => {
    const usage = { promptTokens: 1_000_000, completionTokens: 0, totalTokens: 1_000_000 };
    const result = chatCost(
      [
        msg({ role: 'user' }),
        msg({ tokenUsage: usage, modelUsed: 'claude-opus-5-5' }),
        msg({ tokenUsage: usage, modelUsed: 'claude-sonnet-5-5' }),
        msg({ tokenUsage: usage, modelUsed: 'gpt-6.1-sol' }),
        msg({}),
      ],
      { usdToThb: 30 }
    );
    expect(result.thb).toBeCloseTo((4 + 2) * 30, 10);
    expect(result.unknown).toBe(true);
  });

  it('is zero and known for an empty chat', () => {
    expect(chatCost([])).toEqual({ thb: 0, unknown: false });
  });
});

describe('formatThb', () => {
  it('formats baht with two decimals', () => {
    expect(formatThb(1.234)).toBe('฿1.23');
    expect(formatThb(1234.5)).toBe('฿1,234.50');
    expect(formatThb(0.004)).toBe('<฿0.01');
    expect(formatThb(0)).toBe('฿0.00');
  });
});

describe('raisedBudget', () => {
  it('offers 1.5x the larger of budget and spend, rounded up', () => {
    expect(raisedBudget(10, 10)).toBe(15);
    expect(raisedBudget(50, 52)).toBe(80);
    expect(raisedBudget(200, 200)).toBe(300);
    expect(raisedBudget(1, 0.2)).toBe(2);
  });
});

describe('sanitizers', () => {
  it('keeps only well-formed price overrides, last one per model', () => {
    expect(
      sanitizePriceOverrides([
        { model: 'a', input: 1, output: 2, cacheRead: 0.1, cacheWrite: -1 },
        { model: '', input: 1, output: 2 },
        { model: 'b', input: 'x', output: 2 },
        null,
        { model: 'A', input: 3, output: 4 },
      ])
    ).toEqual([{ model: 'A', input: 3, output: 4 }]);
    expect(sanitizePriceOverrides('nope')).toEqual([]);
  });

  it('accepts only positive rates and budgets', () => {
    expect(sanitizeRate(33.5)).toBe(33.5);
    expect(sanitizeRate(0)).toBeUndefined();
    expect(sanitizeRate('33')).toBeUndefined();
    expect(sanitizeBudget(50)).toBe(50);
    expect(sanitizeBudget(-1)).toBeUndefined();
    expect(sanitizeBudget(undefined)).toBeUndefined();
  });
});
