import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CircuitBreaker,
  type CircuitBreakerCallContext,
  type CircuitBreakerOptions,
  type TrippingPolicy,
} from '../../../src/circuitBreaker.js';
import { createMiddlewareStateBag } from '../../../src/types/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import {
  createMockClient,
  FakeApiError,
  jsonResponse,
  textResponse,
  toolCallResponse,
} from '../../helpers.js';

import type { VernLLMMiddleware } from '../../../src/index.js';

/** A client call that stays in flight until the test settles it. */
function held() {
  let settle!: { ok: () => void; fail: () => void };
  const promise = new Promise<ReturnType<typeof textResponse>>((resolve, reject) => {
    settle = {
      ok: () => resolve(textResponse('late')),
      fail: () => reject(new FakeApiError('down', 503)),
    };
  });
  return { ...settle, step: () => promise };
}

const context = (): CircuitBreakerCallContext => ({
  requestId: 'r',
  state: createMiddlewareStateBag(),
});

const silentLogger = () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('VernLLM workflow, circuit breaker isolateByModel', () => {
  it('a failing model does not block calls to a different, healthy model on the same instance', async () => {
    const { client, create } = createMockClient([
      new Error('down'), // gpt-4o fails and opens its own circuit
      jsonResponse({ ok: true }), // gpt-4o-mini succeeds right after
    ]);

    const llm = new VernLLM({
      client,
      model: 'gpt-4o',
      maxRetries: 0,
      circuitBreaker: { threshold: 1, cooldownMs: 10_000, isolateByModel: true },
    });

    await llm.call({ jsonMode: true, userContent: 'u' }).catch(() => {});
    expect(llm.getCircuitState({ model: 'gpt-4o' })).toBe('open');

    // A different model, via a per-call override, is unaffected and still reaches the client.
    await expect(
      llm.call({ jsonMode: true, userContent: 'u', model: 'gpt-4o-mini' }),
    ).resolves.toEqual({
      ok: true,
    });
    expect(llm.getCircuitState({ model: 'gpt-4o-mini' })).toBe('closed');

    // The failing model is still blocked without hitting the client again.
    await expect(llm.call({ jsonMode: true, userContent: 'u' })).rejects.toMatchObject({
      type: 'circuit_open',
    });
    expect(create.mock.calls.length).toBe(2);
  });
});

const weatherTool = {
  name: 'get_weather',
  description: 'Gets the current weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
};

describe('VernLLM workflow, tool contract failures and the circuit breaker', () => {
  it('repeated unknown-tool responses do not open the breaker or block unrelated calls', async () => {
    const { client } = createMockClient([
      toolCallResponse([{ id: 'call_1', name: 'not_a_real_tool', arguments: {} }]),
      toolCallResponse([{ id: 'call_2', name: 'not_a_real_tool', arguments: {} }]),
      toolCallResponse([{ id: 'call_3', name: 'not_a_real_tool', arguments: {} }]),
      jsonResponse({ ok: true }),
    ]);

    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      // A low threshold makes the point sharply: even well past it, a
      // string of tool-contract failures alone must never open this.
      circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    });

    for (let i = 0; i < 3; i++) {
      await expect(llm.call({ userContent: 'hi', tools: [weatherTool] })).rejects.toMatchObject({
        code: 'unknown_tool',
      });
    }

    expect(llm.getCircuitState()).toBe('closed');

    // An unrelated, healthy call still reaches the client normally.
    await expect(llm.call({ jsonMode: true, userContent: 'hi' })).resolves.toEqual({ ok: true });
  });

  it('repeated duplicate-call-id responses do not open the breaker either', async () => {
    const duplicateResponse = toolCallResponse([
      { id: 'call_1', name: 'get_weather', arguments: { city: 'NYC' } },
      { id: 'call_1', name: 'get_weather', arguments: { city: 'LA' } },
    ]);

    const { client } = createMockClient([
      duplicateResponse,
      duplicateResponse,
      jsonResponse({ ok: true }),
    ]);

    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    });

    for (let i = 0; i < 2; i++) {
      await expect(llm.call({ userContent: 'hi', tools: [weatherTool] })).rejects.toMatchObject({
        code: 'duplicate_tool_call_id',
      });
    }

    expect(llm.getCircuitState()).toBe('closed');
    await expect(llm.call({ jsonMode: true, userContent: 'hi' })).resolves.toEqual({ ok: true });
  });
});

