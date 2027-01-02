import { createHash } from 'node:crypto';
import { RateLimiter } from 'vern-llm';
import { describe, expect, vi } from 'vitest';

import { fromIoredisSubscriber } from '../../../src/clients/ioredis.js';
import {
  GIVE_LEASE_SCRIPT,
  GIVE_SCRIPT,
  TAKE_SCRIPT,
  UNDO_TAKE_SCRIPT,
} from '../../../src/internal/rate-limit/scripts.js';
import { it } from '../../fixtures.js';
import { uniquePrefix, waitForRedisValue, waitUntil } from '../../helpers.js';

import type { RedisRateLimiterAdapter, RedisRateLimitOptions } from '../../../src/rateLimit.js';
import type { Redis } from 'ioredis';

describe.concurrent('redisRateLimit, real Redis, single process', () => {
  it('allows calls up to the requests-per-minute ceiling, then makes a further call wait', async ({
    redis,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({
      requestsPerMinute: 2,
      keyPrefix,
    });

    const first = await limiter.acquire(1);
    const second = await limiter.acquire(1);
    expect(first.waitedMs).toBeGreaterThanOrEqual(0);
    expect(second.waitedMs).toBeGreaterThanOrEqual(0);

    const controller = new AbortController();
    let settled = false;
    const thirdPromise = limiter
      .acquire(1, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        settled = true;
      });

    await waitForRedisValue(
      () => redis.hlen(`${keyPrefix}:queue`),
      (count) => count > 0,
      { timeoutMs: 2000, intervalMs: 10 },
    );
    expect(settled).toBe(false);

    controller.abort();
    await thirdPromise;
  });

  it('enforces max concurrency, blocking until a release frees a slot', async ({
    redis,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({
      maxConcurrent: 1,
      pollIntervalMs: 50,
      keyPrefix,
    });

    const { release } = await limiter.acquire(1);

    let secondResolved = false;
    const secondPromise = limiter.acquire(1).then((result) => {
      secondResolved = true;
      return result;
    });

    // Wait until the second call has actually blocked (entered the fair
    // queue) instead of a fixed sleep. A fixed 150ms flakes whenever that
    // call's first Redis round trip takes longer (Docker Desktop / WSL /
    // remote Redis, busy machine): the release lands first, the call takes
    // the slot immediately, and reason is undefined instead of
    // 'concurrency'. The queue entry is only written after a failed take,
    // so seeing it proves lastReason is already set.
    await waitForRedisValue(
      () => redis.hlen(`${keyPrefix}:queue`),
      (count) => count >= 2,
      {
        timeoutMs: 2000,
        intervalMs: 10,
      },
    );
    expect(secondResolved).toBe(false);

    release();
    const second = await secondPromise;
    expect(second.reason).toBe('concurrency');
  });

  it('reports no wait for calls that found room, however long Redis took', async ({
    makeLimiter,
  }) => {
    const limiter = makeLimiter({ maxConcurrent: 100, keyPrefix: uniquePrefix('rl') });
    const waits = new Set<unknown>();

    for (let i = 0; i < 50; i++) {
      const { waitedMs, reason, release } = await limiter.acquire(1);
      waits.add(waitedMs).add(reason);
      release();
    }

    expect([...waits]).toEqual([0, undefined]);
  });

  it('a call that only queued behind others reports its wait and a configured limit', async ({
    redis,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ tokensPerMinute: 1000, pollIntervalMs: 20, keyPrefix });
    await limiter.acquire(1000); // drains the bucket
    const queued = (count: number) =>
      waitForRedisValue(
        () => redis.hlen(`${keyPrefix}:queue`),
        (length) => length >= count,
      );
    const controller = new AbortController();
    const head = limiter.acquire(1000, controller.signal).catch(() => {});
    await queued(2);
    const second = limiter.acquire(0); // needs no tokens, so only the line holds it
    await queued(3);
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    await head;

    const behind = await second;
    expect(behind.reason).toBe('tpm');
    expect(behind.waitedMs).toBeGreaterThanOrEqual(40);
  });

  it('a rolled back call is not reported in flight', async ({ makeLimiter }) => {
    const limiter = makeLimiter({
      maxConcurrent: 5,
      requestsPerMinute: 1,
      maxQueueMs: 100,
      keyPrefix: uniquePrefix('rl'),
    });
    (await limiter.acquire(1)).release();

    await expect(limiter.acquire(1)).rejects.toMatchObject({ code: 'rate_limit_queue_timeout' });

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
  });

  it('tokens/min blocks a call whose estimate exceeds remaining budget, then admits it once it refills', async ({
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      tokensPerMinute: 6000, // 100/sec; leave enough deficit for Redis and event-loop latency
      keyPrefix: uniquePrefix('rl'),
    });

    await limiter.acquire(6000); // takes the entire bucket in one call
    const second = await limiter.acquire(500); // a 5-second refill, not a sub-second timing race

    expect(second.waitedMs).toBeGreaterThan(0);
    expect(second.reason).toBe('tpm');
  });

  it('release reconciles the tokens bucket, letting a later call in sooner than the full estimate would allow', async ({
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      tokensPerMinute: 120,
      keyPrefix: uniquePrefix('rl'),
    });

    const first = await limiter.acquire(100);
    first.release(10); // actually used far less than estimated, gives 90 back

    const second = await limiter.acquire(50);
    // Without the 90-token refund, this would wait about 15 seconds to refill.
    expect(second.waitedMs).toBeLessThan(7_500);
  });

  it('throws once maxQueueMs is exceeded while genuinely out of capacity', async ({
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      requestsPerMinute: 1, // one per minute: the second call has nowhere near enough time
      maxQueueMs: 300,
      keyPrefix: uniquePrefix('rl'),
    });

    await limiter.acquire(1);
    await expect(limiter.acquire(1)).rejects.toMatchObject({ type: 'rate_limited' });
  });
});

