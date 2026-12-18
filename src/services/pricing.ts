import type { AppSettings, ChatMessage, PriceOverride, TokenUsage } from '../types/agent';

/** Price of one model in USD per 1M tokens. Cache prices fall back to the input price when missing. */
export interface ModelPrice {
  input: number;
  output: number;
  /** Prompt tokens read from the prompt cache */
  cacheRead?: number;
  /** Prompt tokens written to the prompt cache (Anthropic charges extra for these) */
  cacheWrite?: number;
}

/** What the cost functions need from the settings */
export type PricingSettings = Pick<AppSettings, 'usdToThb' | 'priceOverrides'>;

export interface Cost {
  usd: number;
  thb: number;
}

/** An estimate only: the user can change it in Settings → Costs */
export const DEFAULT_USD_TO_THB = 33;

/**
 * List prices (USD per 1M tokens) of the models whose prices we know for sure.
 * Claude: Anthropic's first-party API rates, 5-minute cache writes (1.25x input), as of 2026-11.
 * Claude Haiku 5.5 uses its rate for prompts up to 100K tokens ($0.50 / $2.50 above that).
 * Other providers are left out on purpose: their prices are unknown until the user adds them.
 */
export const DEFAULT_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/**
 * One spelling per model, so the same model matches however an endpoint writes it:
 * - "anthropic/claude-opus-4.5" (OpenRouter) → "claude-opus-4-5"
 * - "us.anthropic.claude-opus-5-5-v1:0" (Bedrock) → "claude-opus-5-5"
 * - "claude-opus-4-5@20251101" (Vertex), "claude-x-20250101", "model:latest" (Ollama) → without the suffix
 */
export function normalizeModelId(id: string): string {
  let s = id.trim().toLowerCase();
  s = s.replace(/^.*\//, '');
  s = s.replace(/^(?:[a-z]{2,4}\.)?anthropic\./, '');
  s = s.replace(/[@:].*$/, '');
  s = s.replace(/-v\d+$/, '');
  s = s.replace(/-(?:\d{8}|latest)$/, '');
  s = s.replace(/(\d)\.(\d)/g, '$1-$2');
  return s;
}

function isPrice(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

/** The user's price for this model first, then the built-in table; null = unknown */
export function priceFor(model: string | undefined, overrides?: readonly PriceOverride[]): ModelPrice | null {
  if (!model) return null;
  const id = normalizeModelId(model);
  if (!id) return null;
  const own = overrides?.find((o) => normalizeModelId(o.model) === id);
  if (own) return { input: own.input, output: own.output, cacheRead: own.cacheRead, cacheWrite: own.cacheWrite };
  return DEFAULT_PRICES[id] ?? null;
}

/**
 * promptTokens already includes the cached and cache-write tokens (every provider reports it that way),
 * so they are taken out of the full-price part.
 */
export function usageCostUsd(usage: TokenUsage, price: ModelPrice): number {
  const prompt = Math.max(0, usage.promptTokens || 0);
  const cached = Math.min(Math.max(0, usage.cachedTokens ?? 0), prompt);
  const writes = Math.min(Math.max(0, usage.cacheWriteTokens ?? 0), prompt - cached);
  const fresh = prompt - cached - writes;
  const output = Math.max(0, usage.completionTokens || 0);
  return (
    (fresh * price.input +
      cached * (price.cacheRead ?? price.input) +
      writes * (price.cacheWrite ?? price.input) +
      output * price.output) /
    1_000_000
  );
}

export function usdToThbRate(settings: PricingSettings | undefined): number {
  const rate = settings?.usdToThb;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_USD_TO_THB;
}

/** Cost of one usage record, or null when the model's price is unknown */
export function estimateCost(usage: TokenUsage | undefined, model: string | undefined, settings?: PricingSettings): Cost | null {
  if (!usage) return null;
  const price = priceFor(model, settings?.priceOverrides);
  if (!price) return null;
  const usd = usageCostUsd(usage, price);
  return { usd, thb: usd * usdToThbRate(settings) };
}

/** Total cost of the assistant answers in a chat; `unknown` = some answers used a model with no price */
export function chatCost(messages: readonly ChatMessage[], settings?: PricingSettings): { thb: number; unknown: boolean } {
  let thb = 0;
  let unknown = false;
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.tokenUsage || m.tokenUsage.totalTokens <= 0) continue;
    const cost = estimateCost(m.tokenUsage, m.modelUsed, settings);
    if (cost) thb += cost.thb;
    else unknown = true;
  }
  return { thb, unknown };
}

/** ฿1.23, ฿1,234.50, <฿0.01 for small non-zero amounts */
export function formatThb(thb: number): string {
  if (!Number.isFinite(thb) || thb <= 0) return '฿0.00';
  if (thb < 0.01) return '<฿0.01';
  return `฿${thb.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** The limit offered when the daily budget is reached: 1.5x the larger of budget and spend, rounded up */
export function raisedBudget(budget: number, spent: number): number {
  const target = Math.max(budget, spent) * 1.5;
  const step = target < 20 ? 1 : target < 200 ? 10 : 50;
  return Math.max(step, Math.ceil(target / step) * step);
}

/** Keeps only well-formed overrides (model id + non-negative prices); the last one wins for a model */
export function sanitizePriceOverrides(value: unknown): PriceOverride[] {
  if (!Array.isArray(value)) return [];
  const byModel = new Map<string, PriceOverride>();
  for (const v of value) {
    if (!v || typeof v.model !== 'string' || !v.model.trim() || !isPrice(v.input) || !isPrice(v.output)) continue;
    const clean: PriceOverride = { model: v.model.trim(), input: v.input, output: v.output };
    if (isPrice(v.cacheRead)) clean.cacheRead = v.cacheRead;
    if (isPrice(v.cacheWrite)) clean.cacheWrite = v.cacheWrite;
    byModel.set(normalizeModelId(clean.model), clean);
  }
  return [...byModel.values()];
}

/** A positive rate, or undefined to use the default */
export function sanitizeRate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 10_000 ? value : undefined;
}

/** A positive daily budget in baht, or undefined for no budget */
export function sanitizeBudget(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}
