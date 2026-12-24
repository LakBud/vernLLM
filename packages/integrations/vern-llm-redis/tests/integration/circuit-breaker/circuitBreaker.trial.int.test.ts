import { describe, expect, vi } from 'vitest';

import { redisCircuitBreaker } from '../../../src/circuitBreaker.js';
import { fromIoredis } from '../../../src/clients/ioredis.js';
import {
  callContext,
  claimTrial,
  claimTrials,
  isOpen,
  learn,
  sleep,
  trip,
} from '../../breakerHelpers.js';
import { it } from '../../fixtures.js';
import { connect, spyOnScripts, uniquePrefix, waitUntil } from '../../helpers.js';

describe.concurrent('redisCircuitBreaker half-open trials, real Redis', () => {
  it('a trial call running longer than the lease keeps its trial', async ({
    makeBreaker,
    newConnection,
  }) => {
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const options: Parameters<typeof redisCircuitBreaker>[1] = {
      keyPrefix: uniquePrefix('cb'),
      threshold: 1,
      cooldownMs: 150,
      probeLeaseMs: 1200,
      onStateChange: (from, to) => {
        if (from === 'half-open' && to === 'closed') resolveClosed();
      },
    };
    const holder = makeBreaker(options);
    const other = makeBreaker(options, newConnection());

    await trip(holder);
    await learn(other);
    await sleep(200);

    const slow = await claimTrial(holder);
    // Three leases long. Without renewal the other process takes the trial over.
    await expect(claimTrial(other, { timeoutMs: 3600 })).rejects.toThrow('admitted 0 of 1');

    holder.recordSuccess('m', slow);
    await closed;
    expect(holder.getState?.('m')).toBe('closed');
  });

  it('a process spending its slot leaves the other slot for another process', async ({
    redis,
    newConnection,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const options = { keyPrefix: prefix, threshold: 1, cooldownMs: 150, halfOpenProbes: 2 };
    // Slower than claimTrial's retries, so several rejected attempts are in
    // flight at once, the way a busy Redis or a burst of calls would have them.
    const slowConnection = newConnection();
    const scripts = spyOnScripts(slowConnection);
    scripts.mockImplementation(async (command, ...args) => {
      await sleep(30);
      return scripts.real(command, ...args);
    });
    const first = redisCircuitBreaker(fromIoredis(slowConnection), {
      ...options,
      pollIntervalMs: 0,
      logger: 'silent',
    });
    const second = makeBreaker(options);

    await trip(first);
    await learn(second);
    await sleep(200);

    const held = await claimTrial(first);
    // Every check behind those attempts has landed.
    await sleep(150);
    expect(await redis.hget(prefix, 'slots')).toBe('1');

    const other = await claimTrial(second);
    expect(await redis.hget(prefix, 'slots')).toBe('0');

    first.recordSuccess('m', held);
    second.recordSuccess('m', other);
    await waitUntil(async () => (await redis.hget(prefix, 'state')) === 'closed');
    first.dispose();
  });

  it('a trial lease held by a process that never reports back is reclaimed, not held forever', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const holder = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 5000,
      probeLeaseMs: 400,
    });
    const other = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 5000,
      probeLeaseMs: 400,
    });

    await trip(holder);
    await learn(other);
    await redis.hset(prefix, 'openedAt', 0);

    // Claim without a context so no local heartbeat renews this simulated
    // abandoned trial. Do not poll the holder afterward: each check can win
    // a fresh slot once the lease lapses.
    try {
      holder.assertClosed('m');
    } catch {
      // The open circuit rejects while requesting its trial slot.
    }
    await waitUntil(async () => (await redis.hget(prefix, 'slots')) === '0');

    // While the lease is fresh, `other` is refused.
    await waitUntil(() => isOpen(other) && other.getState?.('m') === 'half-open');
    expect(isOpen(other)).toBe(true);

    // Once the lease lapses, `other`'s own next call wins it.
    const c = await claimTrial(other, { timeoutMs: 3000 });
    other.recordSuccess('m', c);
    await waitUntil(() => other.getState?.('m') === 'closed');
  });

  it('releaseTrial hands the slot back so the same process can retry immediately', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 150 });

    await trip(breaker);
    await sleep(200);

    const first = await claimTrial(breaker);
    expect(isOpen(breaker)).toBe(true); // only slot is in flight

    // The call ended in an error the breaker doesn't count.
    breaker.releaseTrial?.('m', first);
    await waitUntil(async () => (await redis.hget(prefix, 'slots')) === '1');

    const second = await claimTrial(breaker);
    breaker.recordSuccess('m', second);
    await waitUntil(() => breaker.getState?.('m') === 'closed');
  });

  it('releaseTrial is a no-op for a call that never held a slot', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 150 });

    await trip(breaker);
    await sleep(200);
    await claimTrial(breaker);

    breaker.releaseTrial?.('m', callContext());
    await sleep(100);

    expect(await redis.hget(prefix, 'slots')).toBe('0');
  });

  it('a late outcome from a holder whose lease was reclaimed cannot settle the new trial', async ({
    redis,
    newConnection,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    // `slow` is cut off from Redis for its renewals only, like a process
    // stalled or partitioned mid call, so its lease genuinely lapses.
    const slowConnection = newConnection();
    const scripts = spyOnScripts(slowConnection);
    scripts.mockImplementation((command, ...args) =>
      args.includes('renew')
        ? Promise.reject(new Error('partitioned'))
        : scripts.real(command, ...args),
    );
    const slow = redisCircuitBreaker(fromIoredis(slowConnection), {
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 150,
      probeLeaseMs: 300,
      pollIntervalMs: 0,
      logger: 'silent',
    });
    const fast = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 150,
      probeLeaseMs: 300,
    });

    await trip(slow);
    await learn(fast);
    await sleep(200);
    const slowCtx = await claimTrial(slow);

    // `slow`'s call outlives its 300ms lease; `fast` takes the slot over.
    const fastCtx = await claimTrial(fast, { timeoutMs: 5000 });

    // slow's stale success must not close the circuit.
    slow.recordSuccess('m', slowCtx);
    await sleep(150);
    expect(await redis.hget(prefix, 'state')).toBe('half-open');

    // fast's own success is the one that counts.
    fast.recordSuccess('m', fastCtx);
    await waitUntil(async () => (await redis.hget(prefix, 'state')) === 'closed');
    slow.dispose();
  });

  it('a late success from a call that started before the trip does not close an open circuit', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 5000 });

    await trip(breaker);

    // A call admitted while closed finishes after the trip.
    breaker.recordSuccess('m', callContext());
    await sleep(150);

    expect(await redis.hget(prefix, 'state')).toBe('open');
    expect(isOpen(breaker)).toBe(true);
  });

  it('an idle poll never wins a trial slot for a process with no recent calls', async ({
    redis,
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const idle = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 100,
      pollIntervalMs: 60,
    });

    // One call, so the key is tracked by the poll, then nothing.
    idle.recordFailure('m');
    await waitUntil(() => idle.getState?.('m') === 'open');
    await sleep(600);

    // Cooldown is long over and the poll has run many times, yet no trial
    // ever began on this process's behalf: still open, epoch never bumped.
    expect(await redis.hget(prefix, 'state')).toBe('open');
    expect(await redis.hget(prefix, 'epoch')).toBe('0');
  });
});