describe('VernLLM workflow, shared breaker adapter on a fallback target', () => {
  it("two instances sharing one adapter on a fallback target see each other's trip", async () => {
    const shared = new CircuitBreaker({ threshold: 1, cooldownMs: 10_000 });
    const primaryA = createMockClient([new Error('a down')]);
    const primaryB = createMockClient([new Error('b down')]);
    const fallbackA = createMockClient([new Error('fallback down')]);
    const fallbackB = createMockClient([jsonResponse({ ok: true })]);

    const build = (primary: typeof primaryA, fallback: typeof fallbackA) =>
      new VernLLM({
        client: primary.client,
        model: 'm',
        maxRetries: 0,
        fallback: [{ client: fallback.client, model: 'fb', circuitBreaker: shared }],
      });

    const first = build(primaryA, fallbackA);
    const second = build(primaryB, fallbackB);

    // The first instance's fallback fails and trips the shared breaker.
    await first.call({ userContent: 'u' }).catch(() => {});
    expect(shared.getState()).toBe('open');
    expect(first.getCircuitStates()[1]).toMatchObject({ isFallback: true, state: 'open' });

    // The second instance sees the trip without ever calling its own fallback.
    await expect(second.call({ userContent: 'u' })).rejects.toBeDefined();
    expect(second.getCircuitStates()[1]).toMatchObject({ isFallback: true, state: 'open' });
    expect(fallbackB.create).not.toHaveBeenCalled();
  });
});

