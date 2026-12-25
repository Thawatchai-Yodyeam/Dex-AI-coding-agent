import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '../../../types/agent';
import type { TurnContext } from '../types';
import {
  chatBaseUrl,
  keepsReasoningContent,
  outgoingMessages,
  reasoningParams,
  runOpenAITurn,
} from './openai';

describe('reasoningParams', () => {
  it('passes the effort straight through for OpenAI', () => {
    expect(reasoningParams('openai', 'gpt-6.1-sol', 'xhigh')).toEqual({ reasoning_effort: 'xhigh' });
    expect(reasoningParams('openai', 'gpt-6.1-sol', 'none')).toEqual({ reasoning_effort: 'none' });
  });

  it('toggles DeepSeek thinking and sets its effort', () => {
    expect(reasoningParams('deepseek', 'deepseek-flash', 'none')).toEqual({ thinking: { type: 'disabled' } });
    expect(reasoningParams('deepseek', 'deepseek-v4-pro', 'max')).toEqual({
      thinking: { type: 'enabled' },
      reasoning_effort: 'max',
    });
  });

  it('uses reasoning_effort for qwen3.8-max and thinking_budget for other Qwen models', () => {
    expect(reasoningParams('qwen', 'qwen3.8-max', 'none')).toEqual({ enable_thinking: false });
    expect(reasoningParams('qwen', 'qwen3.8-max', 'xhigh')).toEqual({
      enable_thinking: true,
      reasoning_effort: 'xhigh',
      preserve_thinking: true,
    });
    expect(reasoningParams('qwen', 'qwen3.8-flash', 'low')).toEqual({
      enable_thinking: true,
      thinking_budget: 4096,
      preserve_thinking: true,
    });
  });
});

describe('chatBaseUrl', () => {
  it('normalises the custom endpoint URL and ignores fixed providers', () => {
    expect(chatBaseUrl('custom', ' http://localhost:11434/v1/ ')).toBe('http://localhost:11434/v1');
    expect(chatBaseUrl('custom', 'https://openrouter.ai/api/v1/chat/completions')).toBe('https://openrouter.ai/api/v1');
    expect(chatBaseUrl('custom', 'https://demo.trycloudflare.com/v1/models')).toBe('https://demo.trycloudflare.com/v1');
    expect(() => chatBaseUrl('custom', '')).toThrow(/Base URL/);
    expect(() => chatBaseUrl('custom', 'localhost:11434')).toThrow(/Base URL/);
    expect(chatBaseUrl('openai', 'http://ignored')).toBeUndefined();
    expect(reasoningParams('custom', 'llama3.3', 'none')).toEqual({ reasoning_effort: 'none' });
    expect(reasoningParams('custom', 'llama3.3', 'high')).toEqual({ reasoning_effort: 'high' });
    expect(reasoningParams('custom', 'llama3.3', 'xhigh')).toEqual({ reasoning_effort: 'xhigh' });
  });
});

describe('keepsReasoningContent', () => {
  it('keeps reasoning_content for DeepSeek, Qwen, and Custom unless explicitly disabled', () => {
    expect(keepsReasoningContent('deepseek')).toBe(true);
    expect(keepsReasoningContent('qwen')).toBe(true);
    expect(keepsReasoningContent('openai')).toBe(false);
    expect(keepsReasoningContent('custom')).toBe(true);
    expect(keepsReasoningContent('custom', undefined)).toBe(true);
    expect(keepsReasoningContent('custom', true)).toBe(true);
    expect(keepsReasoningContent('custom', false)).toBe(false);
  });
});

