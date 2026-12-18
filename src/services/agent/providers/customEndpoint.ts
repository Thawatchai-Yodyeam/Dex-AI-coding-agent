import { customModelIds } from '../../../types/agent';

/** Auto-fill `customModels` when the server exposes a small list (local / Colab / Ollama); larger catalogs like OpenRouter stay opt-in. */
export const AUTO_FILL_MODELS_LIMIT = 15;

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_ERROR_DETAIL_CHARS = 200;

export type CustomEndpointProbeErrorKind =
  | 'invalid_url'
  | 'insecure_remote_http'
  | 'unauthorized'
  | 'not_found'
  | 'bad_gateway'
  | 'invalid_response'
  | 'http_error'
  | 'timeout'
  | 'network';

export type CustomEndpointProbeResult =
  | {
      ok: true;
      /** Normalized Base URL that answered `/models` (may have `/v1` appended automatically). */
      resolvedBaseUrl: string;
      /** True when `/v1` was appended automatically after the bare URL failed. */
      appendedV1: boolean;
      /** Unique model IDs returned by `/models`, in server order. */
      models: string[];
      /** Total probe time in milliseconds. */
      latencyMs: number;
    }
  | {
      ok: false;
      kind: CustomEndpointProbeErrorKind;
      status?: number;
      detail?: string;
    };

/**
 * Normalizes a user-pasted OpenAI-compatible Base URL: trims whitespace, removes trailing slashes,
 * and strips a pasted `/chat/completions` or `/models` suffix. Returns `null` if invalid.
 */
export function normalizeCustomBaseUrl(rawUrl?: string): string | null {
  const cleaned = (rawUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:chat\/completions|models)$/i, '')
    .replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(cleaned)) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return cleaned;
  } catch {
    return null;
  }
}

/**
 * True when the URL uses plain `http://` for a host not allowed by the app CSP
 * (`connect-src` only permits plain HTTP for `localhost` and `127.0.0.1`).
 */
export function isRemotePlainHttp(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1';
  } catch {
    return false;
  }
}

/**
 * Extracts unique model IDs from an OpenAI-compatible `/models` JSON payload.
 * Returns `null` when the payload does not match a known models-list shape (so an HTML or
 * unrelated JSON root response can trigger the `/v1` fallback).
 */
export function parseModelsResponse(payload: unknown): string[] | null {
  let rawList: unknown[] | null = null;
  if (Array.isArray(payload)) {
    rawList = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) rawList = obj.data;
    else if (Array.isArray(obj.models)) rawList = obj.models;
  }
  if (!rawList) return null;

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of rawList) {
    let rawId: unknown;
    if (typeof item === 'string') {
      rawId = item;
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      rawId =
        typeof rec.id === 'string'
          ? rec.id
          : typeof rec.name === 'string'
            ? rec.name
            : typeof rec.model === 'string'
              ? rec.model
              : undefined;
    }
    if (typeof rawId !== 'string') continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** Adds or removes a model ID in the comma-separated `customModels` string. */
export function toggleCustomModel(current: string | undefined, modelId: string): string {
  const trimmed = modelId.trim();
  const ids = customModelIds({ customModels: current });
  if (!trimmed) return ids.join(', ');
  const next = ids.includes(trimmed) ? ids.filter((id) => id !== trimmed) : [...ids, trimmed];
  return next.join(', ');
}

function extractErrorDetail(parsed: unknown, rawText: string): string | undefined {
  let detail = '';
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const err = obj.error;
    if (typeof err === 'string') detail = err;
    else if (err && typeof err === 'object' && typeof (err as Record<string, unknown>).message === 'string') {
      detail = (err as Record<string, unknown>).message as string;
    } else if (typeof obj.detail === 'string') {
      detail = obj.detail;
    } else if (typeof obj.message === 'string') {
      detail = obj.message;
    }
  } else if (rawText && !/^\s*<!doctype|^\s*<html/i.test(rawText)) {
    detail = rawText;
  }
  detail = detail.replace(/\s+/g, ' ').trim();
  if (!detail) return undefined;
  return detail.length > MAX_ERROR_DETAIL_CHARS ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…` : detail;
}

function hasVersionSuffix(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, '');
    return /\/v\d+(?:beta\d*)?$/i.test(pathname);
  } catch {
    return false;
  }
}

function isBadGatewayStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
}

type RequestOutcome =
  | { ok: true; status: number; responseOk: boolean; text: string; parsed: unknown }
  | { ok: false; kind: 'timeout' | 'network'; detail?: string };

async function requestOnce(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number,
  fetchFn: typeof fetch,
  callerSignal?: AbortSignal
): Promise<RequestOutcome> {
  if (callerSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  if (timeoutMs <= 0) {
    return { ok: false, kind: 'timeout' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => controller.abort();
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
    const text = await response.text();
    if (callerSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    let parsed: unknown = undefined;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    return { ok: true, status: response.status, responseOk: response.ok, text, parsed };
  } catch (err: unknown) {
    if (callerSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (timedOut) return { ok: false, kind: 'timeout' };
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, kind: 'network', detail: message || undefined };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

type AttemptOutcome =
  | { ok: true; models: string[] }
  | { ok: false; kind: CustomEndpointProbeErrorKind; status?: number; detail?: string; retryV1?: boolean };

async function fetchModelsOnce(
  baseUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchFn: typeof fetch,
  callerSignal?: AbortSignal
): Promise<AttemptOutcome> {
  const res = await requestOnce(
    `${baseUrl}/models`,
    { method: 'GET', headers },
    timeoutMs,
    fetchFn,
    callerSignal
  );
  if (!res.ok) {
    return res.kind === 'timeout'
      ? { ok: false, kind: 'timeout' }
      : { ok: false, kind: 'network', detail: res.detail };
  }

  if (res.responseOk) {
    const models = parseModelsResponse(res.parsed);
    if (models !== null) return { ok: true, models };
    return { ok: false, kind: 'invalid_response', status: res.status, retryV1: true };
  }

  const detail = extractErrorDetail(res.parsed, res.text);
  if (res.status === 401 || res.status === 403) {
    return { ok: false, kind: 'unauthorized', status: res.status, detail };
  }
  if (res.status === 404 || res.status === 405) {
    return { ok: false, kind: 'not_found', status: res.status, detail, retryV1: true };
  }
  if (isBadGatewayStatus(res.status)) {
    return { ok: false, kind: 'bad_gateway', status: res.status, detail };
  }
  return { ok: false, kind: 'http_error', status: res.status, detail };
}

type AuthCheckOutcome = { ok: true } | { ok: false; status: number; detail?: string };

/**
 * Verifies that chat requests are authorized after `/models` succeeds.
 * Servers such as `llama-server` serve `/models` publicly even when `--api-key` is enabled,
 * so a minimal `POST /chat/completions` call catches wrong or missing API keys during probing.
 */
async function checkAuthOnce(
  baseUrl: string,
  headers: Record<string, string>,
  model: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
  callerSignal?: AbortSignal
): Promise<AuthCheckOutcome> {
  const res = await requestOnce(
    `${baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [], max_tokens: 1, stream: false }),
    },
    timeoutMs,
    fetchFn,
    callerSignal
  );
  if (!res.ok) {
    // `/models` already answered; don't fail the probe on a follow-up network error or timeout.
    return { ok: true };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, detail: extractErrorDetail(res.parsed, res.text) };
  }
  return { ok: true };
}

