import { describe, expect, it } from 'vitest';

import { LLMError } from '../../../src/types/errors.js';
import { VernLLM } from '../../../src/vernLLM.js';
import {
  createMockClient,
  createMockStreamingClient,
  FakeApiError,
  jsonResponse,
} from '../../helpers.js';

import type { VernLLMOptions } from '../../../src/index.js';

const refused = () => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
const noRetries = { windowMs: 60_000, minCalls: 1, retryRatio: 0 };
const call = { userContent: 'hello', jsonMode: false } as const;

function build(responses: unknown[], options: Partial<VernLLMOptions> = {}) {
  const { client, create } = createMockClient(responses as never);
  const llm = new VernLLM({
    client,
    model: 'test-model',
    maxRetries: 1,
    baseDelayMs: 1,
    circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    ...options,
  });
  return { llm, create };
}

/**
 * VernLLM can stop a retry before the provider answers it: the limiter rejects it, or the caller's
 * deadline or signal ends it. The caller gets that error, the breaker judges the last real answer.
 */
describe('breaker outcome of a call whose retry VernLLM stopped', () => {
  it('counts the 503 when the limiter rejects the retry', async () => {
    const { llm, create } = build([new FakeApiError('down', 503)], {
      rateLimit: { requestsPerMinute: 1, maxQueueMs: 10 },
    });

    await expect(llm.call(call)).rejects.toMatchObject({ code: 'rate_limit_queue_timeout' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(llm.getFailureBreakdown()).toEqual({ server_error: 1 });
    expect(llm.getCircuitState()).toBe('open');
  });

  it('counts the 503 when the deadline passes during the wait before a retry', async () => {
    const down = new FakeApiError('down', 503);
    Object.assign(down, { headers: { 'retry-after': '5' } });
    const { llm } = build([down]);

    await expect(llm.call({ ...call, deadlineMs: 20 })).rejects.toMatchObject({
      type: 'aborted',
      code: 'deadline_exceeded',
    });
    expect(llm.getFailureBreakdown()).toEqual({ server_error: 1 });
    expect(llm.getCircuitState()).toBe('open');
  });

  it('counts it for a stream too', async () => {
    const { client } = createMockStreamingClient([new FakeApiError('down', 503)]);
    const { llm } = build([], { client, retryBudget: noRetries });

    await expect(llm.call({ ...call, stream: true })).rejects.toMatchObject({
      code: 'retry_budget_exhausted',
    });
    expect(llm.getCircuitState()).toBe('open');
  });

  it('counts nothing when the provider never failed', async () => {
    const limited = build([jsonResponse('ok')], {
      rateLimit: { requestsPerMinute: 1, maxQueueMs: 10 },
    });
    await limited.llm.call(call);
    await expect(limited.llm.call(call)).rejects.toMatchObject({
      code: 'rate_limit_queue_timeout',
    });
    expect(limited.llm.getCircuitState()).toBe('closed');

    const controller = new AbortController();
    controller.abort();
    const aborted = build([jsonResponse('ok')]);
    await expect(aborted.llm.call({ ...call, signal: controller.signal })).rejects.toMatchObject({
      type: 'aborted',
    });
    expect(aborted.llm.getCircuitState()).toBe('closed');
  });

  it('looks past a failing limiter store to the last provider answer', async () => {
    let acquired = 0;
    const { llm } = build([new FakeApiError('down', 503)], {
      maxRetries: 2,
      rateLimit: {
        estimate: () => 1,
        acquire: async () => {
          if (acquired++ > 0) throw refused();
          return { waitedMs: 0, release: () => {} };
        },
        signalRateLimit: () => {},
        reactToRateLimitHint: () => {},
      },
    });

    await expect(llm.call(call)).rejects.toMatchObject({ code: 'connection_failed' });
    expect(acquired).toBe(3);
    expect(llm.getFailureBreakdown()).toEqual({ server_error: 1 });
  });

  it('keeps calls apart when an adapter throws one shared error', async () => {
    const denied = new LLMError('denied', 'rate_limited', { code: 'retry_budget_exhausted' });
    const retryBudget = {
      recordAttempt: () => {},
      assertAvailable: () => {
        throw denied;
      },
    };
    const { llm } = build([refused(), new FakeApiError('down', 503)], {
      retryBudget,
      circuitBreaker: { threshold: 9, cooldownMs: 10_000 },
    });

    await Promise.allSettled([llm.call(call), llm.call(call)]);
    expect(llm.getFailureBreakdown()).toEqual({ connection_failed: 1, server_error: 1 });
  });

  it('forgets a refused connection once its call has settled', async () => {
    const full = new LLMError('full', 'rate_limited', { code: 'rate_limit_queue_timeout' });
    let acquired = 0;
    const { llm, create } = build([refused()], {
      circuitBreaker: { threshold: 9, cooldownMs: 10_000 },
      rateLimit: {
        estimate: () => 1,
        acquire: async () => {
          if (acquired++ > 0) throw full;
          return { waitedMs: 0, release: () => {} };
        },
        signalRateLimit: () => {},
        reactToRateLimitHint: () => {},
      },
    });

    for (let i = 0; i < 3; i++) await expect(llm.call(call)).rejects.toBe(full);
    expect(create).toHaveBeenCalledTimes(1);
    expect(llm.getFailureBreakdown()).toEqual({ connection_failed: 1 });
  });

  describe('refused connections the budget stopped', () => {
    const fallbackTo = (responses: unknown[]) => ({
      retryBudget: noRetries,
      fallback: {
        client: createMockClient(responses as never).client,
        model: 'other-model',
        retryBudget: noRetries,
        circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
      },
    });

    it('counts for a lone target', async () => {
      const { llm } = build([refused()], { retryBudget: noRetries });
      await expect(llm.call(call)).rejects.toMatchObject({ code: 'retry_budget_exhausted' });
      expect(llm.getFailureBreakdown()).toEqual({ connection_failed: 1 });
    });

    it('counts for the primary when a fallback answers', async () => {
      const { llm } = build([refused()], fallbackTo([jsonResponse('ok')]));
      await llm.call(call);
      expect(llm.getCircuitStates().map(({ state }) => state)).toEqual(['open', 'closed']);
    });

    it('counts for nobody when the machine is offline', async () => {
      const { llm } = build([refused()], fallbackTo([refused()]));
      await expect(llm.call(call)).rejects.toMatchObject({ code: 'network_unavailable' });
      expect(llm.getCircuitStates().map(({ state }) => state)).toEqual(['closed', 'closed']);
    });
  });
});