describe('outgoingMessages', () => {
  it('strips reasoning_content according to provider, keepReasoning, and turnStartIndex without mutating history', () => {
    const history = [
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Reply 1', reasoning_content: 'old thought' },
      { role: 'user', content: 'Turn 2' },
      { role: 'assistant', content: null, reasoning_content: 'step 0 thought', tool_calls: [{ id: 'c1' }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];

    // Custom with keepReasoning=true: strip prior turn (<3), keep current turn (>=3)
    const customKeep = outgoingMessages(history, 'custom', true, 3);
    expect('reasoning_content' in customKeep[1]).toBe(false);
    expect(customKeep[3].reasoning_content).toBe('step 0 thought');
    expect(history[1].reasoning_content).toBe('old thought');

    // Custom with keepReasoning=false: strip all
    const customDrop = outgoingMessages(history, 'custom', false, 3);
    expect('reasoning_content' in customDrop[1]).toBe(false);
    expect('reasoning_content' in customDrop[3]).toBe(false);

    // OpenAI: strip all
    const openaiMsgs = outgoingMessages(history, 'openai', false, 3);
    expect('reasoning_content' in openaiMsgs[1]).toBe(false);
    expect('reasoning_content' in openaiMsgs[3]).toBe(false);

    // Qwen: preserve across turns
    const qwenMsgs = outgoingMessages(history, 'qwen', true, 3);
    expect(qwenMsgs[1].reasoning_content).toBe('old thought');
    expect(qwenMsgs[3].reasoning_content).toBe('step 0 thought');
  });
});

function sseResponse(events: Record<string, unknown>[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function deltaEvent(delta: Record<string, unknown>): Record<string, unknown> {
  return { choices: [{ delta }] };
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    provider: 'custom',
    model: 'qwen3-coder',
    reasoningEffort: 'medium',
    language: 'en',
    autoPilot: false,
    cwd: 'd:\\Pokemon_cli',
    apiKeys: {
      google: '',
      anthropic: '',
      openai: 'sk-test',
      deepseek: '',
      qwen: '',
      custom: '',
    },
    permissionRules: [],
    customBaseUrl: 'http://localhost:8080/v1',
    ...overrides,
  };
}

function makeContext(overrides: {
  settings?: Partial<AppSettings>;
  history?: any[];
  tools?: TurnContext['tools'];
  runTool?: TurnContext['runTool'];
} = {}) {
  const textEvents: Array<{ chunk: string; fullText: string }> = [];
  const thoughtEvents: Array<{ chunk: string; fullThought: string }> = [];
  const onTextChunk = vi.fn((chunk: string, fullText: string) => {
    textEvents.push({ chunk, fullText });
  });
  const onThoughtChunk = vi.fn((chunk: string, fullThought: string) => {
    thoughtEvents.push({ chunk, fullThought });
  });

  const ctx: TurnContext = {
    settings: makeSettings(overrides.settings),
    apiKey: 'test-key',
    history: overrides.history ?? [],
    tools: overrides.tools ?? [],
    callbacks: {
      onTextChunk,
      onThoughtChunk,
      onToolStart: vi.fn(),
      onToolUpdate: vi.fn(),
      onRequestApproval: vi.fn(async () => 'once' as const),
    },
    systemPrompt: 'You are a helpful assistant.',
    runTool: overrides.runTool ?? vi.fn(async () => ({ ok: true })),
  };

  return { ctx, onTextChunk, onThoughtChunk, textEvents, thoughtEvents };
}

describe('runOpenAITurn streaming <think> and reasoning_content', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('extracts <think>...</think> split across chunks on custom endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ content: '<th' }),
        deltaEvent({ content: 'ink>st' }),
        deltaEvent({ content: 'ep 1</thi' }),
        deltaEvent({ content: 'nk>\n\nHe' }),
        deltaEvent({ content: 'llo!' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, thoughtEvents, textEvents } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Hi' });

    expect(result.text).toBe('Hello!');
    expect(thoughtEvents.at(-1)?.fullThought).toBe('step 1');
    expect(thoughtEvents.map((e) => e.chunk).join('')).toBe('step 1');
    expect(textEvents.at(-1)?.fullText).toBe('Hello!');
    expect(textEvents.map((e) => e.chunk).join('')).toBe('Hello!');
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: 'Hello!',
    });
    expect('reasoning_content' in ctx.history.at(-1)).toBe(false);
  });

  it('ignores empty <think> blocks (Qwen3 effort: none style) without emitting thought or reasoning_content', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ content: '<think>\n\n' }),
        deltaEvent({ content: '</think>\n\nQuick reply' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, onThoughtChunk } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Ping' });

    expect(result.text).toBe('Quick reply');
    expect(onThoughtChunk).not.toHaveBeenCalled();
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: 'Quick reply',
    });
    expect('reasoning_content' in ctx.history.at(-1)).toBe(false);
  });

  it('retroactively moves template-prefixed reasoning into thought on top-level </think>', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ content: 'Let me check' }),
        deltaEvent({ content: ' carefully</think>\n\nDone' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, thoughtEvents, textEvents } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Check this' });

    expect(result.text).toBe('Done');
    expect(thoughtEvents).toEqual([
      { chunk: 'Let me check carefully', fullThought: 'Let me check carefully' },
    ]);
    expect(textEvents).toEqual([
      { chunk: 'Let me check', fullText: 'Let me check' },
      { chunk: '', fullText: '' },
      { chunk: 'Done', fullText: 'Done' },
    ]);
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: 'Done',
    });
    expect('reasoning_content' in ctx.history.at(-1)).toBe(false);
  });

  it('preserves reasoning_content across tool loops on custom endpoints by default and omits it when customKeepReasoning is false', async () => {
    const makeToolResponses = () =>
      vi
        .fn()
        .mockResolvedValueOnce(
          sseResponse([
            deltaEvent({ reasoning_content: 'Need to inspect file.' }),
            deltaEvent({
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
                },
              ],
            }),
          ])
        )
        .mockResolvedValueOnce(
          sseResponse([
            deltaEvent({ content: '<think>Got the file.</think>\n\nAll good.' }),
          ])
        );

    // Default (customKeepReasoning undefined -> true)
    const fetchKeep = makeToolResponses();
    globalThis.fetch = fetchKeep as typeof fetch;

    const keepCase = makeContext({
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
      runTool: vi.fn(async () => ({ content: 'hello' })),
    });
    const keepResult = await runOpenAITurn(keepCase.ctx, { text: 'Read a.txt' });

    expect(keepResult.text).toBe('All good.');
    expect(fetchKeep).toHaveBeenCalledTimes(2);
    const secondBodyKeep = JSON.parse(String(fetchKeep.mock.calls[1][1]?.body));
    const assistantStep0Keep = secondBodyKeep.messages.find(
      (m: Record<string, unknown>) => m.role === 'assistant'
    );
    expect(assistantStep0Keep.reasoning_content).toBe('Need to inspect file.');
    // After the custom turn finishes, neither step 0 nor the final reply retains reasoning_content in history
    for (const msg of keepCase.ctx.history.filter((m) => m.role === 'assistant')) {
      expect('reasoning_content' in msg).toBe(false);
    }
    expect(keepCase.ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: 'All good.',
    });

    // Disabled (customKeepReasoning: false)
    const fetchDrop = makeToolResponses();
    globalThis.fetch = fetchDrop as typeof fetch;

    const dropCase = makeContext({
      settings: { customKeepReasoning: false },
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
      runTool: vi.fn(async () => ({ content: 'hello' })),
    });
    const dropResult = await runOpenAITurn(dropCase.ctx, { text: 'Read a.txt' });

    expect(dropResult.text).toBe('All good.');
    expect(fetchDrop).toHaveBeenCalledTimes(2);
    const secondBodyDrop = JSON.parse(String(fetchDrop.mock.calls[1][1]?.body));
    const assistantStep0Drop = secondBodyDrop.messages.find(
      (m: Record<string, unknown>) => m.role === 'assistant'
    );
    expect('reasoning_content' in assistantStep0Drop).toBe(false);
    expect('reasoning_content' in dropCase.ctx.history.at(-1)).toBe(false);
  });

  it('retains reasoning_content in history for Qwen across turns', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ reasoning_content: 'Qwen thought' }),
        deltaEvent({ content: 'Qwen answer' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx } = makeContext({
      settings: { provider: 'qwen', model: 'qwen3.8-max', customBaseUrl: undefined },
      history: [
        { role: 'user', content: 'Prev' },
        { role: 'assistant', content: 'Prev reply', reasoning_content: 'Prev thought' },
      ],
    });
    const result = await runOpenAITurn(ctx, { text: 'Next' });

    expect(result.text).toBe('Qwen answer');
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const prevAssistant = sentBody.messages.find(
      (m: Record<string, unknown>) => m.role === 'assistant'
    );
    expect(prevAssistant.reasoning_content).toBe('Prev thought');
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: 'Qwen answer',
      reasoning_content: 'Qwen thought',
    });
  });

  it('strips stale reasoning_content from prior history when customKeepReasoning is false or after switching to openai', async () => {
    const staleHistory = () => [
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Reply 1', reasoning_content: 'stale thought' },
    ];

    // Custom with customKeepReasoning: false
    const fetchCustomOff = vi.fn().mockResolvedValueOnce(
      sseResponse([deltaEvent({ content: 'Reply 2' })])
    );
    globalThis.fetch = fetchCustomOff as typeof fetch;

    const customOff = makeContext({
      settings: { provider: 'custom', customKeepReasoning: false },
      history: staleHistory(),
    });
    await runOpenAITurn(customOff.ctx, { text: 'Turn 2' });
    const bodyOff = JSON.parse(String(fetchCustomOff.mock.calls[0][1]?.body));
    const priorOff = bodyOff.messages.find((m: Record<string, unknown>) => m.role === 'assistant');
    expect(priorOff).toEqual({ role: 'assistant', content: 'Reply 1' });
    expect('reasoning_content' in priorOff).toBe(false);

    // Switched from custom/qwen to official openai
    const fetchOpenAI = vi.fn().mockResolvedValueOnce(
      sseResponse([deltaEvent({ content: 'OpenAI reply' })])
    );
    globalThis.fetch = fetchOpenAI as typeof fetch;

    const switched = makeContext({
      settings: { provider: 'openai', model: 'gpt-6.1-sol', customBaseUrl: undefined },
      history: staleHistory(),
    });
    await runOpenAITurn(switched.ctx, { text: 'Turn 2' });
    const bodyOpenAI = JSON.parse(String(fetchOpenAI.mock.calls[0][1]?.body));
    const priorOpenAI = bodyOpenAI.messages.find(
      (m: Record<string, unknown>) => m.role === 'assistant'
    );
    expect(priorOpenAI).toEqual({ role: 'assistant', content: 'Reply 1' });
    expect('reasoning_content' in priorOpenAI).toBe(false);
  });

  it('falls back to delta.reasoning when delta.reasoning_content is empty string', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ reasoning_content: '', reasoning: 'thought' }),
        deltaEvent({ content: 'Answer' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, thoughtEvents } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Hi' });

    expect(result.text).toBe('Answer');
    expect(thoughtEvents).toEqual([{ chunk: 'thought', fullThought: 'thought' }]);
  });

  it('disables <think> parsing for the step once native reasoning arrives so prose <think> stays visible', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ reasoning_content: 'Native reasoning.' }),
        deltaEvent({ content: 'Models use <think>mention</think> tags in raw mode.' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, thoughtEvents } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Explain tags' });

    expect(result.text).toBe('Models use <think>mention</think> tags in raw mode.');
    expect(thoughtEvents).toEqual([
      { chunk: 'Native reasoning.', fullThought: 'Native reasoning.' },
    ]);

    // Also flush any partial buffered tag when native reasoning arrives mid-stream
    const fetchMid = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ content: 'Wait <th' }),
        deltaEvent({ reasoning_content: 'Late thought' }),
        deltaEvent({ content: 'is <think>literal</think>' }),
      ])
    );
    globalThis.fetch = fetchMid as typeof fetch;

    const midCase = makeContext();
    const midResult = await runOpenAITurn(midCase.ctx, { text: 'Mid stream' });
    expect(midResult.text).toBe('Wait <this <think>literal</think>');
    expect(midCase.thoughtEvents).toEqual([
      { chunk: 'Late thought', fullThought: 'Late thought' },
    ]);
  });

  it('stores empty string content (never null) for unclosed <think> with no tool calls', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([deltaEvent({ content: '<think>cut off at max_tokens' })])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, thoughtEvents } = makeContext({
      settings: { customKeepReasoning: false },
    });
    const result = await runOpenAITurn(ctx, { text: 'Think long' });

    expect(result.text).toBe('');
    expect(thoughtEvents.at(-1)?.fullThought).toBe('cut off at max_tokens');
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: '',
    });
  });

  it('preserves step 0 fullText when step 1+ triggers retroactiveReasoning after a tool call', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          deltaEvent({ content: 'Checking file...' }),
          deltaEvent({
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
              },
            ],
          }),
        ])
      )
      .mockResolvedValueOnce(
        sseResponse([
          deltaEvent({ content: 'Inspecting output' }),
          deltaEvent({ content: ' carefully</think>\n\nFinal answer.' }),
        ])
      );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, textEvents, thoughtEvents } = makeContext({
      tools: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object' } }],
      runTool: vi.fn(async () => ({ content: 'data' })),
    });
    const result = await runOpenAITurn(ctx, { text: 'Check a.txt' });

    expect(result.text).toBe('Checking file...\n\nFinal answer.');
    expect(thoughtEvents).toEqual([
      { chunk: 'Inspecting output carefully', fullThought: 'Inspecting output carefully' },
    ]);
    // Reset event during step 1 restores step 0's text instead of wiping to ''
    expect(textEvents).toContainEqual({ chunk: '', fullText: 'Checking file...' });
    expect(textEvents.at(-1)?.fullText).toBe('Checking file...\n\nFinal answer.');
  });

  it('resets ThinkTagParser cleanly on mid-stream retry after partial <think>', async () => {
    vi.useFakeTimers();
    try {
      const encoder = new TextEncoder();
      let sent = false;
      const failingStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify(deltaEvent({ content: '<think>partial' }))}\n\n`)
            );
          } else {
            controller.error(new TypeError('network error'));
          }
        },
      });
      const failingResponse = new Response(failingStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(failingResponse)
        .mockResolvedValueOnce(
          sseResponse([
            deltaEvent({ content: '<think>clean thought</think>\n\nRecovered answer' }),
          ])
        );
      globalThis.fetch = fetchMock as typeof fetch;

      const { ctx, thoughtEvents, textEvents } = makeContext();
      const turnPromise = runOpenAITurn(ctx, { text: 'Retry me' });
      await vi.advanceTimersByTimeAsync(5000);
      const result = await turnPromise;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.text).toBe('Recovered answer');
      expect(thoughtEvents).toEqual([
        { chunk: 'partial', fullThought: 'partial' },
        { chunk: '', fullThought: '' },
        { chunk: 'clean thought', fullThought: 'clean thought' },
      ]);
      expect(textEvents.at(-1)?.fullText).toBe('Recovered answer');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps <think> inside markdown inline code and fenced code blocks in visible text', async () => {
    const content = 'Inline `<think>example</think>` and:\n```xml\n<think>fenced</think>\n```\nDone.';
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ content: 'Inline `<think>example</think>` and:\n' }),
        deltaEvent({ content: '```xml\n<think>fenced</think>\n```\nDone.' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, onThoughtChunk } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Show syntax' });

    expect(result.text).toBe(content);
    expect(onThoughtChunk).not.toHaveBeenCalled();
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content,
    });
  });

  it('does not parse <think> tags on the official openai provider', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([deltaEvent({ content: '<think>literal</think>' })])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, onThoughtChunk } = makeContext({
      settings: { provider: 'openai', model: 'gpt-6.1-sol', customBaseUrl: undefined },
    });
    const result = await runOpenAITurn(ctx, { text: 'Echo' });

    expect(result.text).toBe('<think>literal</think>');
    expect(onThoughtChunk).not.toHaveBeenCalled();
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: '<think>literal</think>',
    });
  });

  it('flushes trailing partial < characters at end of stream into visible text', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      sseResponse([
        deltaEvent({ content: 'x ' }),
        deltaEvent({ content: '<' }),
      ])
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const { ctx, onThoughtChunk, textEvents } = makeContext();
    const result = await runOpenAITurn(ctx, { text: 'Compare' });

    expect(result.text).toBe('x <');
    expect(onThoughtChunk).not.toHaveBeenCalled();
    expect(textEvents.at(-1)?.fullText).toBe('x <');
    expect(ctx.history.at(-1)).toEqual({
      role: 'assistant',
      content: 'x <',
    });
  });
});
