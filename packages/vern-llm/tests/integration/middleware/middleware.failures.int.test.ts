import { describe, expect, it, vi } from 'vitest';

import { LLMError } from '../../../src/types/errors.js';
import { FallbackExhaustedError } from '../../../src/types/fallback.js';
import { type VernLLMMiddleware } from '../../../src/types/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { createMockClient, createMockStreamingClient, textResponse } from '../../helpers.js';
import { CALL, fallbackChain } from './middleware.int.helpers.js';

describe('middleware failures', () => {
  it('a transform rejecting a bad request with invalid_params stops the real request from going out', async () => {
    const { client, create } = createMockClient([textResponse('should never be reached')]);

    const guard: VernLLMMiddleware = {
      name: 'guard',
      transform: (request) => {
        const hasSecret = request.messages.some(
          (message) => typeof message.content === 'string' && message.content.includes('SECRET'),
        );
        if (hasSecret) throw new LLMError('blocked: message contains a secret', 'invalid_params');
        return {};
      },
    };

    const llm = new VernLLM({ client, model: 'test-model', middleware: [guard] });

    await expect(
      llm.call({ userContent: 'here is a SECRET value', jsonMode: false }),
    ).rejects.toMatchObject({ type: 'invalid_params' });

    expect(create).not.toHaveBeenCalled();
  });

  it('a plain bug thrown by a middleware fails fast, is never retried, and never counts toward the breaker', async () => {
    const { client, create } = createMockClient([textResponse('would have worked')]);
    let transformRuns = 0;

    const buggy: VernLLMMiddleware = {
      name: 'buggy',
      transform: () => {
        transformRuns++;
        throw new Error('undefined is not a function');
      },
    };

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 3,
      baseDelayMs: 1,
      logger: 'silent',
      middleware: [buggy],
      circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
    });

    // Far past the single failure that would open a breaker counting real provider failures.
    for (let call = 0; call < 5; call++) {
      await expect(llm.call(CALL)).rejects.toMatchObject({
        type: 'invalid_params',
        code: 'middleware_threw',
      });
    }

    // One transform run per call: a deterministic bug is excluded from retry.
    expect(transformRuns).toBe(5);
    expect(create).not.toHaveBeenCalled();
    expect(llm.getCircuitState()).toBe('closed');
  });

  it('a transform refusing with content_blocked ends the call: no target is tried, no fallback, no breaker count', async () => {
    const chain = fallbackChain([textResponse('unused')], [textResponse('unused')]);

    const refuser: VernLLMMiddleware = {
      name: 'refuser',
      transform: () => {
        throw new LLMError(
          'Call blocked: content refused by middleware "refuser"',
          'invalid_params',
          {
            code: 'content_blocked',
          },
        );
      },
    };

    const llm = new VernLLM({
      ...chain.options,
      middleware: [refuser],
      circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
    });

    for (let call = 0; call < 3; call++) {
      await expect(llm.call(CALL)).rejects.toMatchObject({
        type: 'invalid_params',
        code: 'content_blocked',
        retryable: false,
      });
    }

    expect(chain.primary.create).not.toHaveBeenCalled();
    expect(chain.fallback.create).not.toHaveBeenCalled();
    expect(llm.getCircuitState()).toBe('closed');
  });

  it('a wrap refusing the answer it got fails the call with content_blocked, with no fallback and no breaker count', async () => {
    const chain = fallbackChain([textResponse('the answer')], [textResponse('unused')]);

    const refuser: VernLLMMiddleware = {
      name: 'refuser',
      wrap: async (_request, next) => {
        await next();
        throw new LLMError(
          'Call blocked: content refused by middleware "refuser"',
          'invalid_params',
          {
            code: 'content_blocked',
          },
        );
      },
    };

    const llm = new VernLLM({
      ...chain.options,
      middleware: [refuser],
      circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
    });

    await expect(llm.call(CALL)).rejects.toMatchObject({
      type: 'invalid_params',
      code: 'content_blocked',
    });

    expect(chain.primary.create).toHaveBeenCalledTimes(1);
    expect(chain.fallback.create).not.toHaveBeenCalled();
    expect(llm.getCircuitState()).toBe('closed');
  });

  it('duplicate tool names added by two middleware stop the chain on the first target, naming the offender', async () => {
    const chain = fallbackChain([textResponse('unused')], [textResponse('unused')]);
    const addSharedTool = (name: string, priority: number): VernLLMMiddleware => ({
      name,
      priority,
      transform: () => ({
        addTools: [
          { type: 'function', function: { name: 'shared', description: name, parameters: {} } },
        ],
      }),
    });

    const llm = new VernLLM({
      ...chain.options,
      middleware: [addSharedTool('tool-a', 0), addSharedTool('tool-b', 1)],
    });

    const outcome = await llm.call(CALL).catch((error: unknown) => error);

    // Caller input is rejected the same way on every target, so the chain stops instead of
    // repeating it on the fallback.
    expect(outcome).toBeInstanceOf(LLMError);
    expect(outcome).not.toBeInstanceOf(FallbackExhaustedError);
    expect(outcome).toMatchObject({ type: 'invalid_params', code: 'duplicate_tool_names' });
    expect((outcome as LLMError).message).toContain('tool-b');
    expect(chain.primary.create).not.toHaveBeenCalled();
    expect(chain.fallback.create).not.toHaveBeenCalled();
  });

  it('a slow enabled() times out per middlewareTimeoutMs and the middleware is treated as disabled', async () => {
    const { client, calls } = createMockClient([textResponse('hi')]);
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const slow: VernLLMMiddleware = {
      name: 'slow-flag-check',
      enabled: () => new Promise(() => {}),
      transform: () => ({ addMessages: [{ role: 'user', content: 'should never appear' }] }),
    };

    const llm = new VernLLM({
      client,
      model: 'test-model',
      middleware: [slow],
      middlewareTimeoutMs: 20,
      logger,
    });

    await expect(llm.call(CALL)).resolves.toBe('hi');

    expect(calls[0]!.messages.some((message) => message.content === 'should never appear')).toBe(
      false,
    );
    expect(logger.error).toHaveBeenCalledWith(
      '[VernLLM] middleware "slow-flag-check".enabled threw or timed out, treating as disabled',
      expect.objectContaining({ message: expect.any(String) }),
    );
  });

  const passThrough: VernLLMMiddleware = {
    name: 'trace',
    wrap: (_request, next) => next(),
  };

  const layers: Record<string, VernLLMMiddleware[]> = {
    'a wrap': [passThrough],
    'a rerunning wrap': [{ ...passThrough, reruns: true }],
    'nested wraps': [passThrough, { ...passThrough, name: 'inner' }],
    'a dispatch and a transform': [
      {
        name: 'observer',
        transform: () => ({}),
        dispatch: (_request, next) => next(),
      },
    ],
  };

  const paths: Record<string, (llm: VernLLM) => Promise<unknown>> = {
    call: (llm) => llm.call(CALL),
    cachedCall: (llm) => llm.cachedCall({ cacheKey: 'key', ttl: 60, call: CALL }),
    'a stream': (llm) => llm.call({ ...CALL, stream: true }),
    'a cached stream': (llm) =>
      llm.cachedCall({ cacheKey: 'key', ttl: 60, call: { ...CALL, stream: true } }),
  };

  const failureOf = async (
    run: (llm: VernLLM) => Promise<unknown>,
    middleware: VernLLMMiddleware[],
  ) => {
    const { client } = createMockClient([new Error('Premature close')]);
    client.chat.completions.createStream = createMockStreamingClient([
      new Error('Premature close'),
    ]).client.chat.completions.createStream;
    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 2,
      baseDelayMs: 1,
      logger: 'silent',
      middleware,
    });
    const error = (await run(llm).catch((thrown: unknown) => thrown)) as LLMError;
    const { type, code, retryable, countsTowardBreaker, message } = error;

    return {
      type,
      code,
      retryable,
      countsTowardBreaker,
      message,
      attempts: error.attempts?.length,
    };
  };

  describe.each(Object.entries(paths))(
    'an unclassified provider failure through %s',
    (_path, run) => {
      it.each(Object.entries(layers))('is unchanged by %s', async (_layer, middleware) => {
        const bare = await failureOf(run, []);

        expect(bare).toMatchObject({
          type: 'unknown',
          retryable: true,
          countsTowardBreaker: true,
        });
        await expect(failureOf(run, middleware)).resolves.toEqual(bare);
      });
    },
  );

  it.each(['transform', 'wrap', 'dispatch'] as const)(
    'an unknown LLMError thrown by %s itself passes through as it is',
    async (hook) => {
      const own = new LLMError('mine', 'unknown');
      const thrower = () => {
        throw own;
      };
      const { client, create } = createMockClient([textResponse('unused')]);
      const llm = new VernLLM({
        client,
        model: 'test-model',
        logger: 'silent',
        middleware: [{ name: 'thrower', [hook]: thrower }],
      });

      await expect(llm.call(CALL)).rejects.toBe(own);
      expect(own).toMatchObject({
        type: 'unknown',
        code: undefined,
        retryable: true,
      });
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('an abort seen through a wrap is still reported as aborted', async () => {
    const controller = new AbortController();
    const { client } = createMockClient([
      () => {
        controller.abort();
        throw new Error('Premature close');
      },
    ]);
    const llm = new VernLLM({
      client,
      model: 'test-model',
      logger: 'silent',
      middleware: [passThrough],
    });

    await expect(llm.call({ ...CALL, signal: controller.signal })).rejects.toMatchObject({
      type: 'aborted',
    });
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const slowRule = (timeoutMs?: number): VernLLMMiddleware => ({
    name: 'rule',
    timeoutMs,
    enabled: async () => {
      await sleep(10);
      return true;
    },
    transform: async () => {
      await sleep(10);
      return { messages: [{ role: 'system', content: 'SAFETY RULE' }] };
    },
  });

  // `setTimeout` runs anything it can't hold after about 1ms.
  it.each([Number.POSITIVE_INFINITY, 2_147_483_648, Number.MAX_SAFE_INTEGER])(
    'a middleware timeout of %s never cuts a slow middleware off',
    async (timeoutMs) => {
      for (const [instance, entry] of [
        [timeoutMs, undefined],
        [1, timeoutMs],
      ] as const) {
        const { client, calls } = createMockClient([textResponse('ok')]);
        const llm = new VernLLM({
          client,
          model: 'test-model',
          logger: 'silent',
          middlewareTimeoutMs: instance,
          middleware: [slowRule(entry)],
        });

        await expect(llm.call(CALL)).resolves.toBe('ok');
        expect(calls[0]!.messages[0]!.content).toBe('SAFETY RULE');
      }
    },
  );

  it('rejects a NaN middleware timeout at construction, naming where it is', () => {
    const { client } = createMockClient([textResponse('unused')]);
    const options = { client, model: 'test-model' };

    expect(() => new VernLLM({ ...options, middlewareTimeoutMs: Number.NaN })).toThrow(
      new RangeError('middlewareTimeoutMs must be a number, got NaN'),
    );
    expect(() => new VernLLM({ ...options, middleware: [slowRule(Number.NaN)] })).toThrow(
      new RangeError('middleware "rule" timeoutMs must be a number, got NaN'),
    );
    expect(() => new VernLLM({ ...options, middleware: [{ timeoutMs: Number.NaN }] })).toThrow(
      'middleware "[0]" timeoutMs must be a number, got NaN',
    );
  });
});

describe('a fallbackOn hook that cannot answer', () => {
  const down = Object.assign(new Error('down'), { status: 503 });
  const secret = 'sk-secret';
  const hooks: Array<[string, () => never]> = [
    [
      'threw',
      () => {
        throw new Error(secret);
      },
    ],
    ['returned a promise', (() => Promise.reject(new Error(secret))) as unknown as () => never],
  ];

  describe.each(hooks)('one that %s', (problem, fallbackOn) => {
    const run = (error: Error, stream: boolean) => {
      const warn = vi.fn();
      const primary = createMockStreamingClient([error]);
      primary.client.chat.completions.create = () => Promise.reject(error);
      const fallback = createMockStreamingClient([[{ type: 'text-delta', delta: 'ok' }]]);
      fallback.client.chat.completions.create = () => Promise.resolve(textResponse('ok'));
      const llm = new VernLLM({
        client: primary.client,
        model: 'm',
        maxRetries: 0,
        fallback: { client: fallback.client, model: 'b' },
        fallbackOn,
        logger: { debug: () => {}, warn, error: () => {} },
      });
      const answer = stream
        ? llm.call({ ...CALL, stream: true }).then(({ finalResult }) => finalResult)
        : llm.call(CALL);

      return { answer, warn };
    };

    it.each([false, true])(
      'leaves the default policy to try the fallback (stream %s)',
      async (stream) => {
        const { answer, warn } = run(down, stream);

        await expect(answer).resolves.toBe('ok');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`fallbackOn ${problem}`));
        expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
      },
    );

    it('keeps the provider error where the default policy stops', async () => {
      const { answer } = run(new LLMError('no', 'quota_exceeded'), false);

      await expect(answer).rejects.toMatchObject({ type: 'quota_exceeded', message: 'no' });
    });
  });

  it('still ends as aborted when the hook aborts the call and then throws', async () => {
    const controller = new AbortController();
    const { primary, options } = fallbackChain([down], [textResponse('ok')]);
    const llm = new VernLLM({
      ...options,
      fallbackOn: () => {
        controller.abort();
        throw new Error('boom');
      },
    });

    await expect(llm.call({ ...CALL, signal: controller.signal })).rejects.toMatchObject({
      type: 'aborted',
    });
    expect(primary.create).toHaveBeenCalledOnce();
  });
});
