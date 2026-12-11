import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fromOpenAICompatible } from '../../../src/adapters/openai/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { createMockClient, FakeApiError, jsonResponse } from '../../helpers.js';
import {
  startRealSdkServer,
  type RealSdkServer,
  type ScriptedResponse,
} from '../../realSdkServer.js';

import type { RateLimiterAdapter } from '../../../src/rateLimit.js';

/**
 * `quota_exceeded` is retryable but should no longer count toward the
 * circuit breaker, while a real provider failure (`server_error`) still
 * does, at the same threshold. This is exercised as a real call through
 * `VernLLM`, not just at the `LLMError` unit level, since it's the seam
 * every breaker decision downstream depends on.
 */
describe('countsTowardBreaker end to end', () => {
  it('a target repeatedly rejected with quota_exceeded does not open its circuit', async () => {
    const { client } = createMockClient([
      jsonResponse({ answer: 'unused, reserveUsage throws first' }),
    ]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 0,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 2, cooldownMs: 10_000 },
    });

    for (let i = 0; i < 3; i++) {
      await expect(
        llm.call({
          userContent: 'hello',
          reserveUsage: async () => {
            throw new Error('over quota');
          },
        }),
      ).rejects.toMatchObject({ type: 'quota_exceeded' });
    }

    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('a target repeatedly rejected with a real server_error still opens its circuit at the same threshold', async () => {
    const { client } = createMockClient([
      new FakeApiError('down', 500),
      new FakeApiError('down', 500),
    ]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 0,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 2, cooldownMs: 10_000 },
    });

    await expect(llm.call({ userContent: 'hello' })).rejects.toMatchObject({ type: 'api' });
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');

    await expect(llm.call({ userContent: 'hello' })).rejects.toMatchObject({ type: 'api' });
    expect(llm.getCircuitStates()[0]?.state).toBe('open');
  });

  it('a successful call still works normally alongside a configured breaker and reserveUsage', async () => {
    const { client } = createMockClient([jsonResponse({ answer: 'ok' })]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 0,
      circuitBreaker: { threshold: 2, cooldownMs: 10_000 },
    });

    const result = await llm.call({ userContent: 'hello' });
    expect(result).toBeDefined();
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('a limiter whose backing store is down never opens the provider circuit', async () => {
    const { client, create } = createMockClient([jsonResponse({ answer: 'unused' })]);

    const unreachable: RateLimiterAdapter = {
      estimate: () => 1,
      acquire: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
      },
      signalRateLimit: () => {},
      reactToRateLimitHint: () => {},
    };

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 0,
      baseDelayMs: 1,
      rateLimit: unreachable,
      circuitBreaker: { threshold: 2, cooldownMs: 10_000 },
    });

    for (let i = 0; i < 4; i++) {
      await expect(llm.call({ userContent: 'hello' })).rejects.toMatchObject({
        cause: expect.objectContaining({ message: 'connect ECONNREFUSED 127.0.0.1:6379' }),
      });
    }

    expect(create).not.toHaveBeenCalled();
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('a limiter failure on a retry still leaves the breaker alone after a provider failure', async () => {
    const { client } = createMockClient([new FakeApiError('down', 503)]);
    let calls = 0;

    const flaky: RateLimiterAdapter = {
      estimate: () => 1,
      acquire: async () => {
        calls += 1;
        if (calls > 1) throw new Error('redis gone');
        return { release: () => {}, waitedMs: 0 };
      },
      signalRateLimit: () => {},
      reactToRateLimitHint: () => {},
    };

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 1,
      baseDelayMs: 1,
      rateLimit: flaky,
      circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    });

    await expect(llm.call({ userContent: 'hello' })).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'redis gone' }),
    });
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });
});

/**
 * An account with no credit is never retried, but it fails every call until it is topped up, so
 * the breaker still opens on it and later calls skip it. Driven through the real OpenAI SDK, since
 * the adapter is what recognises the quota 429.
 */
describe('countsTowardBreaker for an exhausted provider quota', () => {
  const servers: RealSdkServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.allSettled(servers.splice(0).map((server) => server.close()));
  });

  const quotaExhausted: ScriptedResponse = {
    status: 429,
    body: {
      error: {
        message: 'You exceeded your current quota.',
        type: 'insufficient_quota',
        param: null,
        code: 'insufficient_quota',
      },
    },
  };

  const answer = (content: string): ScriptedResponse => ({
    body: {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'gpt-test',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
  });

  async function openaiTarget(...responses: ScriptedResponse[]) {
    const server = await startRealSdkServer(responses);
    servers.push(server);
    const client = fromOpenAICompatible(
      new OpenAI({ apiKey: 'test-key', baseURL: `${server.url}/v1`, maxRetries: 0 }),
    );
    return { server, client };
  }

  const cooldownMs = 10_000;
  const hi = { userContent: 'hi', jsonMode: false } as const;

  it('opens after threshold calls, then sends later calls straight to the fallback', async () => {
    const primary = await openaiTarget(quotaExhausted);
    const fallback = await openaiTarget(answer('from fallback'));

    const llm = new VernLLM({
      client: primary.client,
      model: 'gpt-test',
      maxRetries: 3,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 2, cooldownMs },
      fallback: { client: fallback.client, model: 'gpt-test' },
    });

    await expect(llm.call(hi)).resolves.toBe('from fallback');
    expect(llm.getCircuitState()).toBe('closed');
    await expect(llm.call(hi)).resolves.toBe('from fallback');
    expect(llm.getCircuitState()).toBe('open');

    await expect(llm.call(hi)).resolves.toBe('from fallback');

    // One request per call while closed, none once the circuit is open.
    expect(primary.server.requests).toHaveLength(2);
    expect(fallback.server.requests).toHaveLength(3);
    expect(llm.getFailureBreakdown()).toEqual({ provider_quota_exhausted: 2 });
  });

  it('closes again once a half-open trial finds the account topped up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const primary = await openaiTarget(quotaExhausted, quotaExhausted, answer('from primary'));
    const fallback = await openaiTarget(answer('from fallback'));

    const llm = new VernLLM({
      client: primary.client,
      model: 'gpt-test',
      maxRetries: 3,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 2, cooldownMs },
      fallback: { client: fallback.client, model: 'gpt-test' },
    });

    await llm.call(hi);
    await llm.call(hi);
    expect(llm.getCircuitState()).toBe('open');

    vi.setSystemTime(Date.now() + cooldownMs);

    await expect(llm.call(hi)).resolves.toBe('from primary');
    expect(llm.getCircuitState()).toBe('closed');
    expect(primary.server.requests).toHaveLength(3);
  });

  it('without a fallback, reports circuit_open once open while the breakdown keeps the reason', async () => {
    const primary = await openaiTarget(quotaExhausted);

    const llm = new VernLLM({
      client: primary.client,
      model: 'gpt-test',
      maxRetries: 3,
      baseDelayMs: 1,
      logger: 'silent',
      circuitBreaker: { threshold: 2, cooldownMs },
    });

    for (let i = 0; i < 2; i++) {
      await expect(llm.call(hi)).rejects.toMatchObject({ code: 'provider_quota_exhausted' });
    }

    await expect(llm.call(hi)).rejects.toMatchObject({
      type: 'circuit_open',
      code: 'circuit_cooling_down',
    });
    expect(primary.server.requests).toHaveLength(2);
    expect(llm.getFailureBreakdown()).toEqual({ provider_quota_exhausted: 2 });
  });
});