describe('a late outcome from before an outage', () => {
  afterEach(() => vi.useRealTimers());

  const down = () => new FakeApiError('down', 503);

  describe.each([false, true])('isolateByModel: %s', (isolateByModel) => {
    function build(script: Parameters<typeof createMockClient>[0], extra = {}) {
      const { client, create } = createMockClient(script);
      const llm = new VernLLM({
        client,
        model: 'm',
        maxRetries: 0,
        baseDelayMs: 1,
        logger: 'silent',
        circuitBreaker: { threshold: 1, cooldownMs: 1000, isolateByModel },
        ...extra,
      });
      return { llm, create, call: () => llm.call({ userContent: 'x' }).catch(() => {}) };
    }

    /** Opens the circuit with one failing call, then recovers it with a successful trial. */
    async function outage(call: () => Promise<unknown>) {
      await call();
      vi.advanceTimersByTime(1000);
      await call();
    }

    it('several calls at once cannot reopen or close the recovered circuit', async () => {
      vi.useFakeTimers();
      const slow = [held(), held(), held()];
      const { llm, call } = build([...slow.map((h) => h.step), down(), textResponse('ok'), down()]);

      const stragglers = slow.map(() => call());
      await outage(call);
      expect(llm.getCircuitState()).toBe('closed');

      slow[0]!.fail();
      slow[1]!.fail();
      await Promise.all(stragglers.slice(0, 2));
      expect(llm.getCircuitState()).toBe('closed');

      // Newer failures survive a late success.
      await call();
      slow[2]!.ok();
      await stragglers[2];
      expect(llm.getCircuitState()).toBe('open');
    });

    it('a later retry of a call admitted before the outage does not count', async () => {
      vi.useFakeTimers();
      const first = held();
      const retry = held();
      const { llm, call, create } = build([first.step, textResponse('ok'), retry.step], {
        maxRetries: 1,
      });

      const straggler = call();
      await vi.advanceTimersByTimeAsync(0);
      llm.openCircuit();
      vi.advanceTimersByTime(1000);
      await call();
      first.fail();
      await vi.advanceTimersByTimeAsync(1000);
      expect(create).toHaveBeenCalledTimes(3);
      retry.fail();
      await straggler;

      expect(llm.getCircuitState()).toBe('closed');
    });

    it('both chains of a hedged call are ignored', async () => {
      vi.useFakeTimers();
      const slow = [held(), held()];
      let hedges = 0;
      // Only the first call hedges. A hedged recovery call would refuse its own second chain and
      // cancel the trial before it was sent.
      const bothChains: VernLLMMiddleware = {
        name: 'both',
        reruns: true,
        wrap: async (_request, next) =>
          hedges++ ? next() : (await Promise.all([next(), next.again!()]))[0],
      };
      const { llm, call, create } = build([slow[0]!.step, slow[1]!.step, textResponse('ok')], {
        middleware: [bothChains],
      });

      const hedged = call();
      await vi.advanceTimersByTimeAsync(0);
      expect(create).toHaveBeenCalledTimes(2);
      llm.openCircuit();
      vi.advanceTimersByTime(1000);
      await call();
      expect(llm.getCircuitState()).toBe('closed');
      slow[0]!.fail();
      slow[1]!.fail();
      await hedged;

      expect(llm.getCircuitState()).toBe('closed');
    });

    it.each<[string, CircuitBreakerOptions]>([
      ['consecutive', { threshold: 1 }],
      [
        'rolling',
        { tripping: { kind: 'rolling', windowMs: 60_000, minCalls: 1, failureRatio: 1 } },
      ],
    ])('manual open() and close() end the generation, %s tripping', (_name, options) => {
      const breaker = new CircuitBreaker({ ...options, isolateByModel });
      const failing = context();
      const succeeding = context();
      breaker.assertClosed('m', failing);
      breaker.assertClosed('m', succeeding);

      breaker.open('m');
      breaker.close('m');
      breaker.recordFailure('m', failing);
      breaker.recordSuccess('m', succeeding);

      expect(breaker.getState('m')).toBe('closed');
      expect(breaker.getFailureBreakdown('m')).toEqual({});
    });
  });

  it('another model opening leaves a model that never opened unaffected', () => {
    const breaker = new CircuitBreaker({ threshold: 1, isolateByModel: true });
    const healthy = context();
    breaker.assertClosed('healthy', healthy);

    breaker.open('broken');
    breaker.recordFailure('healthy', healthy);

    expect(breaker.getState('healthy')).toBe('open');
  });

  function isolated() {
    const breaker = new CircuitBreaker({ threshold: 1, cooldownMs: 1000, isolateByModel: true });
    const openOthers = (count: number, prefix = 'other') => {
      for (let i = 0; i < count; i++) breaker.open(`${prefix}-${i}`);
    };
    return { breaker, openOthers };
  }

  it('counts a trial that stays in flight while more than 1000 other models open', () => {
    vi.useFakeTimers();
    for (const outcome of ['recordSuccess', 'recordFailure'] as const) {
      const { breaker, openOthers } = isolated();
      breaker.open('slow');
      vi.advanceTimersByTime(1000);
      const trial = context();
      breaker.assertClosed('slow', trial);
      openOthers(1001);

      breaker[outcome]('slow', trial);

      expect(breaker.getState('slow')).toBe(outcome === 'recordSuccess' ? 'closed' : 'open');
    }
  });

  it('counts a failure on a healthy model while more than 1000 other models open', () => {
    const { breaker, openOthers } = isolated();
    const healthy = context();
    breaker.assertClosed('healthy', healthy);
    openOthers(1001);

    breaker.recordFailure('healthy', healthy);

    expect(breaker.getState('healthy')).toBe('open');
  });

  it('remembers only the 1000 models that opened most recently', () => {
    const { breaker, openOthers } = isolated();
    const beforeReopen = context();
    const forgotten = context();
    breaker.assertClosed('reopened', beforeReopen);
    breaker.assertClosed('forgotten', forgotten);
    breaker.open('reopened');
    breaker.open('forgotten');
    openOthers(998);
    // Opening again makes it the most recent, so the next open drops the other one.
    breaker.open('reopened');
    openOthers(1, 'last');
    breaker.close('reopened');
    breaker.close('forgotten');

    breaker.recordFailure('reopened', beforeReopen);
    breaker.recordFailure('forgotten', forgotten);

    expect(breaker.getState('reopened')).toBe('closed');
    expect(breaker.getState('forgotten')).toBe('open');
  });

  it('keeps no bucket for a late failure', () => {
    const { breaker } = isolated();
    const straggler = context();
    breaker.assertClosed('m', straggler);
    breaker.open('m');
    breaker.close('m');

    breaker.recordFailure('m', straggler);

    const { bucketsByModel } = breaker as unknown as { bucketsByModel: Map<string, unknown> };
    expect(bucketsByModel.size).toBe(0);
  });
});

