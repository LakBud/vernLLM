import { describe, expect, it } from 'vitest';

import { LLMError } from '../../../src/types/errors.js';
import { VernLLM } from '../../../src/vernLLM.js';
import {
  createMockClient,
  createMockStreamingClient,
  FakeApiError,
  jsonResponse,
  textResponse,
} from '../../helpers.js';

import type { VernLLMMiddleware, VernLLMOptions } from '../../../src/index.js';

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

  it('counts the 503 when the client itself aborts the retry', async () => {
    const { llm } = build([new FakeApiError('down', 503), new LLMError('stopped', 'aborted')]);

    await expect(llm.call(call)).rejects.toMatchObject({ type: 'aborted' });
    expect(llm.getFailureBreakdown()).toEqual({ server_error: 1 });
  });

  describe('a provider answer hidden by an abort', () => {
    /** Aborts the call from a dispatch hook once attempt `last` has its answer. */
    const abortAfter = (last: number) => {
      const controller = new AbortController();
      let sent = 0;
      const middleware: VernLLMMiddleware[] = [
        {
          name: 'abort-after',
          dispatch: async (_request, next) => {
            sent += 1;
            try {
              await next();
            } finally {
              if (sent === last) controller.abort();
            }
          },
        },
      ];
      return { signal: controller.signal, middleware };
    };
    const down = () => new FakeApiError('down', 503);

    it.each([
      ['a 400', new FakeApiError('bad request', 400), {}],
      ['a malformed 200', textResponse('{bad'), {}],
      ['a 500', new FakeApiError('broken', 500), { server_error: 1 }],
      ['a refused connection', refused(), { connection_failed: 1 }],
    ])('judges %s over the 503 before it', async (_name, answer, breakdown) => {
      const { signal, middleware } = abortAfter(2);
      const { llm, create } = build([down(), answer], { middleware });

      await expect(llm.call({ ...call, jsonMode: true, signal })).rejects.toMatchObject({
        type: 'aborted',
      });
      expect(create).toHaveBeenCalledTimes(2);
      expect(llm.getFailureBreakdown()).toEqual(breakdown);
      expect(llm.getCircuitState()).toBe(Object.keys(breakdown).length > 0 ? 'open' : 'closed');
    });

    it.each([
      ['a 400', new FakeApiError('bad request', 400), {}],
      ['an empty stream', [], { empty_response: 1 }],
    ])('judges %s for a stream too', async (_name, answer, breakdown) => {
      const { signal, middleware } = abortAfter(2);
      const { client } = createMockStreamingClient([down(), answer]);
      const { llm } = build([], { client, middleware });

      await expect(llm.call({ ...call, stream: true, signal })).rejects.toMatchObject({
        type: 'aborted',
      });
      expect(llm.getFailureBreakdown()).toEqual(breakdown);
    });

    it('releases a half open trial the latest answer does not count against', async () => {
      const { signal, middleware } = abortAfter(2);
      const { llm } = build([down(), new FakeApiError('bad request', 400), jsonResponse('ok')], {
        middleware,
        circuitBreaker: { threshold: 1, cooldownMs: 20 },
      });
      llm.openCircuit();
      await new Promise((resolve) => setTimeout(resolve, 40));

      await expect(llm.call({ ...call, signal })).rejects.toMatchObject({ type: 'aborted' });
      await expect(llm.call(call)).resolves.toBeDefined();
    });

    it('judges a status that arrives after the abort', async () => {
      const controller = new AbortController();
      const { llm } = build([
        down(),
        () => {
          controller.abort();
          throw new FakeApiError('bad request', 400);
        },
      ]);

      await expect(llm.call({ ...call, signal: controller.signal })).rejects.toMatchObject({
        type: 'aborted',
      });
      expect(llm.getCircuitState()).toBe('closed');
    });

    it('keeps the 503 when the abort ends the retry before any answer', async () => {
      const controller = new AbortController();
      const { llm } = build([
        down(),
        () => {
          controller.abort();
          throw new DOMException('This operation was aborted', 'AbortError');
        },
      ]);

      await expect(llm.call({ ...call, signal: controller.signal })).rejects.toMatchObject({
        type: 'aborted',
      });
      expect(llm.getFailureBreakdown()).toEqual({ server_error: 1 });
    });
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

    it('ignores the history an adapter error kept from another call', async () => {
      const denied = new LLMError('denied', 'rate_limited', { code: 'retry_budget_exhausted' });
      // Lets each target retry once, then denies with the same error every time.
      const cachedBudget = () => {
        let checks = 0;
        return {
          recordAttempt: () => {},
          assertAvailable: () => {
            if (++checks % 2 === 0) throw denied;
          },
        };
      };
      const breaker = { threshold: 1, cooldownMs: 10_000 };
      const { llm } = build([refused(), refused(), new FakeApiError('down', 503), refused()], {
        maxRetries: 2,
        circuitBreaker: breaker,
        retryBudget: cachedBudget(),
        fallback: {
          client: createMockClient([refused()]).client,
          model: 'other-model',
          maxRetries: 2,
          baseDelayMs: 1,
          circuitBreaker: breaker,
          retryBudget: cachedBudget(),
        },
      });
      const states = () => llm.getCircuitStates().map(({ state }) => state);

      await expect(llm.call(call)).rejects.toMatchObject({ code: 'network_unavailable' });
      expect(states()).toEqual(['closed', 'closed']);

      // The primary answered this time, so the machine is not offline.
      await expect(llm.call(call)).rejects.toMatchObject({ code: 'fallback_exhausted' });
      expect(states()).toEqual(['open', 'open']);
    });

    it('counts for nobody when the machine is offline', async () => {
      const { llm } = build([refused()], fallbackTo([refused()]));
      await expect(llm.call(call)).rejects.toMatchObject({ code: 'network_unavailable' });
      expect(llm.getCircuitStates().map(({ state }) => state)).toEqual(['closed', 'closed']);
    });
  });
});
