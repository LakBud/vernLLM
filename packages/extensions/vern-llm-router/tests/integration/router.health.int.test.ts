import { VernLLM } from 'vern-llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { routerMiddleware, type RouterOptions } from '../../src/index.js';
import { captureLogger, eventProbe, rateLimitError, targetChain } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const };
const breaker = { threshold: 1, cooldownMs: 40 };

function setup(router: RouterOptions = {}, chain = targetChain()) {
  const probe = eventProbe('router.decision');
  const llm: VernLLM = new VernLLM({
    ...chain.options,
    circuitBreaker: breaker,
    fallback: [chain.options.fallback ?? []].flat().map((target) => ({
      ...target,
      circuitBreaker: breaker,
    })),
    middleware: [
      probe.middleware as never,
      routerMiddleware({ logger: 'silent', health: () => llm, ...router }),
    ],
  });
  return { llm, chain, events: probe.events as Record<string, unknown>[] };
}

// Only Date is faked: the breaker reads its cooldown from it, and real timers keep working.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-23T00:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('health', () => {
  it('moves a target with an open breaker last, keeping the rest in order', async () => {
    const { llm, chain, events } = setup();
    llm.openCircuit({ index: 0 });

    await llm.call(call);

    expect(chain.tried()).toEqual(['b']);
    expect(events[0]).toMatchObject({
      order: ['b', 'c', 'primary'],
      demoted: [{ target: 'primary', reason: 'open' }],
    });
  });

  it.each(['weighted', 'least-busy'] as const)(
    'gives a warming target no %s turn to hand to a weight of 0',
    async (type) => {
      const { llm, chain } = setup({
        random: () => 0,
        routes: [{ name: 'r', strategy: { type, weights: { primary: 1, b: 0, c: 0 } } }],
      });
      llm.openCircuit({ index: 0 });
      vi.setSystemTime(Date.now() + breaker.cooldownMs + 1);

      // The first call is the trial that closes the breaker, so the second finds it warming.
      await llm.call(call);
      await llm.call(call);

      expect(chain.tried()).toEqual(['primary', 'primary']);
    },
  );

  it('keeps a half open target in place so its trial runs', async () => {
    const { llm, chain, events } = setup();
    llm.openCircuit({ index: 0 });
    vi.setSystemTime(Date.now() + breaker.cooldownMs + 1);
    expect(llm.getCircuitStates()[0]?.state).toBe('half-open');

    await llm.call(call);

    expect(chain.tried()).toEqual(['primary']);
    expect(events[0]).toMatchObject({ order: ['primary', 'b', 'c'], demoted: [] });
  });

  it('leaves the order unchanged when every target is open', async () => {
    const { llm, events } = setup();
    for (const index of [0, 1, 2]) llm.openCircuit({ index });

    await llm.call(call).catch(() => undefined);

    expect(events[0]).toMatchObject({ order: ['primary', 'b', 'c'], demoted: [] });
  });

  it('demotes across the tiers of a route, not inside them', async () => {
    const { llm, events } = setup({ routes: [{ name: 'r', targets: [['primary', 'b'], ['c']] }] });
    llm.openCircuit({ index: 0 });

    await llm.call(call);

    expect(events[0]).toMatchObject({ order: ['b', 'c', 'primary'] });
  });

  it('keeps an open target in place on a route with health: false', async () => {
    const { llm, chain, events } = setup({ routes: [{ name: 'r', health: false }] });
    llm.openCircuit({ index: 0 });

    await llm.call(call);

    // The open primary still comes first, so it fails fast and the call falls back.
    expect(chain.tried()).toEqual(['b']);
    expect(events[0]).toMatchObject({ order: ['primary', 'b', 'c'], demoted: [] });
  });

  it('demotes a target whose local rate limit is exhausted', async () => {
    const levels: Record<number, { requestsRemaining?: number; tokensRemaining?: number }> = {
      0: { requestsRemaining: 0 },
      1: { tokensRemaining: 1 },
      2: { requestsRemaining: 5, tokensRemaining: 1_000_000 },
    };
    const { llm, events } = setup({
      health: () => ({
        getCircuitStates: () => llm.getCircuitStates(),
        getRateLimitState: ({ index }) => levels[index],
      }),
    });

    await llm.call(call);

    expect(events[0]).toMatchObject({
      order: ['c', 'primary', 'b'],
      demoted: [
        { target: 'primary', reason: 'limited' },
        { target: 'b', reason: 'limited' },
      ],
    });
  });

  it('puts a limited target ahead of an open one', async () => {
    const { llm, events } = setup({
      health: () => ({
        getCircuitStates: () => llm.getCircuitStates(),
        getRateLimitState: ({ index }) => (index === 1 ? { requestsRemaining: 0 } : undefined),
      }),
    });
    llm.openCircuit({ index: 0 });

    await llm.call(call);

    expect(events[0]).toMatchObject({ order: ['c', 'b', 'primary'] });
  });

  it('does nothing without a health source', async () => {
    const { llm, events } = setup({ health: undefined });
    llm.openCircuit({ index: 0 });

    await llm.call(call).catch(() => undefined);

    expect(events[0]).toMatchObject({ order: ['primary', 'b', 'c'], demoted: [] });
  });

  it('treats a throwing source as unknown, reports it, and still routes', async () => {
    const log = captureLogger();
    const { llm, chain, events } = setup({
      logger: log.logger,
      health: () => ({
        getCircuitStates: () => {
          throw new Error('source down');
        },
        getRateLimitState: () => {
          throw new Error('limiter down');
        },
      }),
      routes: [{ name: 'r', targets: ['b'] }],
    });

    await llm.call(call);

    expect(chain.tried()).toEqual(['b']);
    expect(events[0]).toMatchObject({ order: ['b'], demoted: [] });
    expect(log.errors().join('\n')).toContain('getCircuitStates failed');
  });

  it('survives a health getter that throws', async () => {
    const log = captureLogger();
    const { llm, chain } = setup({
      logger: log.logger,
      health: () => {
        throw new Error('no llm yet');
      },
    });

    await llm.call(call);

    expect(chain.tried()).toEqual(['primary']);
    expect(log.errors()[0]).toContain('health failed');
  });
});