describe.concurrent('redisCircuitBreaker parity with core options, real Redis', () => {
  it('halfOpenProbes admits that many trials, and halfOpenSuccessRatio decides the outcome', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 150,
      halfOpenProbes: 3,
      halfOpenSuccessRatio: 2 / 3,
    });

    await trip(breaker);
    await sleep(200);

    const granted = await claimTrials(breaker, 3);
    expect(isOpen(breaker)).toBe(true); // no fourth slot

    breaker.recordSuccess('m', granted[0]);
    breaker.recordFailure('m', granted[1]);
    breaker.recordSuccess('m', granted[2]);

    // 2 of 3 succeeded, meeting the ratio.
    await waitUntil(() => breaker.getState?.('m') === 'closed');
  });

  it('settles both slots of one call that claimed two, as a hedged call does', async ({
    makeBreaker,
  }) => {
    const breaker = makeBreaker({
      keyPrefix: uniquePrefix('cb'),
      threshold: 1,
      cooldownMs: 150,
      halfOpenProbes: 2,
    });

    await trip(breaker);
    await sleep(200);

    const { state } = callContext();
    const chains = await claimTrials(breaker, 2, {
      makeContext: () => ({ requestId: 'r', state, claim: {} }),
    });
    for (const context of chains) breaker.recordSuccess('m', context);

    await waitUntil(() => breaker.getState?.('m') === 'closed');
  });

  it('a trial short of halfOpenSuccessRatio reopens the circuit', async ({ makeBreaker }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 150,
      halfOpenProbes: 2,
    });

    await trip(breaker);
    await sleep(200);

    const a = await claimTrial(breaker);
    const b = await claimTrial(breaker);
    breaker.recordSuccess('m', a);
    breaker.recordFailure('m', b);

    await waitUntil(() => breaker.getState?.('m') === 'open');
  });

  it('rolling tripping opens on failure ratio, not consecutive failures', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({
      keyPrefix: prefix,
      cooldownMs: 5000,
      tripping: { kind: 'rolling', windowMs: 10_000, minCalls: 4, failureRatio: 0.5 },
    });

    // fail, ok, fail, ok: never two in a row, ratio 0.5 once minCalls reached.
    breaker.recordFailure('m');
    breaker.recordSuccess('m');
    breaker.recordFailure('m');
    await sleep(100);
    expect(breaker.getState?.('m')).toBe('closed'); // only 3 calls, under minCalls

    breaker.recordSuccess('m');
    // Sequential outcomes are independent round trips, wait for each to land.
    await waitUntil(() => breaker.getState?.('m') === 'closed');
    breaker.recordFailure('m');
    await waitUntil(() => breaker.getState?.('m') === 'open');
  });

  it('getFailureBreakdown reports failures by error code, and a close clears it', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 10, cooldownMs: 5000 });

    breaker.recordFailure('m', undefined, 'request_timeout');
    breaker.recordFailure('m', undefined, 'request_timeout');
    breaker.recordFailure('m', undefined, undefined);
    await waitUntil(() => (breaker.getFailureBreakdown?.('m')?.unknown ?? 0) === 1);

    expect(breaker.getFailureBreakdown?.('m')).toEqual({ request_timeout: 2, unknown: 1 });

    breaker.close?.('m');
    await waitUntil(() => Object.keys(breaker.getFailureBreakdown?.('m') ?? {}).length === 0);
  });

  it('open() and close() force the transition from any process', async ({ redis, makeBreaker }) => {
    const prefix = uniquePrefix('cb');
    const a = makeBreaker({ keyPrefix: prefix, threshold: 10, cooldownMs: 5000 });
    const b = makeBreaker({ keyPrefix: prefix, threshold: 10, cooldownMs: 5000 });

    a.open?.('m');
    await waitUntil(() => a.getState?.('m') === 'open');

    // b only learns about it through a call of its own.
    await waitUntil(() => isOpen(b));
    expect(await redis.hget(prefix, 'state')).toBe('open');

    b.close?.('m');
    await waitUntil(async () => (await redis.hget(prefix, 'state')) === 'closed');
    await waitUntil(() => !isOpen(b));
  });
});

