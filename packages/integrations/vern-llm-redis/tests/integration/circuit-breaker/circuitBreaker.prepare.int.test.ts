import { VernLLM, type Logger } from 'vern-llm';
import { describe, expect, onTestFinished, vi } from 'vitest';

import { redisCircuitBreaker } from '../../../src/circuitBreaker.js';
import { fromIoredis } from '../../../src/clients/ioredis.js';
import { callContext, claimTrial, sleep, trip } from '../../breakerHelpers.js';
import { it } from '../../fixtures.js';
import { spyOnScripts, uniquePrefix, waitUntil } from '../../helpers.js';

/** Just enough of an LLM client for VernLLM to run one call. */
const okClient = () =>
  ({
    chat: {
      completions: {
        create: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }),
      },
    },
  }) as never;

describe.concurrent('redisCircuitBreaker prepare and readState, real Redis', () => {
  it('a model named "default" and a call with no model are separate circuits', async ({
    makeBreaker,
  }) => {
    const breaker = makeBreaker({
      keyPrefix: uniquePrefix('cb'),
      isolateByModel: true,
      threshold: 1,
      cooldownMs: 30_000,
    });

    breaker.recordFailure('default');
    await waitUntil(() => breaker.getState?.('default') === 'open');

    expect(await breaker.readState?.(undefined)).toBe('closed');
    expect(() => breaker.assertClosed(undefined)).not.toThrow();
  });

  it('a new adapter never touches keys under a longer prefix', async ({
    makeBreaker,
    newConnection,
  }) => {
    const prefix = uniquePrefix('cb');
    const longer = makeBreaker({ keyPrefix: `${prefix}2`, isolateByModel: true, threshold: 1 });
    await trip(longer);

    const connection = newConnection();
    const scripts = spyOnScripts(connection);
    const fresh = redisCircuitBreaker(fromIoredis(connection), {
      keyPrefix: prefix,
      isolateByModel: true,
      pollIntervalMs: 50,
      logger: 'silent',
    });
    // Long enough for the startup scan and a few polls of whatever it seeded.
    await sleep(300);
    fresh.dispose();

    const touched = scripts.mock.calls.map((call) => call[3]);
    expect(touched).not.toContain(`${prefix}2:m`);
  });

  it('a new adapter seeds its own open circuits, the no model bucket included', async ({
    makeBreaker,
    newConnection,
  }) => {
    const prefix = uniquePrefix('cb');
    const first = makeBreaker({ keyPrefix: prefix, isolateByModel: true, threshold: 1 });
    first.recordFailure(undefined);
    await trip(first);

    const fresh = makeBreaker(
      { keyPrefix: prefix, isolateByModel: true, threshold: 1 },
      newConnection(),
    );
    await waitUntil(() => fresh.getState?.('m') === 'open' && fresh.getState?.() === 'open');
  });

  it('a process that has never touched the key learns it is open on its very first call', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const a = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 30_000 });
    const b = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 30_000 });
    await trip(a);

    // Without prepare, b treats an unseen key as closed and lets this through.
    await b.prepare?.('m');

    expect(() => b.assertClosed('m')).toThrowError(/open/);
  });

  it('the first call after a cooldown is admitted as the trial, not rejected', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 250 });
    await trip(breaker);
    await sleep(350);

    await breaker.prepare?.('m');
    const call = callContext();

    expect(() => breaker.assertClosed('m', call)).not.toThrow();
    breaker.recordSuccess('m', call);
    await waitUntil(() => breaker.getState?.('m') === 'closed');
  });

  it('an open circuit is left alone until its cooldown is over, judged from the Redis clock', async ({
    newConnection,
    makeBreaker,
  }) => {
    // Its own connection: the spy counts every script on it, and the shared one serves the
    // concurrent tests in this file.
    const connection = newConnection();
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 500 }, connection);
    await trip(breaker);
    const evalSpy = spyOnScripts(connection);

    // A burst while the cooldown is running costs no Redis round trips at all.
    await Promise.all(Array.from({ length: 50 }, () => breaker.prepare?.('m')));
    expect(evalSpy).not.toHaveBeenCalled();

    await sleep(600);
    await breaker.prepare?.('m');
    // A stale Redis script cache can make one transition use EVALSHA then retry with EVAL.
    expect(evalSpy).toHaveBeenCalled();
    expect(breaker.getState?.('m')).toBe('half-open');
  });

  it('readState reports the live state, and a key that was never written as closed', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const a = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 30_000 });
    const b = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 30_000 });

    expect(await b.readState?.('m')).toBe('closed');
    await trip(a);
    expect(await b.readState?.('m')).toBe('open');
    expect(b.getState?.('m')).toBe('open'); // and the local copy followed

    a.close?.('m');
    await waitUntil(async () => (await b.readState?.('m')) === 'closed');
  });

  it('getState and readState report half-open once the cooldown has passed, before any call asks', async ({
    makeBreaker,
    newConnection,
  }) => {
    const prefix = uniquePrefix('cb');
    const a = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 300 });
    const b = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 300 }, newConnection());

    await trip(a);
    expect(await b.readState?.('m')).toBe('open');

    await waitUntil(() => a.getState?.('m') === 'half-open' && b.getState?.('m') === 'half-open');
    expect(await b.readState?.('m')).toBe('half-open');

    // Reporting it claims nothing: the trial is still there for the next call.
    a.recordSuccess('m', await claimTrial(a));
    await waitUntil(() => a.getState?.('m') === 'closed');
  });

  describe('through VernLLM', () => {
    it('a fresh process rejects on its first call when another process tripped the circuit', async ({
      makeBreaker,
    }) => {
      const prefix = uniquePrefix('cb');
      const a = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 30_000 });
      await trip(a);

      const llm = new VernLLM({
        client: okClient(),
        model: 'm',
        maxRetries: 0,
        circuitBreaker: makeBreaker({
          keyPrefix: prefix,
          threshold: 1,
          cooldownMs: 30_000,
          prepareTimeoutMs: 5000,
        }),
      });

      await expect(llm.call({ userContent: 'hi' })).rejects.toMatchObject({ type: 'circuit_open' });
    });

    it('the first call after the cooldown succeeds and closes the circuit', async ({
      makeBreaker,
    }) => {
      const prefix = uniquePrefix('cb');
      // A generous prepare timeout: under load the refresh can outlast the default,
      // and VernLLM would then decide on the still open local state and reject.
      const breaker = makeBreaker({
        keyPrefix: prefix,
        threshold: 1,
        cooldownMs: 250,
        prepareTimeoutMs: 5000,
      });
      await trip(breaker);
      await sleep(350);

      const llm = new VernLLM({
        client: okClient(),
        model: 'm',
        maxRetries: 0,
        circuitBreaker: breaker,
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: true })).resolves.toEqual({ ok: true });
      await waitUntil(async () => (await llm.readCircuitStates())[0]?.state === 'closed');
    });

    it('readCircuitStates returns the live state from Redis', async ({ makeBreaker }) => {
      const prefix = uniquePrefix('cb');
      const a = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 30_000 });
      await trip(a);
      const llm = new VernLLM({
        client: okClient(),
        model: 'm',
        circuitBreaker: makeBreaker({
          keyPrefix: prefix,
          isolateByModel: true,
          cooldownMs: 30_000,
        }),
      });

      // Isolated per model, so this process has nothing for it yet, and asks Redis.
      expect((await llm.readCircuitStates())[0]?.state).toBe('closed');
    });

    it('a hung Redis costs a call at most the timeout, then it goes through', async ({
      redis,
      makeBreaker,
    }) => {
      const prefix = uniquePrefix('cb');
      const warn = vi.fn();
      const logger: Logger = { debug: vi.fn(), warn, error: vi.fn() };
      const breaker = makeBreaker({ keyPrefix: prefix, prepareTimeoutMs: 100 });
      spyOnScripts(redis).mockImplementation(() => new Promise(() => {}));
      const llm = new VernLLM({ client: okClient(), model: 'm', logger, circuitBreaker: breaker });

      const started = Date.now();
      await expect(llm.call({ userContent: 'hi', jsonMode: true })).resolves.toEqual({ ok: true });

      expect(Date.now() - started).toBeLessThan(1500);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('longer than 100ms'));
    });

    it('Redis failing outright is a warning, not a failed call', async ({ redis, makeBreaker }) => {
      const warn = vi.fn();
      const logger: Logger = { debug: vi.fn(), warn, error: vi.fn() };
      const breaker = makeBreaker({ keyPrefix: uniquePrefix('cb') });
      spyOnScripts(redis).mockRejectedValue(new Error('Redis is down'));
      const llm = new VernLLM({ client: okClient(), model: 'm', logger, circuitBreaker: breaker });

      await expect(llm.call({ userContent: 'hi', jsonMode: true })).resolves.toEqual({ ok: true });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Redis is down'));
    });
  });
});