describe('rate limit cooldown', () => {
  const request = {
    model: 'm',
    max_tokens: 10,
    messages: [{ role: 'user' as const, content: 'h' }],
  };

  /** `b` answers 429, and the probe route asks for `b` first, so a cooling `b` shows as moved. */
  async function after(run: (llm: VernLLM) => Promise<unknown>, maxRetries = 0) {
    const chain = targetChain({ primary: [new Error('down')], b: [rateLimitError()] });
    const router = routerMiddleware({
      logger: 'silent',
      health: () => llm,
      routes: [{ name: 'probe', when: { context: { probe: true } }, targets: ['b', '*'] }],
    });
    const llm: VernLLM = new VernLLM({
      ...chain.options,
      maxRetries,
      baseDelayMs: 1,
      fallback: [chain.options.fallback ?? []].flat().slice(0, 1),
      middleware: [router],
    });
    await run(llm).catch(() => undefined);
    return router.preview({ request, context: { probe: true } }).demoted;
  }

  const limited = [{ target: 'b', reason: 'limited' }];

  it('starts for a 429 from the last target, the only one, or one that was retried', async () => {
    await expect(after((llm) => llm.call(call))).resolves.toEqual(limited);
    await expect(after((llm) => llm.call({ ...call, targets: ['b'] }))).resolves.toEqual(limited);
    await expect(after((llm) => llm.call(call), 1)).resolves.toEqual(limited);
  });

  it('starts when the deadline ends the call during the wait to retry', async () => {
    await expect(
      after((llm) => llm.call({ ...call, targets: ['b'], deadlineMs: 1 }), 3),
    ).resolves.toEqual(limited);
  });

  it('does not start for a local limiter rejection', async () => {
    const chain = targetChain();
    const router = routerMiddleware({
      logger: 'silent',
      health: () => llm,
      routes: [{ name: 'r', targets: ['b', '*'] }],
    });
    const llm: VernLLM = new VernLLM({
      ...chain.options,
      rateLimit: {
        estimate: () => 0,
        acquire: () => Promise.reject(rateLimitError()),
        signalRateLimit: () => undefined,
        reactToRateLimitHint: () => undefined,
      } as never,
      middleware: [router],
    });

    await llm.call({ ...call, targets: ['primary', 'b'] }).catch(() => undefined);

    expect(router.preview({ request }).demoted).toEqual([]);
  });
});

describe('isolateByModel with a per call model', () => {
  const isolated = { threshold: 1, cooldownMs: 60_000, isolateByModel: true };

  it("reads the circuit of the model the primary would run, and only the primary's", async () => {
    const chain = targetChain();
    const probe = eventProbe('router.decision');
    const llm: VernLLM = new VernLLM({
      ...chain.options,
      circuitBreaker: isolated,
      middleware: [
        probe.middleware as never,
        routerMiddleware({ logger: 'silent', health: () => llm }),
      ],
    });
    llm.openCircuit({ index: 0, model: 'big' });

    await llm.call({ ...call, model: 'big' });
    await llm.call(call);
    llm.openCircuit({ index: 0 });
    await llm.call({ ...call, model: 'other' });

    expect(chain.tried()).toEqual(['b', 'primary', 'primary']);
    expect(probe.events).toMatchObject([
      { demoted: [{ target: 'primary', reason: 'open' }] },
      { demoted: [] },
      { demoted: [] },
    ]);
  });
});