describe.concurrent('redisRateLimit, real Redis, AIMD shared across two processes', () => {
  it.for([true, false])(
    'maxQueueSize counts waiters across processes (fairQueue %s)',
    async (fairQueue, { redis, makeLimiter, newConnection }) => {
      const shared = {
        keyPrefix: uniquePrefix('rl'),
        maxConcurrent: 1,
        maxQueueSize: 1,
        maxQueueMs: 5000,
        pollIntervalMs: 50,
        fairQueue,
      };
      const processA = makeLimiter(shared, newConnection());
      const processB = makeLimiter(shared, newConnection());
      const held = await processA.acquire(1);

      const controller = new AbortController();
      const waiting = processA.acquire(1, controller.signal).catch((e: unknown) => e);
      await waitForRedisValue(
        () => redis.hlen(`${shared.keyPrefix}:queue`),
        (count) => count >= 2,
        { timeoutMs: 2000, intervalMs: 10 },
      );

      // processB has no waiter of its own, but the line is full.
      await expect(processB.acquire(1)).rejects.toMatchObject({ code: 'rate_limit_queue_full' });

      controller.abort();
      await waiting;
      held.release();
      await expect(processB.acquire(1)).resolves.toBeDefined();
    },
  );

  describe('AIMD shrinks once per window across processes', () => {
    const aimd = { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 };

    /** Two limiters on one prefix, as two processes, and the ceiling key they share. */
    function twoProcesses(
      makeLimiter: (options: RedisRateLimitOptions, connection?: Redis) => RedisRateLimiterAdapter,
      newConnection: () => Redis,
    ) {
      const keyPrefix = uniquePrefix('rl');
      const options = { requestsPerMinute: 16, aimd, keyPrefix };
      return {
        a: makeLimiter(options, newConnection()),
        b: makeLimiter(options, newConnection()),
        capKey: `{${keyPrefix}:rpm}:aimd`,
      };
    }

    /** Redis's clock in ms, the one the shrink window is measured on. */
    async function redisNow(redis: Redis): Promise<number> {
      const [seconds, micros] = await redis.time();
      return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
    }

    const cap = async (redis: Redis, key: string) => Number(await redis.hget(key, 'cap'));

    it('a burst of signals from two processes shrinks the ceiling once', async ({
      redis,
      makeLimiter,
      newConnection,
    }) => {
      const { a, b, capKey } = twoProcesses(makeLimiter, newConnection);

      for (let i = 0; i < 4; i++) {
        a.signalRateLimit();
        b.signalRateLimit();
      }
      await waitUntil(async () => (await cap(redis, capKey)) === 8);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(await cap(redis, capKey)).toBe(8);
    });

    it('shrinks again once the window has passed', async ({
      redis,
      makeLimiter,
      newConnection,
    }) => {
      const { a, b, capKey } = twoProcesses(makeLimiter, newConnection);
      a.signalRateLimit();
      await waitUntil(async () => (await cap(redis, capKey)) === 8);

      // As if the last shrink were just over a window ago.
      await redis.hset(capKey, 'shrunkAt', (await redisNow(redis)) - 60_001);
      b.signalRateLimit();

      await waitUntil(async () => (await cap(redis, capKey)) === 4);
    });

    it('a last shrink stamped in the future does not block the next one', async ({
      redis,
      makeLimiter,
      newConnection,
    }) => {
      const { a, capKey } = twoProcesses(makeLimiter, newConnection);
      await redis.hset(capKey, 'cap', 16, 'shrunkAt', (await redisNow(redis)) + 3_600_000);

      a.signalRateLimit();

      await waitUntil(async () => (await cap(redis, capKey)) === 8);
    });

    it('growth is never held back by the window', async ({ redis, makeLimiter, newConnection }) => {
      const { a, b, capKey } = twoProcesses(makeLimiter, newConnection);
      a.signalRateLimit();
      await waitUntil(async () => (await cap(redis, capKey)) === 8, { timeoutMs: 5000 });

      (await b.acquire(1)).release(1, true);

      await waitUntil(async () => (await cap(redis, capKey)) === 8.125, { timeoutMs: 5000 });
    });
  });

  it.for([
    { seed: 1, start: 16, increaseBy: 10, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 },
    { seed: 2, start: 3, increaseBy: 500, decreaseFactor: 0.7, minCapacity: 1.5, maxCapacity: 900 },
    { seed: 3, start: 90, increaseBy: 0.3, decreaseFactor: 0.9, minCapacity: 50, maxCapacity: 91 },
  ])(
    'keeps the same AIMD ceiling as the in memory limiter over random calls, seed $seed',
    async ({ seed, start, ...limits }, { redis, makeLimiter }) => {
      const keyPrefix = uniquePrefix('rl');
      const options = {
        requestsPerMinute: start,
        aimd: { ...limits, proactiveFloor: 5 },
      };
      const shared = makeLimiter({ ...options, keyPrefix });
      // Private state, so a success needs no room in core and time passes without fake timers.
      const local = new RateLimiter(options) as unknown as Pick<
        RateLimiter,
        'signalRateLimit' | 'reactToRateLimitHint'
      > & {
        requests: { getCapacity(): number };
        lastShrinkAt?: number;
        makeRelease(tokens: number): (actualTokens?: number, success?: boolean) => void;
      };
      const capKey = `{${keyPrefix}:rpm}:aimd`;
      const stored = async () => Number((await redis.hget(capKey, 'cap')) ?? start);
      let state = seed;
      const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;

      for (let step = 0; step < 300; step++) {
        const pick = random();

        if (pick < 0.7) {
          const success = pick < 0.6;
          await redis.del(`${keyPrefix}:rpm`); // a full bucket, so the take never waits
          (await shared.acquire(0)).release(undefined, success);
          local.makeRelease(0)(undefined, success);
        } else if (pick < 0.8) {
          shared.signalRateLimit();
          local.signalRateLimit();
        } else if (pick < 0.85) {
          const hint = { remainingRequests: Math.floor(random() * 10) };
          shared.reactToRateLimitHint(hint);
          local.reactToRateLimitHint(hint);
        } else if (local.lastShrinkAt !== undefined) {
          // Time passing, as both see it: the last shrink moves further back.
          local.lastShrinkAt -= 25_000;
          await redis.hincrby(capKey, 'shrunkAt', -25_000);
        }

        await waitUntil(async () => (await stored()) === local.requests.getCapacity(), {
          intervalMs: 2,
        });
      }
    },
  );

  it('a shrunk ceiling survives the bucket expiring while idle', async ({ redis, makeLimiter }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({
      requestsPerMinute: 10,
      aimd: { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 },
      keyPrefix,
    });

    limiter.signalRateLimit(); // 10 -> 5
    await waitUntil(async () => Number(await redis.hget(`{${keyPrefix}:rpm}:aimd`, 'cap')) === 5);

    // What two idle minutes do to the bucket's own hash.
    await redis.del(`${keyPrefix}:rpm`);

    expect((await limiter.readState()).requestsRemaining).toBe(5);
    expect(await redis.pttl(`{${keyPrefix}:rpm}:aimd`)).toBe(-1);
  });

  const bounded = (minCapacity: number, maxCapacity: number) => ({
    increaseBy: 10,
    decreaseFactor: 0.5,
    minCapacity,
    maxCapacity,
  });

  it('a lowered maxCapacity binds every read, take, grow and shrink, beside an older config', async ({
    redis,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const capKey = `{${keyPrefix}:rpm}:aimd`;
    const old = makeLimiter({ requestsPerMinute: 1000, aimd: bounded(10, 1000), keyPrefix });
    const lowered = makeLimiter({ requestsPerMinute: 20, aimd: bounded(10, 20), keyPrefix });
    const storedCap = async () => Number(await redis.hget(capKey, 'cap'));

    (await old.acquire(0)).release(undefined, true);
    await waitUntil(async () => (await storedCap()) === 1000);

    expect((await lowered.readState()).requestsRemaining).toBe(20);
    const taken = await lowered.acquire(0);
    expect(lowered.getState?.().requestsRemaining).toBeLessThan(20);

    taken.release(undefined, true);
    await waitUntil(async () => (await storedCap()) === 20);
    await redis.hset(capKey, 'cap', 1000); // the older process grows it again
    lowered.signalRateLimit();
    await waitUntil(async () => (await storedCap()) === 10);
  });

  it.for([
    ['a start', undefined],
    ['a stored ceiling', 5],
  ] as const)(
    '%s below minCapacity is raised to it, so a rate limit signal never raises the ceiling',
    async ([, stored], { redis, makeLimiter }) => {
      const keyPrefix = uniquePrefix('rl');
      const capKey = `{${keyPrefix}:rpm}:aimd`;
      if (stored) await redis.hset(capKey, 'cap', stored);
      const limiter = makeLimiter({ requestsPerMinute: 5, aimd: bounded(20, 100), keyPrefix });

      expect(limiter.getState?.().requestsRemaining).toBe(20);
      expect((await limiter.readState()).requestsRemaining).toBe(20);
      limiter.signalRateLimit();
      await waitUntil(async () => Number(await redis.hget(capKey, 'cap')) === 20);
    },
  );

  it('starts the AIMD ceiling no higher than maxCapacity', async ({ makeLimiter }) => {
    const limiter = makeLimiter({
      requestsPerMinute: 50,
      aimd: { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 20 },
      keyPrefix: uniquePrefix('rl'),
    });

    expect(limiter.getState?.().requestsRemaining).toBe(20);
    expect((await limiter.readState()).requestsRemaining).toBe(20);
  });

  it('a shrink signaled by one process lowers the ceiling every process reads', async ({
    newConnection,
    makeLimiter,
  }) => {
    const redisB = newConnection();
    const keyPrefix = uniquePrefix('rl');
    const aimd = { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 };

    const limiterA = makeLimiter({
      requestsPerMinute: 10,
      aimd,
      keyPrefix,
    });
    // Constructed to prove the key isn't scoped to one adapter instance;
    // its own reads go through the same Redis key regardless.
    makeLimiter({ requestsPerMinute: 10, aimd, keyPrefix }, redisB);

    limiterA.signalRateLimit(); // 10 -> 5

    // Read the shared ceiling directly from process B's own connection,
    // proving the write landed in the one key both processes read,
    // rather than relying on real-time refill to observe the effect.
    await waitUntil(async () => {
      const cap = await redisB.hget(`{${keyPrefix}:rpm}:aimd`, 'cap');
      return Number(cap) === 5;
    });
  });

  it('a successful release grows the ceiling for every process', async ({
    newConnection,
    makeLimiter,
  }) => {
    const redisB = newConnection();
    const keyPrefix = uniquePrefix('rl');
    const aimd = { increaseBy: 5, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 };

    const limiterA = makeLimiter({ requestsPerMinute: 1, aimd, keyPrefix });

    const first = await limiterA.acquire(1);
    first.release(undefined, true); // grows 1 -> 6

    await waitUntil(async () => {
      const cap = await redisB.hget(`{${keyPrefix}:rpm}:aimd`, 'cap');
      return Number(cap) === 6;
    });
  });
});

describe.concurrent('redisRateLimit, real Redis, clamped AIMD values', () => {
  const cases = [
    { increaseBy: -1, decreaseFactor: 1.5, shrunk: 10, grown: 10 },
    { increaseBy: 0, decreaseFactor: 0, shrunk: 1, grown: 1 },
  ];

  for (const { increaseBy, decreaseFactor, shrunk, grown } of cases) {
    it(`accepts increaseBy ${increaseBy} and decreaseFactor ${decreaseFactor} like core`, async ({
      redis,
      makeLimiter,
    }) => {
      const keyPrefix = uniquePrefix('rl');
      const options = {
        requestsPerMinute: 10,
        aimd: { increaseBy, decreaseFactor, minCapacity: 1, maxCapacity: 100 },
      };
      expect(() => new RateLimiter(options)).not.toThrow();
      const limiter = makeLimiter({ ...options, keyPrefix });
      const cap = async () => Number(await redis.hget(`{${keyPrefix}:rpm}:aimd`, 'cap'));

      limiter.signalRateLimit();
      await waitUntil(async () => (await cap()) === shrunk);

      (await limiter.acquire(1)).release(undefined, true);
      // Answered after the grow, which was sent first on the same connection.
      await limiter.readState();
      expect(await cap()).toBe(grown);
    });
  }
});

describe.concurrent('redisRateLimit, real Redis, a token debt outlives two idle minutes', () => {
  it('keeps the key until the bucket has refilled whole', async ({ redis, makeLimiter }) => {
    const keyPrefix = uniquePrefix('rl');
    const key = `${keyPrefix}:tpm`;
    const limiter = makeLimiter({ tokensPerMinute: 1000, keyPrefix });

    const held = await limiter.acquire(100);
    expect(await redis.pttl(key)).toBeLessThanOrEqual(120_000);

    // Nearly 9000 tokens of debt, so about 10 minutes until full.
    held.release(10_000);
    await waitUntil(async () => Number(await redis.hget(key, 'avail')) < -8000);
    expect(await redis.pttl(key)).toBeGreaterThan(590_000);

    // A take that is refused rewrites the key, and must not cut it short.
    const controller = new AbortController();
    const waiting = limiter.acquire(100, controller.signal).catch(() => undefined);
    await waitUntil(async () => (await redis.exists(`${keyPrefix}:queue`)) === 1);
    expect(await redis.pttl(key)).toBeGreaterThan(590_000);
    controller.abort();
    await waiting;
  });

  it('repays a debt charged after the bucket expired from when it was charged', async ({
    redis,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const key = `${keyPrefix}:tpm`;
    const limiter = makeLimiter({ tokensPerMinute: 1000, keyPrefix });

    const held = await limiter.acquire(100);
    await redis.del(key);
    held.release(5000);

    await waitUntil(async () => (await redis.exists(key)) === 1);
    expect(await redis.hexists(key, 'last')).toBe(1);
    expect(await redis.pttl(key)).toBeGreaterThan(290_000);
  });

  it('keeps a debt too large to repay for one day', async ({ redis, makeLimiter }) => {
    const keyPrefix = uniquePrefix('rl');
    const key = `${keyPrefix}:tpm`;
    const limiter = makeLimiter({ tokensPerMinute: 1000, keyPrefix });

    (await limiter.acquire(100)).release(Number.MAX_VALUE);

    await waitUntil(async () => (await redis.pttl(key)) > 86_000_000);
    expect(await redis.pttl(key)).toBeLessThanOrEqual(86_400_000);
  });

  it('keeps the debt that is left after a take is undone', async ({ redis }) => {
    const key = `${uniquePrefix('rl')}:tpm`;

    await redis.eval(TAKE_SCRIPT, 1, key, 1000, 100, 'take');
    await redis.eval(GIVE_SCRIPT, 1, key, 1000, -5000);
    await redis.eval(UNDO_TAKE_SCRIPT, 1, key, 1000, 'take');

    // 4000 tokens of debt are left, so about 5 minutes until full.
    expect(Number(await redis.hget(key, 'avail'))).toBeLessThan(-3900);
    expect(await redis.pttl(key)).toBeGreaterThan(290_000);
  });
});

describe.concurrent('redisRateLimit, real Redis, concurrency wake via subscriber', () => {
  it('a release from one process wakes a waiter blocked on another process, faster than the fallback poll interval', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const redisB = newConnection();
    const keyPrefix = uniquePrefix('rl');
    const fallbackPollIntervalMs = 5000;

    const subA = newConnection();
    const subB = newConnection();

    // Real signals instead of a guessed delay. ioredis doesn't emit a
    // 'subscribe' event on the client in this setup, but subscribe()'s
    // own promise resolves reliably once the channel is confirmed live,
    // so wrap it to expose that as a readiness signal from outside —
    // redisRateLimit still drives the real subscribe() call underneath.
    function trackSubscribe(client: Redis): Promise<void> {
      return new Promise((resolve) => {
        const original = client.subscribe.bind(client);
        client.subscribe = ((...args: Parameters<typeof original>) => {
          const result = original(...args);
          void result.then(() => resolve());
          return result;
        }) as typeof client.subscribe;
      });
    }
    const subscriberAReady = trackSubscribe(subA);
    const subscriberBReady = trackSubscribe(subB);

    const limiterA = makeLimiter(
      {
        maxConcurrent: 1,
        keyPrefix,
        subscriber: fromIoredisSubscriber(subA),
      },
      redis,
    );
    const limiterB = makeLimiter(
      {
        maxConcurrent: 1,
        pollIntervalMs: fallbackPollIntervalMs, // deliberately slow fallback, to prove the wake beat it
        keyPrefix,
        subscriber: fromIoredisSubscriber(subB),
      },
      redisB,
    );

    const { release } = await limiterA.acquire(1);

    const waiter = limiterB.acquire(1);

    // limiterB.acquire's failed take attempt is the first command it sends
    // on redisB; waiter registration is synchronous local state set right
    // in that attempt's continuation, so a follow-up command on that same
    // connection only resolves once that continuation has already run,
    // since ioredis delivers responses on one connection strictly in order.
    await redisB.ping();
    await Promise.all([subscriberAReady, subscriberBReady]);

    const releasedAt = Date.now();
    release();

    await waiter;
    expect(Date.now() - releasedAt).toBeLessThan(fallbackPollIntervalMs);
  });
});

describe.concurrent('redisRateLimit observation order, real Redis', () => {
  const options = () => ({
    keyPrefix: uniquePrefix('rl-order'),
    fairQueue: false,
    maxConcurrent: 2,
  });

  it('counts a grant sent by SHA1 behind a first read that Redis ran before it', async ({
    makeLimiter,
  }) => {
    const limiter = makeLimiter(options());
    await limiter.acquire(1);

    await Promise.all([limiter.acquire(1), limiter.readState()]);

    expect(limiter.getState?.().concurrentInFlight).toBe(2);
  });

  it('counts a grant resent after NOSCRIPT behind a read that Redis ran before it', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter(options());
    await limiter.acquire(1);
    await limiter.readState();
    // As after a restart or failover: the take misses, and its source goes out behind a read
    // issued while the miss was on its way back.
    let reading: Promise<unknown> | undefined;
    vi.spyOn(redis, 'evalsha').mockImplementationOnce((() => {
      reading = limiter.readState();
      return Promise.reject(new Error('NOSCRIPT No matching script. Please use EVAL.'));
    }) as never);

    await limiter.acquire(1);
    await reading;

    expect(limiter.getState?.().concurrentInFlight).toBe(2);
  });

  /**
   * Makes `script` miss Redis's cache once, as after a restart or failover, with a read issued
   * while the miss is on its way back, so Redis runs the read before the resent source.
   */
  function missOnceBehindRead(redis: Redis, script: string, limiter: RedisRateLimiterAdapter) {
    const dropped = createHash('sha1').update(script).digest('hex');
    const evalsha = redis.evalsha.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    let reading: Promise<unknown> | undefined;
    vi.spyOn(redis, 'evalsha').mockImplementation(((sha: string, ...args: unknown[]) => {
      if (sha !== dropped || reading) return evalsha(sha, ...args);
      reading = limiter.readState();
      return Promise.reject(new Error('NOSCRIPT No matching script. Please use EVAL.'));
    }) as never);
    return { read: () => vi.waitFor(() => expect(reading).toBeDefined()).then(() => reading) };
  }

  it('keeps a release over a read Redis runs before the resent release', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter(options());
    (await limiter.acquire(1)).release(); // the release is sent by SHA1 from here on
    const held = await limiter.acquire(1);
    const miss = missOnceBehindRead(redis, GIVE_LEASE_SCRIPT, limiter);

    held.release();
    await miss.read();

    expect(limiter.getState?.().concurrentInFlight).toBe(0);
  });

  it('keeps a token refund over a read Redis runs before the resent refund', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      keyPrefix: uniquePrefix('rl-order'),
      fairQueue: false,
      tokensPerMinute: 1000,
    });
    (await limiter.acquire(500)).release(0);
    const held = await limiter.acquire(500);
    const miss = missOnceBehindRead(redis, GIVE_SCRIPT, limiter);

    held.release(100);
    await miss.read();

    // 400 back on the 500 left, plus what refilled since.
    expect(limiter.getState?.().tokensRemaining).toBeGreaterThanOrEqual(900);
  });
});