/**
 * These change something every test shares (the clock, randomness), so they
 * run on their own, after the concurrent blocks above have finished.
 */
describe('redisCircuitBreaker with a faked clock or randomness, real Redis', () => {
  it('cooldown is measured on the Redis clock, so a skewed client clock cannot pin a circuit open', async ({
    makeBreaker,
  }) => {
    const prefix = uniquePrefix('cb');
    const breaker = makeBreaker({ keyPrefix: prefix, threshold: 1, cooldownMs: 200 });

    // This process's clock is ten minutes ahead when it records the failure.
    const realNow = Date.now.bind(Date);
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10 * 60_000);
    breaker.recordFailure('m');
    await waitUntil(() => breaker.getState?.('m') === 'open');
    now.mockRestore();

    // Measured on Redis time, the cooldown ends ~200ms later. Measured on
    // the caller's clock it would have been ten minutes.
    const trial = await claimTrial(breaker, { timeoutMs: 2000 });
    breaker.recordSuccess('m', trial);
    await waitUntil(() => breaker.getState?.('m') === 'closed');
  });

  it('cooldownBackoff grows the cooldown on each repeat open', async ({ redis, makeBreaker }) => {
    const prefix = uniquePrefix('cb');
    // rand = 1, so jitter is a no-op and the growth is deterministic.
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    const breaker = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 100,
      cooldownBackoff: { multiplier: 3, maxMs: 10_000 },
    });

    await trip(breaker);
    expect(await redis.hget(prefix, 'cooldown')).toBe('100');

    await sleep(150);
    const trial = await claimTrial(breaker);
    breaker.recordFailure('m', trial);

    await waitUntil(async () => (await redis.hget(prefix, 'state')) === 'open');
    expect(await redis.hget(prefix, 'cooldown')).toBe('300');
    random.mockRestore();
  });

  it('the lowest jitter still waits the full base cooldown', async ({ redis, makeBreaker }) => {
    const prefix = uniquePrefix('cb');
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const breaker = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 100,
      cooldownBackoff: { multiplier: 3, maxMs: 10_000 },
    });

    await trip(breaker);
    expect(await redis.hget(prefix, 'cooldown')).toBe('100');

    await sleep(150);
    const trial = await claimTrial(breaker);
    breaker.recordFailure('m', trial);
    await waitUntil(async () => (await redis.hget(prefix, 'state')) === 'open');

    // Grown to 300, jittered only between the base and that.
    expect(await redis.hget(prefix, 'cooldown')).toBe('100');
    random.mockRestore();
  });

  it('jitters across the growth above the base, like core', async ({ redis, makeBreaker }) => {
    const prefix = uniquePrefix('cb');
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const breaker = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 100,
      cooldownBackoff: { multiplier: 3 },
    });

    await trip(breaker);
    await sleep(150);
    const trial = await claimTrial(breaker);
    breaker.recordFailure('m', trial);
    await waitUntil(async () => (await redis.hget(prefix, 'state')) === 'open');

    expect(await redis.hget(prefix, 'cooldown')).toBe('200');
    random.mockRestore();
  });

  it('a maxMs below the base caps the cooldown at maxMs', async ({ redis, makeBreaker }) => {
    const prefix = uniquePrefix('cb');
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const breaker = makeBreaker({
      keyPrefix: prefix,
      threshold: 1,
      cooldownMs: 1000,
      cooldownBackoff: { multiplier: 2, maxMs: 40 },
    });

    await trip(breaker);
    expect(await redis.hget(prefix, 'cooldown')).toBe('40');
    random.mockRestore();
  });
});

describe('redisCircuitBreaker dispose, real Redis', () => {
  it('stops polling and stays quiet once the client is closed', async () => {
    const redis = connect();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const breaker = redisCircuitBreaker(fromIoredis(redis), {
      keyPrefix: uniquePrefix('cb'),
      pollIntervalMs: 30,
    });

    breaker.recordFailure('m');
    await waitUntil(async () => breaker.getState?.('m') !== undefined);
    breaker.dispose();
    await redis.quit();

    await sleep(200);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('is idempotent', () => {
    const redis = connect();
    const breaker = redisCircuitBreaker(fromIoredis(redis), { keyPrefix: uniquePrefix('cb') });

    expect(() => {
      breaker.dispose();
      breaker.dispose();
    }).not.toThrow();
    return redis.quit();
  });
});