describe('a user callback that fails mid transition', () => {
  afterEach(() => vi.useRealTimers());

  it('a throwing cooldownBackoff keeps the provider error and the circuit recovers', async () => {
    vi.useFakeTimers();
    const logger = silentLogger();
    const { client } = createMockClient([
      new FakeApiError('boom', 503),
      new FakeApiError('boom', 503),
      textResponse('ok'),
    ]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      logger,
      circuitBreaker: {
        threshold: 1,
        cooldownMs: 1000,
        cooldownBackoff: () => {
          throw new Error('bad curve');
        },
      },
    });
    const call = () => llm.call({ userContent: 'x' });

    await expect(call()).rejects.toMatchObject({ code: 'server_error' });
    vi.advanceTimersByTime(1000);
    await expect(call()).rejects.toMatchObject({ code: 'server_error' });
    expect(llm.getCircuitState()).toBe('open');

    vi.advanceTimersByTime(1000);
    await expect(call()).resolves.toBe('ok');
    expect(
      logger.error.mock.calls.filter(([message]) => String(message).includes('cooldownBackoff')),
    ).toHaveLength(1);
  });

  it.each<[string, unknown]>([
    ['an object', { error: { apiKey: 'sk-secret' } }],
    ['an Error', new Error('rejected key sk-secret')],
    ['a string', 'sk-secret'],
  ])('never logs %s thrown by cooldownBackoff', (_name, thrown) => {
    const logger = silentLogger();
    const breaker = new CircuitBreaker({
      threshold: 1,
      cooldownBackoff: () => {
        throw thrown;
      },
    });
    breaker.setLogger(logger);

    breaker.recordFailure();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('sk-secret');
  });

  describe.each<[string, (breaker: CircuitBreaker) => void]>([
    ['a manual close', (breaker) => breaker.close()],
    [
      'a half open trial',
      (breaker) => {
        vi.advanceTimersByTime(1000);
        breaker.assertClosed();
        breaker.recordSuccess();
      },
    ],
  ])('a failed tripping.reset on %s', (_name, recover) => {
    it.each([
      ['succeeds, so old failures are dropped', 1, 'closed', 1],
      ['fails too, so old failures remain', 2, 'open', 2],
    ])('is logged and retried once: the retry %s', (_retry, throws, expected, degradedLogs) => {
      vi.useFakeTimers();
      let failures = 0;
      let remainingThrows = throws;
      const reset = vi.fn(() => {
        if (remainingThrows-- > 0) throw new Error('store down');
        failures = 0;
      });
      const tripping: TrippingPolicy = {
        onSuccess() {},
        onFailure: () => ++failures >= 2,
        reset,
      };
      const logger = silentLogger();
      const breaker = new CircuitBreaker({ tripping, cooldownMs: 1000 });
      breaker.setLogger(logger);
      const degraded = () =>
        logger.error.mock.calls.filter(([message]) =>
          /without resetting|failed again/.test(String(message)),
        );

      breaker.recordFailure();
      breaker.recordFailure();
      recover(breaker);
      expect(breaker.getState()).toBe('closed');
      expect(degraded()).toHaveLength(1);
      breaker.recordFailure();

      expect(breaker.getState()).toBe(expected);
      expect(degraded()).toHaveLength(degradedLogs);
      expect(reset).toHaveBeenCalledTimes(2);
    });
  });

  it('a successful reset logs nothing', () => {
    const logger = silentLogger();
    const breaker = new CircuitBreaker();
    breaker.setLogger(logger);

    breaker.open();
    breaker.close();

    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('hook');
      },
    ],
    ['rejects', () => Promise.reject(new Error('hook'))],
  ])('an onStateChange that %s is logged and every transition completes', async (_name, hook) => {
    vi.useFakeTimers();
    const logger = silentLogger();
    const breaker = new CircuitBreaker({
      threshold: 1,
      cooldownMs: 1000,
      isolateByModel: true,
      onStateChange: hook,
    });
    breaker.setLogger(logger);

    breaker.recordFailure('m');
    expect(breaker.getState('m')).toBe('open');
    vi.advanceTimersByTime(1000);
    breaker.assertClosed('m');
    breaker.recordSuccess('m');
    await vi.advanceTimersByTimeAsync(0);

    expect(breaker.getState('m')).toBe('closed');
    expect(logger.error).toHaveBeenCalledTimes(3);
  });

  it('an async onStateChange that rejects through VernLLM is logged', async () => {
    const logger = silentLogger();
    const { client } = createMockClient([new FakeApiError('boom', 503)]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      logger,
      circuitBreaker: {
        threshold: 1,
        onStateChange: async () => {
          throw new Error('hook');
        },
      },
    });

    await expect(llm.call({ userContent: 'x' })).rejects.toMatchObject({ code: 'server_error' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(logger.error.mock.calls.map(([message]) => String(message))).toContainEqual(
      expect.stringContaining('circuitBreaker.onStateChange rejected'),
    );
  });

  it('a custom tripping policy that always throws never leaves the circuit stuck', () => {
    vi.useFakeTimers();
    const logger = silentLogger();
    const fail = () => {
      throw new Error('policy');
    };
    const tripping: TrippingPolicy = {
      onSuccess: fail,
      onFailure: fail,
      reset: fail,
      forget: fail,
    };
    const breaker = new CircuitBreaker({ cooldownMs: 1000, isolateByModel: true, tripping });
    breaker.setLogger(logger);

    breaker.recordFailure('m');
    breaker.open('m');
    vi.advanceTimersByTime(1000);
    breaker.assertClosed('m');
    breaker.recordSuccess('m');
    expect(breaker.getState('m')).toBe('closed');

    breaker.assertClosed('m');
    breaker.recordSuccess('m');
    breaker.open('m');
    breaker.close('m');
    expect(breaker.getState('m')).toBe('closed');
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('invalid breaker options', () => {
  const build = (circuitBreaker: unknown) =>
    new VernLLM({
      client: createMockClient([textResponse('ok')]).client,
      model: 'm',
      circuitBreaker: circuitBreaker as CircuitBreakerOptions,
    });

  it.each<[string, unknown, string]>([
    ['threshold', { threshold: Number.NaN }, 'threshold (NaN)'],
    ['threshold', { threshold: -1 }, 'threshold (-1)'],
    ['threshold', { threshold: '5s' }, "threshold ('5s')"],
    ['threshold', { threshold: '' }, "threshold ('')"],
    ['threshold', { threshold: true }, 'threshold (true)'],
    ['cooldownMs', { cooldownMs: '30s' }, "cooldownMs ('30s')"],
    ['cooldownMs', { cooldownMs: Number.NaN }, 'cooldownMs (NaN)'],
    ['cooldownMs', { cooldownMs: -1 }, 'cooldownMs (-1)'],
    [
      'tripping.threshold',
      { tripping: { kind: 'consecutive', threshold: Number.NaN } },
      'tripping.threshold (NaN)',
    ],
    ['tripping.threshold', { tripping: { kind: 'consecutive' } }, 'tripping.threshold (undefined)'],
    ['multiplier', { cooldownBackoff: { multiplier: Number.NaN } }, 'multiplier (NaN)'],
    ['multiplier', { cooldownBackoff: {} }, 'multiplier (undefined)'],
    ['maxMs', { cooldownBackoff: { multiplier: 2, maxMs: -1 } }, 'maxMs (-1)'],
    ['maxMs', { cooldownBackoff: { multiplier: 2, maxMs: null } }, 'maxMs (null)'],
    ...[
      ['threshold', { threshold: Object.create(null) }],
      ['cooldownMs', { cooldownMs: Object.create(null) }],
      ['tripping.threshold', { tripping: { kind: 'consecutive', threshold: Object.create(null) } }],
      ['cooldownBackoff.multiplier', { cooldownBackoff: { multiplier: Object.create(null) } }],
      ['cooldownBackoff.maxMs', { cooldownBackoff: { multiplier: 2, maxMs: Object.create(null) } }],
    ].map(([name, options]): [string, unknown, string] => [
      name as string,
      options,
      `${name} (unprintable value)`,
    ]),
  ])('rejects a bad %s', (_name, options, shown) => {
    expect(() => build(options)).toThrow(
      expect.objectContaining({
        type: 'invalid_params',
        message: expect.stringContaining(shown),
      }),
    );
  });

  it.each<[string, unknown]>([
    ['zeros', { threshold: 0, cooldownMs: 0, cooldownBackoff: { multiplier: 0, maxMs: 0 } }],
    [
      'Infinity',
      {
        threshold: Number.POSITIVE_INFINITY,
        cooldownMs: Number.POSITIVE_INFINITY,
        cooldownBackoff: { multiplier: Number.POSITIVE_INFINITY },
      },
    ],
    ['a fractional threshold', { threshold: 2.5 }],
    [
      'an unused threshold beside tripping',
      { threshold: Number.NaN, tripping: { kind: 'consecutive', threshold: 1 } },
    ],
    ['clamped half open settings', { halfOpenProbes: 0, halfOpenSuccessRatio: Number.NaN }],
  ])('accepts %s', (_name, options) => {
    expect(() => build(options)).not.toThrow();
  });
});

describe('a custom tripping policy that has its own kind property', () => {
  it.each(['consecutive', 'rolling', 'other'])('is used as given with kind %s', (kind) => {
    const onFailure = vi.fn(() => true);
    const tripping = { kind, onSuccess() {}, onFailure, reset() {} };
    const breaker = new CircuitBreaker({ tripping: tripping as unknown as TrippingPolicy });

    breaker.recordFailure();

    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(breaker.getState()).toBe('open');
  });
});

describe('numeric strings, as read from the environment', () => {
  afterEach(() => vi.useRealTimers());

  it.each<[string, unknown]>([
    ['threshold', { threshold: '2', cooldownMs: '1000' }],
    ['tripping.threshold', { tripping: { kind: 'consecutive', threshold: '2' }, cooldownMs: 1000 }],
    [
      'multiplier and maxMs',
      {
        threshold: 2,
        cooldownMs: '1000',
        cooldownBackoff: { multiplier: '2', maxMs: '1000' },
      },
    ],
    [
      'a function, which gets cooldownMs as a number',
      {
        threshold: 2,
        cooldownMs: '500',
        cooldownBackoff: (_reopen: number, base: number) => base + 500,
      },
    ],
    ['a function result', { threshold: 2, cooldownMs: 1, cooldownBackoff: () => '1000' }],
  ])('works for %s', (_name, options) => {
    vi.useFakeTimers();
    const breaker = new CircuitBreaker(options as CircuitBreakerOptions);
    const logger = silentLogger();
    breaker.setLogger(logger);

    breaker.recordFailure();
    expect(breaker.getState()).toBe('closed');
    breaker.recordFailure();
    vi.advanceTimersByTime(999);
    expect(breaker.getState()).toBe('open');
    vi.advanceTimersByTime(1);
    expect(breaker.getState()).toBe('half-open');
    expect(logger.error).not.toHaveBeenCalled();
  });
});
