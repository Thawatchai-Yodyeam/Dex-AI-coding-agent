import { describe, expect, it, vi } from 'vitest';
import {
  isRemotePlainHttp,
  normalizeCustomBaseUrl,
  parseModelsResponse,
  probeCustomEndpoint,
  toggleCustomModel,
} from './customEndpoint';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('normalizeCustomBaseUrl', () => {
  it('trims slashes and pasted endpoint suffixes', () => {
    expect(normalizeCustomBaseUrl(' https://abc.trycloudflare.com/v1/ ')).toBe('https://abc.trycloudflare.com/v1');
    expect(normalizeCustomBaseUrl('https://abc.trycloudflare.com/v1/chat/completions')).toBe('https://abc.trycloudflare.com/v1');
    expect(normalizeCustomBaseUrl('https://abc.trycloudflare.com/v1/models/')).toBe('https://abc.trycloudflare.com/v1');
    expect(normalizeCustomBaseUrl('http://localhost:8080/')).toBe('http://localhost:8080');
  });

  it('rejects empty or non-http(s) URLs', () => {
    expect(normalizeCustomBaseUrl('')).toBeNull();
    expect(normalizeCustomBaseUrl('localhost:8080')).toBeNull();
    expect(normalizeCustomBaseUrl('ftp://example.com/v1')).toBeNull();
  });
});

describe('isRemotePlainHttp', () => {
  it('allows localhost and 127.0.0.1 http and remote https, rejects [::1] and remote plain http', () => {
    expect(isRemotePlainHttp('http://localhost:8080/v1')).toBe(false);
    expect(isRemotePlainHttp('http://127.0.0.1:8080/v1')).toBe(false);
    expect(isRemotePlainHttp('http://[::1]:8080/v1')).toBe(true);
    expect(isRemotePlainHttp('https://abc.trycloudflare.com/v1')).toBe(false);
    expect(isRemotePlainHttp('http://192.168.1.50:8080/v1')).toBe(true);
    expect(isRemotePlainHttp('http://abc.trycloudflare.com/v1')).toBe(true);
  });
});

describe('parseModelsResponse', () => {
  it('parses llama-server / OpenAI /models responses and deduplicates IDs', () => {
    expect(
      parseModelsResponse({
        object: 'list',
        data: [
          { id: 'Qwen2.5-Coder-32B-Q4_K_M.gguf', object: 'model', owned_by: 'llamacpp' },
          { id: ' Qwen2.5-Coder-32B-Q4_K_M.gguf ' },
          { id: 'llama-3.3-70b' },
        ],
        models: [{ name: 'ignored-when-data-present' }],
      })
    ).toEqual(['Qwen2.5-Coder-32B-Q4_K_M.gguf', 'llama-3.3-70b']);
  });

  it('falls back to models[] or bare arrays and preserves empty lists', () => {
    expect(parseModelsResponse({ models: [{ name: 'gemma-3' }, { model: 'qwen-3' }] })).toEqual(['gemma-3', 'qwen-3']);
    expect(parseModelsResponse(['m1', { id: 'm2' }])).toEqual(['m1', 'm2']);
    expect(parseModelsResponse({ object: 'list', data: [] })).toEqual([]);
    expect(parseModelsResponse({ status: 'ok' })).toBeNull();
    expect(parseModelsResponse('<html>ok</html>')).toBeNull();
  });
});

describe('toggleCustomModel', () => {
  it('adds and removes models while deduplicating', () => {
    expect(toggleCustomModel('', 'qwen-3')).toBe('qwen-3');
    expect(toggleCustomModel('qwen-3', 'llama-3.3')).toBe('qwen-3, llama-3.3');
    expect(toggleCustomModel('qwen-3, llama-3.3', 'qwen-3')).toBe('llama-3.3');
  });
});

