import { describe, expect, it, vi } from 'vitest';

import { runOperation } from '../../../../../../src/internal/execution/runOperation.js';
import { LLMError } from '../../../../../../src/types/errors.js';
import { createMiddlewareStateBag } from '../../../../../../src/types/middleware.js';
import { declared, dependencies, fakeLogger, params, requestId } from './runOperation.helpers.js';

import type { ResolvedTarget } from '../../../../../../src/internal/execution/targetOrder.js';
import type { Chain } from '../../../../../../src/internal/execution/utils/middleware/chains.utils.js';
import type {
  CallResult,
  VernLLMEvent,
  VernLLMMiddleware,
} from '../../../../../../src/types/index.js';

describe('runOperation', () => {
  it('calls coreOperation directly, without building any middleware context, when there is no middleware configured', async () => {
    const coreOperation = vi.fn(async () => ({ value: 'result' }) satisfies CallResult);

    const outcome = await runOperation(
      dependencies(),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(outcome).toEqual({ value: 'result' });
    expect(coreOperation).toHaveBeenCalledTimes(1);
  });

  it('calls coreOperation directly when this invocation is already wrapped by cachedCall, so wrap never fires twice', async () => {
    const wrap = vi.fn(async (_request, next: () => Promise<CallResult>) => next());
    const middleware: VernLLMMiddleware = { name: 'mw', wrap };
    const coreOperation = vi.fn(async () => ({ value: 'result' }) satisfies CallResult);

    const outcome = await runOperation(
      dependencies({ middleware: [middleware] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
      true,
    );

    expect(outcome).toEqual({ value: 'result' });
    expect(wrap).not.toHaveBeenCalled();
    expect(coreOperation).toHaveBeenCalledTimes(1);
  });

  it("runs a single wrap around coreOperation, passing it the primary target's previewed request", async () => {
    const seenRequests: unknown[] = [];

    const middleware: VernLLMMiddleware = {
      name: 'mw',
      wrap: async (request, next) => {
        seenRequests.push(request);
        return next();
      },
    };

    const coreOperation = vi.fn(async () => ({ value: 'result' }) satisfies CallResult);

    await runOperation(
      dependencies({ middleware: [middleware] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(seenRequests).toEqual([{ model: 'default-model', max_tokens: 100, messages: [] }]);
    expect(coreOperation).toHaveBeenCalledTimes(1);
  });

  it('skips a middleware whose transform-only entry has no wrap, falling straight through to the next one', async () => {
    const order: string[] = [];

    const transformOnly: VernLLMMiddleware = { name: 'transform-only' };
    const wrapper: VernLLMMiddleware = {
      name: 'wrapper',
      priority: 1,
      wrap: async (_request, next) => {
        order.push('wrapper');
        return next();
      },
    };

    await runOperation(
      dependencies({ middleware: [transformOnly, wrapper] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => {
        order.push('core');
        return { value: 'ok' };
      },
    );

    expect(order).toEqual(['wrapper', 'core']);
  });

  it('composes middleware as nested calls: lower priority is outermost, first to start, last to finish', async () => {
    const order: string[] = [];

    const outer: VernLLMMiddleware = {
      name: 'outer',
      priority: 0,
      wrap: async (_request, next) => {
        order.push('outer:pre');
        const result = await next();
        order.push('outer:post');
        return result;
      },
    };

    const inner: VernLLMMiddleware = {
      name: 'inner',
      priority: 1,
      wrap: async (_request, next) => {
        order.push('inner:pre');
        const result = await next();
        order.push('inner:post');
        return result;
      },
    };

    await runOperation(
      dependencies({ middleware: [outer, inner] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => {
        order.push('core');
        return { value: 'ok' };
      },
    );

    expect(order).toEqual(['outer:pre', 'inner:pre', 'core', 'inner:post', 'outer:post']);
  });

  it('a wrap that never calls next() short-circuits coreOperation entirely, and reports wrap_short_circuit', async () => {
    const events: VernLLMEvent[] = [];
    const coreOperation = vi.fn(async () => ({ value: 'never' }) satisfies CallResult);

    const middleware: VernLLMMiddleware = {
      name: 'short-circuit',
      wrap: async () => ({ value: 'canned' }),
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], reportEvent: (event) => events.push(event) }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(outcome).toEqual({ value: 'canned' });
    expect(coreOperation).not.toHaveBeenCalled();
    expect(events).toEqual([
      { kind: 'middleware', requestId, middleware: 'short-circuit', hook: 'wrap_short_circuit' },
    ]);
  });

  it("labels an unnamed middleware by its transformOrder index, not wrapOrder's, when position reorders wrap nesting", async () => {
    const events: VernLLMEvent[] = [];
    const coreOperation = vi.fn(async () => ({ value: 'never' }) satisfies CallResult);

    // transformOrder: [named (index 0), unnamed (index 1)] since priority ties
    // break by original array order. `position: 'outermost'` on the unnamed
    // entry moves it to the front of wrapOrder, so wrapOrder's own loop index
    // for it is 0, not its transformOrder index of 1. Its label must still
    // read "[1]" to match `ctx.registeredMiddlewareNames`.
    const named: VernLLMMiddleware = { name: 'named', wrap: async (_r, next) => next() };
    const unnamed: VernLLMMiddleware = {
      position: 'outermost',
      wrap: async () => ({ value: 'canned' }),
    };

    const outcome = await runOperation(
      dependencies({ middleware: [named, unnamed], reportEvent: (event) => events.push(event) }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(outcome).toEqual({ value: 'canned' });
    expect(events).toEqual([
      { kind: 'middleware', requestId, middleware: '[1]', hook: 'wrap_short_circuit' },
    ]);
  });

  it('calling next() more than once dispatches coreOperation only once, reusing the first call for every subsequent one', async () => {
    const coreOperation = vi.fn(async () => ({ value: 'result' }) satisfies CallResult);

    const middleware: VernLLMMiddleware = {
      name: 'double-caller',
      wrap: async (_request, next) => {
        const first = await next();
        const second = await next();
        expect(second).toBe(first); // same CallResult object, not a second dispatch's result
        return second;
      },
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(outcome).toEqual({ value: 'result' });
    expect(coreOperation).toHaveBeenCalledTimes(1);
  });

  it('calling next() concurrently (no await between calls) still dispatches coreOperation only once', async () => {
    const coreOperation = vi.fn(async () => ({ value: 'result' }) satisfies CallResult);

    const middleware: VernLLMMiddleware = {
      name: 'concurrent-caller',
      wrap: async (_request, next) => {
        // Both calls happen synchronously, before either has a chance to
        // resolve. This is the case an `async`-only guard (checking a
        // boolean after an `await`) would miss.
        const [first, second] = await Promise.all([next(), next()]);
        expect(second).toBe(first);
        return first;
      },
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(outcome).toEqual({ value: 'result' });
    expect(coreOperation).toHaveBeenCalledTimes(1);
  });

  it('enabled: false skips the middleware and reports enabled_skip', async () => {
    const events: VernLLMEvent[] = [];
    const wrap = vi.fn(async (_request, next: () => Promise<CallResult>) => next());

    const middleware: VernLLMMiddleware = { name: 'disabled', enabled: false, wrap };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], reportEvent: (event) => events.push(event) }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(outcome).toEqual({ value: 'ok' });
    expect(wrap).not.toHaveBeenCalled();
    expect(events).toEqual([
      { kind: 'middleware', requestId, middleware: 'disabled', hook: 'enabled_skip' },
    ]);
  });

  it('does not report enabled_skip when `enabled` reads as undefined by the time it is re-checked, even though resolveEnabled saw it defined', async () => {
    // `enabled` is read once inside resolveEnabled to decide whether the
    // middleware runs, and again afterward to decide whether to report
    // enabled_skip. A getter that changes what it returns between those
    // two reads exercises the branch where the second read no longer
    // sees a defined `enabled`.
    const events: VernLLMEvent[] = [];
    const wrap = vi.fn(async (_request, next: () => Promise<CallResult>) => next());
    let reads = 0;
    const middleware: VernLLMMiddleware = {
      name: 'shifting-enabled',
      wrap,
      get enabled() {
        reads += 1;
        return reads === 1 ? false : undefined;
      },
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], reportEvent: (event) => events.push(event) }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(outcome).toEqual({ value: 'ok' });
    expect(wrap).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('does not report enabled_skip when enabled was never set at all (only when it was explicitly configured)', async () => {
    const events: VernLLMEvent[] = [];
    const middleware: VernLLMMiddleware = {
      name: 'no-enabled-field',
      wrap: async (_request, next) => next(),
    };

    await runOperation(
      dependencies({ middleware: [middleware], reportEvent: (event) => events.push(event) }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(events).toEqual([]);
  });

  it('a throwing enabled predicate is treated as disabled rather than failing the whole call', async () => {
    const logger = fakeLogger();
    const wrap = vi.fn(async (_request, next: () => Promise<CallResult>) => next());

    const middleware: VernLLMMiddleware = {
      name: 'flaky-enabled',
      enabled: () => {
        throw new Error('boom');
      },
      wrap,
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], logger }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(outcome).toEqual({ value: 'ok' });
    expect(wrap).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('a never-resolving enabled predicate is skipped once its middlewareTimeoutMs elapses, logging exactly once', async () => {
    const logger = fakeLogger();
    const wrap = vi.fn(async (_request, next: () => Promise<CallResult>) => next());

    const middleware: VernLLMMiddleware = {
      name: 'hung-enabled',
      enabled: () => new Promise(() => {}),
      wrap,
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], logger, middlewareTimeoutMs: 15 }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(outcome).toEqual({ value: 'ok' });
    expect(wrap).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('a wrap throwing before next() resolves is reclassified through reclassifyMiddlewareThrow', async () => {
    const middleware: VernLLMMiddleware = {
      name: 'buggy',
      wrap: async () => {
        throw new Error('a plain bug');
      },
    };

    await expect(
      runOperation(
        dependencies({ middleware: [middleware] }),
        params,
        requestId,
        createMiddlewareStateBag(),
        declared,
        async () => ({ value: 'never' }),
      ),
    ).rejects.toMatchObject({ type: 'invalid_params', code: 'middleware_threw' });
  });

  it('an already-built LLMError thrown before next() resolves passes through with its own classification intact', async () => {
    const middleware: VernLLMMiddleware = {
      name: 'rate-limiter',
      wrap: async () => {
        throw new LLMError('slow down', 'rate_limited');
      },
    };

    await expect(
      runOperation(
        dependencies({ middleware: [middleware] }),
        params,
        requestId,
        createMiddlewareStateBag(),
        declared,
        async () => ({ value: 'never' }),
      ),
    ).rejects.toMatchObject({ type: 'rate_limited', message: 'slow down' });
  });

  it('a plain thrown value recognized as a network transport error keeps that classification (retryable) when thrown from wrap before next() resolves', async () => {
    const middleware: VernLLMMiddleware = {
      name: 'flaky-external-call',
      wrap: async () => {
        // Simulates a middleware wrapping its own external call (e.g. a
        // redaction microservice) that failed transiently, the same
        // network signal normalizeError already recognizes for the LLM
        // provider client itself.
        const networkError = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
        throw networkError;
      },
    };

    try {
      await runOperation(
        dependencies({ middleware: [middleware] }),
        params,
        requestId,
        createMiddlewareStateBag(),
        declared,
        async () => ({ value: 'never' }),
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LLMError);
      const llmError = error as LLMError;
      expect(llmError.type).not.toBe('invalid_params');
      expect(llmError.type).not.toBe('unknown');
      expect(llmError.retryable).toBe(true);
    }
  });

  it('a wrap throwing after next() already resolved successfully keeps the original result and logs the error', async () => {
    const logger = fakeLogger();

    const middleware: VernLLMMiddleware = {
      name: 'post-fail',
      wrap: async (_request, next) => {
        await next();
        throw new Error('post-processing bug');
      },
    };

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], logger }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'the real result' }),
    );

    expect(outcome).toEqual({ value: 'the real result' });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('post-fail'),
      expect.objectContaining({ message: 'post-processing bug' }),
    );
  });

  it('ctx.state is shared across every middleware in the chain via the same MiddlewareStateBag', async () => {
    const state = createMiddlewareStateBag();
    let seenInSecond: unknown;

    const first: VernLLMMiddleware = {
      name: 'first',
      priority: 0,
      wrap: async (_request, next, ctx) => {
        expect(ctx.state).toBe(state);
        return next();
      },
    };

    const second: VernLLMMiddleware = {
      name: 'second',
      priority: 1,
      wrap: async (_request, next, ctx) => {
        seenInSecond = ctx.state;
        return next();
      },
    };

    await runOperation(
      dependencies({ middleware: [first, second] }),
      params,
      requestId,
      state,
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(seenInSecond).toBe(state);
  });

  it("ctx.registeredMiddlewareNames lists every registered middleware's resolved label, in transformOrder", async () => {
    let seenNames: readonly string[] = [];

    const first: VernLLMMiddleware = {
      name: 'first',
      priority: 0,
      wrap: async (_request, next, ctx) => {
        seenNames = ctx.registeredMiddlewareNames;
        return next();
      },
    };
    const second: VernLLMMiddleware = { name: 'second', priority: 1 };

    await runOperation(
      dependencies({ middleware: [first, second] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(seenNames).toEqual(['first', 'second']);
  });

  it('ctx is a PreDispatchContext describing the primary target only, since wrap runs before next() decides the real target', async () => {
    let seenContext: unknown;

    const middleware: VernLLMMiddleware = {
      name: 'mw',
      wrap: async (_request, next, ctx) => {
        seenContext = ctx;
        return next();
      },
    };

    await runOperation(
      dependencies({ middleware: [middleware] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect(seenContext).toMatchObject({
      stage: 'pre-dispatch',
      requestId,
      primaryProvider: 'primary',
      primaryModel: 'default-model',
      capabilities: { supportsJsonObjectMode: true },
    });
    // No isFallbackAttempt/attempt/requestedProvider/requestedModel at
    // all: PreDispatchContext doesn't carry fields that would only ever
    // report a placeholder value.
    expect(seenContext).not.toHaveProperty('isFallbackAttempt');
    expect(seenContext).not.toHaveProperty('attempt');
    expect(seenContext).not.toHaveProperty('requestedProvider');
    expect(seenContext).not.toHaveProperty('requestedModel');
  });

  it('hands coreOperation the main chain: number 0 and the call params, with only a signal of its own added for a wrap', async () => {
    const coreOperation = vi.fn(
      async (_targets: readonly ResolvedTarget[], _chain: Chain) =>
        ({ value: 'ok' }) satisfies CallResult,
    );
    const wrapped: VernLLMMiddleware = { name: 'mw', wrap: async (_request, next) => next() };

    for (const middleware of [[], [wrapped]]) {
      coreOperation.mockClear();

      await runOperation(
        dependencies({ middleware }),
        params,
        requestId,
        createMiddlewareStateBag(),
        declared,
        coreOperation,
      );

      const signal = middleware.length > 0 ? { signal: expect.any(AbortSignal) } : {};
      expect(coreOperation).toHaveBeenCalledExactlyOnceWith(declared, {
        number: 0,
        params: { ...params, ...signal },
      });
    }

    coreOperation.mockClear();

    await runOperation(
      dependencies({ middleware: [wrapped] }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
      true,
    );

    expect(coreOperation.mock.calls[0]![1]).toEqual({ number: 0, params });
  });

  it('drops a stream that still opens after the wrap failed, when the abort was missed', async () => {
    let open!: (result: CallResult) => void;
    const closed = vi.fn(async () => ({ done: true as const, value: undefined }));
    const chunks = { [Symbol.asyncIterator]: () => ({ next: closed, return: closed }) };
    const middleware: VernLLMMiddleware = {
      name: 'mw',
      wrap: async (_request, next) => {
        void next();
        throw new Error('gave up');
      },
    };

    await expect(
      runOperation(
        dependencies({ middleware: [middleware] }),
        { ...params, stream: true },
        requestId,
        createMiddlewareStateBag(),
        declared,
        () => new Promise<CallResult>((resolve) => (open = resolve)),
      ),
    ).rejects.toMatchObject({ code: 'middleware_threw' });
    expect(closed).not.toHaveBeenCalled();
    open({ value: { chunks, finalResult: Promise.resolve('late') } });

    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  });

  it('gives a wrap on the main chain the call signal and no chain field', async () => {
    const signal = new AbortController().signal;
    let seenContext: unknown;

    const middleware: VernLLMMiddleware = {
      name: 'mw',
      wrap: async (_request, next, ctx) => {
        seenContext = ctx;
        return next();
      },
    };

    await runOperation(
      dependencies({ middleware: [middleware] }),
      { ...params, signal },
      requestId,
      createMiddlewareStateBag(),
      declared,
      async () => ({ value: 'ok' }),
    );

    expect((seenContext as { signal: AbortSignal }).signal).toBe(signal);
    expect(seenContext).not.toHaveProperty('chain');
  });

  it('Rule 3: keeps the resolved result and logs "unknown" when wrap throws a non-Error after next() already resolved', async () => {
    const logger = fakeLogger();
    const middleware: VernLLMMiddleware = {
      name: 'mw',
      wrap: async (_request, next) => {
        await next();
        throw 'not an Error instance';
      },
    };
    const coreOperation = vi.fn(async () => ({ value: 'resolved' }) satisfies CallResult);

    const outcome = await runOperation(
      dependencies({ middleware: [middleware], logger }),
      params,
      requestId,
      createMiddlewareStateBag(),
      declared,
      coreOperation,
    );

    expect(outcome).toEqual({ value: 'resolved' });
    expect(logger.error).toHaveBeenCalledWith(
      '[VernLLM] middleware "mw".wrap threw after next() resolved; keeping the original result',
      { message: 'unknown' },
    );
  });
});