/** Asserts on elapsed time, so it runs on its own rather than next to other tests. */
describe('redisCircuitBreaker prepare with a slow Redis', () => {
  it('a hung Redis delays the first calls by the timeout, and later ones not at all', async ({
    redis,
    makeBreaker,
  }) => {
    const breaker = makeBreaker({ keyPrefix: uniquePrefix('cb'), prepareTimeoutMs: 100 });
    spyOnScripts(redis).mockImplementation(() => new Promise(() => {}));
    const llm = new VernLLM({
      client: okClient(),
      model: 'm',
      logger: 'silent',
      circuitBreaker: breaker,
    });

    await llm.call({ userContent: 'first' }); // pays the timeout
    const started = Date.now();
    for (let i = 0; i < 20; i++) await llm.call({ userContent: `later ${i}` });

    expect(Date.now() - started).toBeLessThan(400);
  });
});

// Not concurrent: each test moves Date.now, which every test in the file reads.
describe('redisCircuitBreaker seeded at startup, with a clock that disagrees with Redis', () => {
  const HOUR = 3_600_000;

  function skewClock(ms: number) {
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ms);
    onTestFinished(() => clock.mockRestore());
  }

  it.for([
    ['behind', -HOUR],
    ['ahead', HOUR],
  ] as const)(
    'a clock an hour %s still follows the cooldown in Redis',
    async ([, skew], { makeBreaker, newConnection }) => {
      const prefix = uniquePrefix('cb');
      const a = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 1000 });
      await trip(a);

      skewClock(skew);
      // Its own cooldown is much longer: the one that opened the circuit counts.
      const seeded = makeBreaker(
        { keyPrefix: prefix, threshold: 1, cooldownMs: 600_000 },
        newConnection(),
      );
      await waitUntil(() => seeded.getState?.('m') === 'open');
      const live = makeBreaker(
        { keyPrefix: prefix, threshold: 1, cooldownMs: 600_000 },
        newConnection(),
      );
      expect(await live.readState?.('m')).toBe('open');

      await waitUntil(
        () => seeded.getState?.('m') === 'half-open' && live.getState?.('m') === 'half-open',
      );
      expect(await live.readState?.('m')).toBe('half-open');
    },
  );

  it('falls back to its own cooldown for a circuit stored without one', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const [seconds] = await redis.time();
    await redis.hset(`${prefix}:m`, 'state', 'open', 'openedAt', Number(seconds) * 1000 - 5000);
    const breaker = makeBreaker({
      keyPrefix: prefix,
      isolateByModel: true,
      cooldownMs: 600_000,
    });

    expect(await breaker.readState?.('m')).toBe('open');
  });

  it('forgets a cooldown it had cached once Redis stores the circuit without one', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const opener = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 600_000 });
    const reader = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 1 });
    await trip(opener);
    expect(await reader.readState?.('m')).toBe('open');

    await redis.hdel(prefix, 'cooldown');
    await waitUntil(async () => (await reader.readState?.('m')) === 'half-open');
  });
});