describe('probeCustomEndpoint', () => {
  it('sends Bearer auth when an API key is provided and omits it when blank', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ object: 'list', data: [{ id: 'Qwen3-32B.gguf' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'messages is required' } }, 400))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'local-model' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'messages is required' } }, 400));

    const resWithKey = await probeCustomEndpoint('https://demo.trycloudflare.com/v1', '  my-secret  ', { fetchFn });
    expect(resWithKey.ok).toBe(true);
    if (resWithKey.ok) {
      expect(resWithKey.resolvedBaseUrl).toBe('https://demo.trycloudflare.com/v1');
      expect(resWithKey.appendedV1).toBe(false);
      expect(resWithKey.models).toEqual(['Qwen3-32B.gguf']);
    }
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'https://demo.trycloudflare.com/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer my-secret' },
      })
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'https://demo.trycloudflare.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer my-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'Qwen3-32B.gguf', messages: [], max_tokens: 1, stream: false }),
      })
    );

    const resBlankKey = await probeCustomEndpoint('http://localhost:8080/v1', '   ', { fetchFn });
    expect(resBlankKey.ok).toBe(true);
    expect(fetchFn).toHaveBeenNthCalledWith(
      3,
      'http://localhost:8080/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: { Accept: 'application/json' },
      })
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      4,
      'http://localhost:8080/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      })
    );
  });

  it('retries with /v1 when a bare tunnel URL returns 404 or HTML', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('<html>llama.cpp web UI</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'llama-3.3.gguf' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'messages is required' } }, 400));

    const res = await probeCustomEndpoint('https://tunnel-123.trycloudflare.com', 'k', { fetchFn });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.resolvedBaseUrl).toBe('https://tunnel-123.trycloudflare.com/v1');
      expect(res.appendedV1).toBe(true);
      expect(res.models).toEqual(['llama-3.3.gguf']);
    }
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(fetchFn).toHaveBeenNthCalledWith(
      3,
      'https://tunnel-123.trycloudflare.com/v1/chat/completions',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('surfaces 401 from /v1/models when bare /models returns 404', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid API Key' } }, 401));

    const res = await probeCustomEndpoint('https://tunnel-123.trycloudflare.com', 'wrong-key', { fetchFn });
    expect(res).toEqual({
      ok: false,
      kind: 'unauthorized',
      status: 401,
      detail: 'Invalid API Key',
    });
  });

  it('does not retry /v1 when /v1 is already present or when 401 is returned', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ error: { message: 'Unauthorized' } }, 401));
    const res = await probeCustomEndpoint('https://tunnel-123.trycloudflare.com', 'bad', { fetchFn });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('unauthorized');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('classifies Cloudflare 502/530 responses as bad_gateway', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('<html>530 origin error</html>', { status: 530 }));
    const res = await probeCustomEndpoint('https://tunnel-123.trycloudflare.com/v1', '', { fetchFn });
    expect(res).toEqual({ ok: false, kind: 'bad_gateway', status: 530, detail: undefined });
  });

  it('validates invalid URLs and remote plain http before calling fetch', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    expect(await probeCustomEndpoint('not-a-url', '', { fetchFn })).toEqual({ ok: false, kind: 'invalid_url' });
    expect(await probeCustomEndpoint('http://demo.trycloudflare.com/v1', '', { fetchFn })).toEqual({
      ok: false,
      kind: 'insecure_remote_http',
    });
    expect(await probeCustomEndpoint('http://[::1]:8080/v1', '', { fetchFn })).toEqual({
      ok: false,
      kind: 'insecure_remote_http',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns unauthorized when /models succeeds but /chat/completions returns 401 or 403', async () => {
    const fetch401 = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'qwen-3.gguf' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid API Key' } }, 401));

    const res401 = await probeCustomEndpoint('https://llama.trycloudflare.com/v1', 'wrong-key', {
      fetchFn: fetch401,
    });
    expect(res401).toEqual({
      ok: false,
      kind: 'unauthorized',
      status: 401,
      detail: 'Invalid API Key',
    });

    const fetch403 = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'Forbidden' }, 403));

    const res403 = await probeCustomEndpoint('https://llama.trycloudflare.com/v1', 'bad-key', {
      fetchFn: fetch403,
    });
    expect(res403).toEqual({
      ok: false,
      kind: 'unauthorized',
      status: 403,
      detail: 'Forbidden',
    });
    expect(fetch403).toHaveBeenNthCalledWith(
      2,
      'https://llama.trycloudflare.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ model: 'dex-auth-check', messages: [], max_tokens: 1, stream: false }),
      })
    );
  });

  it('succeeds when /models returns 200 and /chat/completions rejects empty messages with 400 after auth', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'gemma-3.gguf' }] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'messages must be non-empty' } }, 400));

    const res = await probeCustomEndpoint('https://llama.trycloudflare.com/v1', 'valid-key', { fetchFn });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.models).toEqual(['gemma-3.gguf']);
    }
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'https://llama.trycloudflare.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer valid-key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'gemma-3.gguf', messages: [], max_tokens: 1, stream: false }),
      })
    );
  });

  it('still succeeds when /chat/completions auth check fails with a network error', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'qwen-3.gguf' }] }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const res = await probeCustomEndpoint('https://llama.trycloudflare.com/v1', 'my-key', { fetchFn });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.models).toEqual(['qwen-3.gguf']);
    }
  });

  it('rethrows AbortError when caller aborts during checkAuthOnce', async () => {
    const caller = new AbortController();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'qwen-3.gguf' }] }))
      .mockImplementationOnce((_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          queueMicrotask(() => caller.abort());
        });
      });

    await expect(
      probeCustomEndpoint('https://llama.trycloudflare.com/v1', 'my-key', {
        fetchFn,
        signal: caller.signal,
        timeoutMs: 5000,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('enforces a single shared timeout budget across /models and /v1/models fallback', async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              setTimeout(() => resolve(new Response('Not Found', { status: 404 })), 80);
            })
        )
        .mockImplementationOnce(
          (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            })
        );

      const probePromise = probeCustomEndpoint('https://tunnel-123.trycloudflare.com', 'k', {
        fetchFn,
        timeoutMs: 100,
      });

      await vi.advanceTimersByTimeAsync(80);
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Only 20ms remain in the 100ms shared budget, so /v1/models must time out at t=100ms (not t=180ms).
      await vi.advanceTimersByTimeAsync(20);
      const res = await probePromise;
      expect(res).toEqual({ ok: false, kind: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('measures latency from /models and ignores timeout during checkAuthOnce within shared budget', async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              setTimeout(() => resolve(jsonResponse({ data: [{ id: 'qwen-3.gguf' }] })), 60);
            })
        )
        .mockImplementationOnce(
          (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            })
        );

      const probePromise = probeCustomEndpoint('https://llama.trycloudflare.com/v1', 'k', {
        fetchFn,
        timeoutMs: 100,
      });

      await vi.advanceTimersByTimeAsync(60);
      expect(fetchFn).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(40);
      const res = await probePromise;
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.latencyMs).toBe(60);
        expect(res.models).toEqual(['qwen-3.gguf']);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports timeout and rethrows caller aborts', async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });

    const timedOut = await probeCustomEndpoint('https://demo.trycloudflare.com/v1', '', {
      fetchFn: hangingFetch,
      timeoutMs: 15,
    });
    expect(timedOut).toEqual({ ok: false, kind: 'timeout' });

    const caller = new AbortController();
    const promise = probeCustomEndpoint('https://demo.trycloudflare.com/v1', '', {
      fetchFn: hangingFetch,
      signal: caller.signal,
      timeoutMs: 5000,
    });
    caller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reports network errors cleanly', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    const res = await probeCustomEndpoint('https://demo.trycloudflare.com/v1', '', { fetchFn });
    expect(res).toEqual({ ok: false, kind: 'network', detail: 'Failed to fetch' });
  });
});
