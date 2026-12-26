import { describe, expect, it } from 'vitest';

import { type LLMError } from '../../../src/types/errors.js';
import { type AttemptContext, type VernLLMMiddleware } from '../../../src/types/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import {
  createMockClient,
  createMockStreamingClient,
  FakeApiError,
  textResponse,
} from '../../helpers.js';
import { CALL } from './middleware.int.helpers.js';

describe('middleware dispatch', () => {
  it('runs once per real attempt across retries and fallback, nested inside wrap, after transform', async () => {
    const { client: primary, calls: primaryCalls } = createMockClient([
      new FakeApiError('down', 500),
      new FakeApiError('still down', 500),
    ]);
    const { client: fallback } = createMockClient([textResponse('from fallback')]);
    primary.adapter = { name: 'openai-compatible', provider: 'openai' };
    const trace: string[] = [];
    const contexts: AttemptContext[] = [];

    const observer: VernLLMMiddleware = {
      name: 'observer',
      transform: (_request, ctx) => {
        trace.push(`transform:${ctx.requestedProvider}:${ctx.attempt}`);
        return {};
      },
      wrap: async (_request, next) => {
        trace.push('wrap:start');
        const result = await next();
        trace.push('wrap:end');
        return result;
      },
      dispatch: async (_request, next, ctx) => {
        contexts.push(ctx);
        trace.push(`dispatch:${ctx.requestedProvider}:${ctx.attempt}`);
        try {
          await next();
          trace.push('dispatch:ok');
        } catch (error) {
          trace.push(`dispatch:failed:${(error as LLMError).status}`);
          throw error;
        }
      },
    };

    const llm = new VernLLM({
      client: primary,
      model: 'primary-model',
      maxRetries: 1,
      baseDelayMs: 1,
      logger: 'silent',
      fallback: { client: fallback, model: 'fallback-model', name: 'backup' },
      middleware: [observer],
    });

    await expect(llm.call(CALL)).resolves.toBe('from fallback');

    expect(primaryCalls).toHaveLength(2);
    expect(trace).toEqual([
      'wrap:start',
      'transform:primary:1',
      'dispatch:primary:1',
      'dispatch:failed:500',
      'transform:primary:2',
      'dispatch:primary:2',
      'dispatch:failed:500',
      'transform:backup:1',
      'dispatch:backup:1',
      'dispatch:ok',
      'wrap:end',
    ]);
    expect(contexts.map((ctx) => ctx.adapter)).toEqual([
      { name: 'openai-compatible', provider: 'openai' },
      { name: 'openai-compatible', provider: 'openai' },
      { name: 'custom' },
    ]);
    expect(contexts.map((ctx) => ctx.isFallbackAttempt)).toEqual([false, false, true]);
  });

  it('a dispatch that never calls next fails the call before any real request, and never counts toward the breaker', async () => {
    const { client, create } = createMockClient([textResponse('never')]);
    const { client: fallback, create: fallbackCreate } = createMockClient([textResponse('never')]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 2,
      circuitBreaker: { threshold: 1 },
      logger: 'silent',
      fallback: { client: fallback, model: 'fallback-model' },
      middleware: [{ name: 'skipper', dispatch: async () => {} }],
    });

    await expect(llm.call(CALL)).rejects.toMatchObject({
      type: 'invalid_params',
      code: 'middleware_threw',
    });

    expect(create).not.toHaveBeenCalled();
    expect(fallbackCreate).not.toHaveBeenCalled();
    expect(llm.getCircuitState()).toBe('closed');
  });
});

describe('ctx.requestSent', () => {
  const run = async (stream: boolean, abort: boolean) => {
    const seen: (boolean | undefined)[] = [];
    const elsewhere: unknown[] = [];
    const controller = new AbortController();
    const { client } = createMockClient([textResponse('ok')]);
    const streaming = createMockStreamingClient([
      () =>
        (async function* () {
          yield { type: 'text-delta' as const, delta: 'ok' };
        })(),
    ]);
    const probe: VernLLMMiddleware = {
      name: 'probe',
      transform: (_request, ctx) => {
        elsewhere.push(ctx.requestSent);
        return {};
      },
      dispatch: async (_request, next, ctx) => {
        seen.push(ctx.requestSent!());
        if (abort) controller.abort();
        try {
          await next();
        } finally {
          seen.push(ctx.requestSent!());
        }
      },
    };
    const llm = new VernLLM({
      client: stream ? streaming.client : client,
      model: 'm',
      maxRetries: 0,
      logger: 'silent',
      middleware: [probe],
    });
    const made = await llm
      .call({ ...CALL, stream, signal: controller.signal } as never)
      .catch((error: unknown) => error);
    if (abort) expect(made).toMatchObject({ type: 'aborted' });
    else expect(made).not.toBeInstanceOf(Error);
    expect(elsewhere).toEqual([undefined]);
    return seen;
  };

  it.each([false, true])('turns true once the client has the request (stream: %s)', async (s) => {
    expect(await run(s, false)).toEqual([false, true]);
  });

  it.each([false, true])('stays false when aborted before that (stream: %s)', async (s) => {
    expect(await run(s, true)).toEqual([false, false]);
  });
});