/**
 * Tests connectivity to an OpenAI-compatible endpoint by calling `GET {baseUrl}/models`.
 * If the bare URL (without `/v1`) returns 404/405 or a non-JSON root page (common with
 * Cloudflare tunnels or Ollama), automatically retries `{baseUrl}/v1/models`.
 * Once `/models` succeeds, sends a minimal `POST {baseUrl}/chat/completions` auth check
 * so servers that expose `/models` publicly still reject invalid API keys.
 */
export async function probeCustomEndpoint(
  rawUrl: string,
  apiKey?: string,
  opts?: { signal?: AbortSignal; timeoutMs?: number; fetchFn?: typeof fetch }
): Promise<CustomEndpointProbeResult> {
  const normalized = normalizeCustomBaseUrl(rawUrl);
  if (!normalized) return { ok: false, kind: 'invalid_url' };
  if (isRemotePlainHttp(normalized)) return { ok: false, kind: 'insecure_remote_http' };

  const headers: Record<string, string> = { Accept: 'application/json' };
  const trimmedKey = apiKey?.trim();
  if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`;

  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const start = Date.now();
  const deadline = start + timeoutMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());

  let resolvedBaseUrl: string;
  let appendedV1 = false;
  let models: string[];

  const first = await fetchModelsOnce(normalized, headers, remainingMs(), fetchFn, opts?.signal);
  if (first.ok) {
    resolvedBaseUrl = normalized;
    models = first.models;
  } else if (first.retryV1 && !hasVersionSuffix(normalized)) {
    const budget = remainingMs();
    if (budget <= 0) {
      return { ok: false, kind: 'timeout' };
    }
    const withV1 = `${normalized}/v1`;
    const second = await fetchModelsOnce(withV1, headers, budget, fetchFn, opts?.signal);
    if (second.ok) {
      resolvedBaseUrl = withV1;
      appendedV1 = true;
      models = second.models;
    } else if (
      second.kind === 'unauthorized' ||
      second.kind === 'bad_gateway' ||
      second.kind === 'timeout'
    ) {
      return { ok: false, kind: second.kind, status: second.status, detail: second.detail };
    } else {
      return { ok: false, kind: first.kind, status: first.status, detail: first.detail };
    }
  } else {
    return { ok: false, kind: first.kind, status: first.status, detail: first.detail };
  }

  const latencyMs = Math.max(0, Date.now() - start);
  const authBudget = remainingMs();
  if (authBudget > 0) {
    const auth = await checkAuthOnce(
      resolvedBaseUrl,
      headers,
      models[0] ?? 'dex-auth-check',
      authBudget,
      fetchFn,
      opts?.signal
    );
    if (!auth.ok) {
      return { ok: false, kind: 'unauthorized', status: auth.status, detail: auth.detail };
    }
  } else if (opts?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  return {
    ok: true,
    resolvedBaseUrl,
    appendedV1,
    models,
    latencyMs,
  };
}
