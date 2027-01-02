import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { redisCircuitBreaker } from '../../../src/circuitBreaker.js';
import { fromIoredis, fromIoredisSubscriber } from '../../../src/clients/ioredis.js';
import { callContext, claimTrial, claimTrials } from '../../breakerHelpers.js';
import {
  connect,
  repliesApplied,
  spyOnScripts,
  trackReplies,
  uniquePrefix,
  waitForSubscribers,
  waitUntil,
} from '../../helpers.js';

import type { Redis } from 'ioredis';

describe('redisCircuitBreaker, real Redis, single process', () => {
  let redis: Redis;

  beforeEach(() => {
    redis = connect();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('opens after threshold consecutive failures and blocks further calls', async () => {
    const breaker = redisCircuitBreaker(fromIoredis(redis), {
      threshold: 2,
      cooldownMs: 500,
      keyPrefix: uniquePrefix('cb'),
    });

    expect(() => breaker.assertClosed('m')).not.toThrow();
    breaker.recordFailure('m');
    breaker.recordFailure('m');

    // Waits for recordFailure's own background confirmation against
    // Redis to land in the local cache, rather than a fixed sleep that
    // flakes whenever that one round trip happens to take longer.
    await waitUntil(() => {
      try {
        breaker.assertClosed('m');
        return false;
      } catch {
        return true;
      }
    });

    expect(() => breaker.assertClosed('m')).toThrow();
  });

  it('a success in between failures resets the consecutive failure count', async () => {
    const tracked = trackReplies(fromIoredis(redis));
    const breaker = redisCircuitBreaker(tracked.client, {
      threshold: 2,
      cooldownMs: 500,
      keyPrefix: uniquePrefix('cb'),
    });

    breaker.recordFailure('m');
    breaker.recordSuccess('m');
    breaker.recordFailure('m');

    await tracked.replied();

    // Only one consecutive failure since the reset, still under threshold.
    expect(() => breaker.assertClosed('m')).not.toThrow();
  });

  it('transitions open to half-open once the cooldown elapses, allowing a trial call through', async () => {
    const breaker = redisCircuitBreaker(fromIoredis(redis), {
      threshold: 1,
      cooldownMs: 300,
      keyPrefix: uniquePrefix('cb'),
    });

    breaker.recordFailure('m');
    await waitUntil(() => {
      try {
        breaker.assertClosed('m');
        return false;
      } catch {
        return true;
      }
    });
    expect(() => breaker.assertClosed('m')).toThrow();

    await new Promise((resolve) => setTimeout(resolve, 300));

    // Cooldown has elapsed, but nothing has confirmed that with Redis
    // yet: assertClosed never optimistically guesses, so the next call
    // right after cooldown can still throw while it kicks off the async
    // confirmation in the background. Only once that confirmation lands
    // (this process wins the trial) does a call finally get through.
    await waitUntil(() => {
      try {
        breaker.assertClosed('m');
        return true;
      } catch {
        return false;
      }
    });
  });

  it('trips on its own while Redis is down, and goes back to the shared state once Redis answers', async () => {
    const breaker = redisCircuitBreaker(fromIoredis(redis), {
      threshold: 2,
      keyPrefix: uniquePrefix('cb'),
      pollIntervalMs: 0,
      logger: 'silent',
    });
    const scripts = spyOnScripts(redis);
    scripts.mockRejectedValue(new Error('Redis is down'));

    breaker.recordFailure('m');
    // The call that finds Redis down switches to the local breaker once its script rejects.
    await Promise.resolve(scripts.mock.results[0]?.value).catch(() => {});
    // Then a macrotask, so the rejection has passed every promise between here and the breaker.
    await new Promise((resolve) => setTimeout(resolve, 0));
    breaker.recordFailure('m');
    breaker.recordFailure('m');

    // Without the local breaker this circuit could never open while Redis is down.
    expect(breaker.getState?.('m')).toBe('open');
    expect(() => breaker.assertClosed('m')).toThrow();

    // Redis never saw a failure, so once it answers the shared circuit is closed again.
    scripts.restore();
    await waitUntil(() => {
      try {
        breaker.assertClosed('m');
        return true;
      } catch {
        return false;
      }
    });
    expect(breaker.getState?.('m')).toBe('closed');

    breaker.dispose();
  });

  it('isolateByModel keeps a failing model from blocking a different, healthy model', async () => {
    const breaker = redisCircuitBreaker(fromIoredis(redis), {
      threshold: 1,
      cooldownMs: 10_000,
      isolateByModel: true,
      keyPrefix: uniquePrefix('cb'),
    });

    breaker.recordFailure('bad-model');
    await waitUntil(() => {
      try {
        breaker.assertClosed('bad-model');
        return false;
      } catch {
        return true;
      }
    });

    expect(() => breaker.assertClosed('bad-model')).toThrow();
    expect(() => breaker.assertClosed('good-model')).not.toThrow();
  });
});

describe('redisCircuitBreaker, real Redis, two processes sharing state', () => {
  let redisA: Redis;
  let redisB: Redis;

  beforeEach(() => {
    redisA = connect();
    redisB = connect();
  });

  afterEach(async () => {
    await redisA.quit();
    await redisB.quit();
  });

  it('a trip recorded by one adapter is enforced by a second adapter reading the same key', async () => {
    const keyPrefix = uniquePrefix('cb');
    const breakerA = redisCircuitBreaker(fromIoredis(redisA), {
      threshold: 1,
      cooldownMs: 10_000,
      keyPrefix,
    });
    const breakerB = redisCircuitBreaker(fromIoredis(redisB), {
      threshold: 1,
      cooldownMs: 10_000,
      keyPrefix,
    });

    breakerA.recordFailure('m');

    // breakerB's own local cache never saw the failure directly, only
    // its own background check against the shared Redis key confirms
    // it. The first assertClosed call kicks that check off but can't
    // throw yet, the local cache hasn't updated; poll until it has,
    // rather than a fixed sleep that flakes whenever that round trip
    // happens to take longer than the wait chosen.
    await waitUntil(() => {
      try {
        breakerB.assertClosed('m');
        return false;
      } catch {
        return true;
      }
    });

    expect(() => breakerB.assertClosed('m')).toThrow();
  });

  it('with a subscriber on each side, a transition propagates without either process needing its own recorded outcome first', async () => {
    const keyPrefix = uniquePrefix('cb');
    const events: Array<{ from: string; to: string }> = [];

    const breakerA = redisCircuitBreaker(fromIoredis(redisA), {
      threshold: 1,
      cooldownMs: 10_000,
      keyPrefix,
      subscriber: fromIoredisSubscriber(redisA.duplicate()),
    });
    const breakerB = redisCircuitBreaker(fromIoredis(redisB), {
      threshold: 1,
      cooldownMs: 10_000,
      keyPrefix,
      subscriber: fromIoredisSubscriber(redisB.duplicate()),
      onStateChange: (from, to) => events.push({ from, to }),
    });

    // subscribe() isn't awaited by the adapter (fire-and-forget, as in
    // production), so wait for both SUBSCRIBEs to land before the transition
    // fires, or its message would be missed.
    await waitForSubscribers(redisA, `${keyPrefix}:events`, 2);

    breakerA.recordFailure('m');

    // breakerB never called recordFailure itself, pub/sub alone should
    // deliver the transition. Waiting on events rather than polling
    // assertClosed keeps its own checks out of the way, so this proves
    // the message path specifically.
    await waitUntil(() => events.length > 0);

    expect(() => breakerB.assertClosed('m')).toThrow();
    expect(events).toContainEqual({ from: 'closed', to: 'open' });
  });

  it('each process reports one change once, however many checks, replies and messages carry it', async () => {
    const keyPrefix = uniquePrefix('cb');
    const eventsA: string[] = [];
    const eventsB: string[] = [];
    const subscriberA = redisA.duplicate();
    const subscriberB = redisB.duplicate();
    const trackedA = trackReplies(fromIoredis(redisA));
    const trackedB = trackReplies(fromIoredis(redisB));
    const make = ({ client }: typeof trackedA, subscriber: Redis, events: string[]) =>
      redisCircuitBreaker(client, {
        threshold: 1,
        cooldownMs: 10_000,
        keyPrefix,
        pollIntervalMs: 0,
        logger: 'silent',
        subscriber: fromIoredisSubscriber(subscriber),
        onStateChange: (from, to) => events.push(`${from}->${to}`),
      });
    const breakerA = make(trackedA, subscriberA, eventsA);
    const breakerB = make(trackedB, subscriberB, eventsB);
    await waitForSubscribers(redisA, `${keyPrefix}:events`, 2);

    breakerA.recordFailure('m');
    breakerA.recordFailure('m');
    // Checks on both sides race the reply and the pub/sub message.
    for (let i = 0; i < 10; i++) {
      for (const breaker of [breakerA, breakerB]) {
        try {
          breaker.assertClosed('m');
        } catch {
          // Rejected once the trip is known, which is fine here.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await waitUntil(() => eventsA.length > 0 && eventsB.length > 0);
    await trackedA.replied();
    await trackedB.replied();
    // Anything published before a PING reaches its subscriber ahead of the answer.
    await subscriberA.ping();
    await subscriberB.ping();

    expect(eventsA).toEqual(['closed->open']);
    expect(eventsB).toEqual(['closed->open']);

    breakerA.dispose();
    breakerB.dispose();
    await subscriberA.quit();
    await subscriberB.quit();
  });
});

const DAY_MS = 86_400_000;

const added: string[] = [];
/** A prefix whose keys `dropKeys` removes, since some are kept for over a day. */
const ownPrefix = () => {
  const prefix = uniquePrefix('cb');
  added.push(prefix);
  return prefix;
};
async function dropKeys(redis: Redis) {
  for (const prefix of added.splice(0)) {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length > 0) await redis.del(...keys);
  }
}

const ROLLING = { kind: 'rolling', windowMs: 60_000, minCalls: 1, failureRatio: 0.5 } as const;

type Breaker = ReturnType<typeof redisCircuitBreaker>;

describe('redisCircuitBreaker, late outcomes', () => {
  let redisA: Redis;
  let redisB: Redis;
  let trackedA: ReturnType<typeof trackReplies>;
  let trackedB: ReturnType<typeof trackReplies>;

  beforeEach(() => {
    redisA = connect();
    redisB = connect();
    trackedA = trackReplies(fromIoredis(redisA));
    trackedB = trackReplies(fromIoredis(redisB));
  });

  afterEach(async () => {
    await dropKeys(redisA);
    await redisA.quit();
    await redisB.quit();
  });

  const make = (redis: Redis, keyPrefix: string, options: object = {}) =>
    redisCircuitBreaker((redis === redisA ? trackedA : trackedB).client, {
      threshold: 1,
      cooldownMs: 50,
      pollIntervalMs: 0,
      keyPrefix,
      logger: 'silent',
      ...options,
    });

  /** Waits for everything sent so far to be answered and applied, checks included. */
  const answered = async () => {
    await trackedA.replied();
    await trackedB.replied();
  };

  /** Admits one call and returns its context, as `VernLLM` would. */
  const admit = (breaker: Breaker, model = 'm') => {
    const context = callContext();
    breaker.assertClosed(model, context);
    return context;
  };

  /** Opens the circuit and closes it again through a successful trial. */
  async function openAndRecover(breaker: Breaker, model = 'm') {
    breaker.recordFailure(model, admit(breaker, model));
    await waitUntil(async () => (await breaker.readState!(model)) === 'half-open');
    await breaker.prepare!(model);
    breaker.recordSuccess(model, admit(breaker, model));
    await waitUntil(async () => (await breaker.readState!(model)) === 'closed');
  }

  it.each([
    ['consecutive', false, {}],
    ['consecutive by model', true, {}],
    ['rolling', false, { tripping: ROLLING }],
    ['rolling by model', true, { tripping: ROLLING }],
  ])(
    'ignores a failure of a call that another process saw the circuit open after, %s',
    async (_name, isolateByModel, options) => {
      const keyPrefix = ownPrefix();
      const slow = make(redisA, keyPrefix, { ...options, isolateByModel });
      const other = make(redisB, keyPrefix, { ...options, isolateByModel });
      const late = admit(slow);
      await trackedA.replied();

      await openAndRecover(other);
      slow.recordFailure('m', late, 'connection_failed');
      await answered();

      expect(await slow.readState!('m')).toBe('closed');
      expect(slow.getFailureBreakdown!('m')).toEqual({});
      expect(await redisA.hget(isolateByModel ? `${keyPrefix}:m` : keyPrefix, 'failures')).toBe(
        '0',
      );

      // A call admitted since still counts.
      const since = admit(slow);
      await trackedA.replied();
      slow.recordFailure('m', since);
      await waitUntil(async () => (await slow.readState!('m')) !== 'closed');
    },
  );

  it('ignores a failure of a call admitted on stale state while open, once trials close', async () => {
    const keyPrefix = ownPrefix();
    const stale = make(redisA, keyPrefix);
    const other = make(redisB, keyPrefix);
    await answered();
    other.recordFailure('m');
    await other.readState!('m');
    const late = admit(stale);
    await trackedA.replied();

    await waitUntil(async () => (await other.readState!('m')) === 'half-open');
    await other.prepare!('m');
    other.recordSuccess('m', admit(other));
    await waitUntil(async () => (await other.readState!('m')) === 'closed');
    stale.recordFailure('m', late);
    await answered();

    expect(await other.readState!('m')).toBe('closed');
  });

  it('ignores a late failure while the circuit is still open', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix, { cooldownMs: 10_000 });
    const late = admit(breaker);
    const opener = admit(breaker);
    await answered();

    breaker.recordFailure('m', opener, 'connection_failed');
    breaker.recordFailure('m', late, 'connection_failed');
    await answered();
    await breaker.readState!('m');

    expect(await redisA.hget(keyPrefix, 'failures')).toBe('1');
  });

  it('keeps newer failures when a call from before a manual open and close succeeds', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix, { threshold: 3 });
    const late = admit(breaker);

    breaker.open!('m');
    breaker.close!('m');
    const newer = admit(breaker);
    await answered();
    breaker.recordFailure('m', newer);
    breaker.recordSuccess('m', late);
    await answered();

    expect(await redisA.hget(keyPrefix, 'failures')).toBe('1');
  });

  it.each([
    ['a close()', (breaker: Breaker) => breaker.close!('m'), 'closed'],
    ['a readState()', () => {}, 'open'],
  ])('sends an outcome ahead of %s issued after it', async (_name, next, state) => {
    const breaker = make(redisA, ownPrefix(), { cooldownMs: 10_000 });
    // Loads the read script, so it is sent as directly as the outcome.
    await breaker.readState!('m');
    const context = admit(breaker);
    await answered();

    breaker.recordFailure('m', context);
    next(breaker);

    expect(await breaker.readState!('m')).toBe(state);
  });

  it('dates an admission even when its check reports a change to a throwing onStateChange', async () => {
    const keyPrefix = ownPrefix();
    const onStateChange = () => {
      throw new Error('boom');
    };
    const slow = make(redisA, keyPrefix, { onStateChange });
    const other = make(redisB, keyPrefix);
    await answered();
    other.recordFailure('m');
    await other.readState!('m');
    // Admitted on stale state, so its own check is what reports the open.
    const late = admit(slow);
    await answered();

    await waitUntil(async () => (await other.readState!('m')) === 'half-open');
    await other.prepare!('m');
    other.recordSuccess('m', admit(other));
    await waitUntil(async () => (await other.readState!('m')) === 'closed');
    slow.recordFailure('m', late);
    await answered();
    expect(await other.readState!('m')).toBe('closed');
  });

  it('counts a trial that fails after a manual close(), as core does', async () => {
    const breaker = make(redisA, ownPrefix());
    breaker.recordFailure('m');
    await waitUntil(async () => (await breaker.readState!('m')) === 'half-open');
    await breaker.prepare!('m');
    const trial = admit(breaker);
    await answered();

    breaker.close!('m');
    breaker.recordFailure('m', trial);

    expect(await breaker.readState!('m')).not.toBe('closed');
  });

  it('counts an outcome for a model its context was not admitted to', async () => {
    const breaker = make(redisA, ownPrefix(), { isolateByModel: true });
    const context = admit(breaker, 'a');
    await answered();
    await openAndRecover(breaker, 'b');

    breaker.recordFailure('b', context);

    expect(await breaker.readState!('b')).not.toBe('closed');
  });

  it('counts a failure once when the transition that opened the circuit is sent again', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix, { cooldownMs: 10_000 });
    const scripts = spyOnScripts(redisA);
    // As ioredis does after a reconnect that lost the reply.
    scripts.mockImplementation(async (command, ...args) => {
      if (args[3] === 'failure') await scripts.real(command, ...args);
      return scripts.real(command, ...args);
    });

    const context = admit(breaker);
    await answered();
    breaker.recordFailure('m', context);
    await waitUntil(() => breaker.getState!('m') === 'open');

    expect(await redisA.hget(keyPrefix, 'failures')).toBe('1');
    scripts.restore();
  });

  it('counts a late outcome when Redis lost the key, and for a key from an older version', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix, { threshold: 5 });

    const lost = admit(breaker);
    await answered();
    await redisA.del(keyPrefix);
    breaker.recordFailure('m', lost);
    await waitUntil(async () => (await redisA.hget(keyPrefix, 'failures')) === '1');

    // What an older version leaves: no record of when the circuit last changed.
    await redisA.hset(keyPrefix, 'state', 'closed', 'failures', '1', 'ver', '1');
    const old = admit(breaker);
    await answered();
    breaker.recordFailure('m', old);
    await waitUntil(async () => (await redisA.hget(keyPrefix, 'failures')) === '2');
  });

  it('counts an outcome whose admission check failed', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix, { threshold: 5 });
    const scripts = spyOnScripts(redisA);
    scripts.mockRejectedValueOnce(new Error('lost'));

    const context = admit(breaker);
    // The check has failed, not merely still pending, when the outcome is reported.
    await answered();
    breaker.recordFailure('m', context);
    await waitUntil(async () => (await redisB.hget(keyPrefix, 'failures')) === '1');
    scripts.restore();
  });

  it('keeps failures and backoff history long enough, and still expires every key', async () => {
    const failing = async (options: object) => {
      const keyPrefix = ownPrefix();
      const breaker = make(redisA, keyPrefix, options);
      breaker.recordFailure('m');
      await breaker.readState!('m');
      return redisA.pttl(keyPrefix);
    };

    // A count below the threshold has no window to outlive.
    expect(await failing({ threshold: 3 })).toBeGreaterThan(DAY_MS - 10_000);
    // An open circuit outlives its cooldown by a day, however long that is.
    expect(await failing({ cooldownMs: 2 * DAY_MS })).toBeGreaterThan(3 * DAY_MS - 10_000);
    expect(await failing({ cooldownMs: 1e300 })).toBeGreaterThan(DAY_MS);
    expect(await failing({ cooldownMs: 100.5 })).toBeGreaterThan(DAY_MS - 10_000);

    // A window longer than that lasts as long as the window.
    const window = { ...ROLLING, windowMs: 3 * DAY_MS, minCalls: 10 };
    expect(await failing({ tripping: window })).toBeGreaterThan(3 * DAY_MS - 10_000);

    // So does a circuit that opened once, though it holds no failures now.
    const recovered = ownPrefix();
    await openAndRecover(make(redisA, recovered));
    expect(await redisA.pttl(recovered)).toBeGreaterThan(DAY_MS - 10_000);

    // A trial lease longer than that is covered twice over.
    const leased = ownPrefix();
    await make(redisA, leased, { probeLeaseMs: 2 * DAY_MS }).prepare!('m');
    expect(await redisA.pttl(leased)).toBeGreaterThan(4 * DAY_MS - 10_000);

    // A circuit that has never failed expires soon.
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix);
    await breaker.prepare!('m');
    const ttl = await redisA.pttl(keyPrefix);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120_000);
  });

  it.each([
    ['closed again', 'closed', 0],
    ['still open', 'open', 60_000],
  ])(
    'keeps a key an older version opened, %s with no failures, for a day',
    async (_name, state, openFor) => {
      const keyPrefix = ownPrefix();
      // As an older version wrote it: `openedAt` but no `since`, and a short expiry.
      const openedAt = Date.now();
      await redisA.hset(keyPrefix, { state, failures: 0, openedAt, cooldown: openFor, ver: 1 });
      await redisA.pexpire(keyPrefix, 60_000);

      const breaker = make(redisA, keyPrefix);
      // The startup scan may already know the circuit is open, which rejects the call.
      await answered();
      try {
        breaker.assertClosed('m');
      } catch {
        // Rejected, and its check still writes the key.
      }
      await answered();

      expect(await redisA.pttl(keyPrefix)).toBeGreaterThan(DAY_MS - 10_000);
    },
  );

  /** Holds back the next check on `redis` until `send` is called, as a lost connection does. */
  function holdNextCheck(redis: Redis) {
    const scripts = spyOnScripts(redis);
    let send = () => {};
    let held = false;
    scripts.mockImplementation((command, ...args) => {
      if (held || args[3] !== 'check') return scripts.real(command, ...args);
      held = true;
      return new Promise((resolve) => {
        send = () => resolve(scripts.real(command, ...args));
      });
    });
    return { send: () => send(), restore: scripts.restore };
  }

  /** Opens the circuit by hand and closes it through a successful trial. */
  async function forceOpenAndRecover(breaker: Breaker) {
    breaker.open!('m');
    await waitUntil(async () => (await breaker.readState!('m')) === 'half-open');
    await breaker.prepare!('m');
    breaker.recordSuccess('m', admit(breaker));
    await waitUntil(async () => (await breaker.readState!('m')) === 'closed');
  }

  it.each([
    [
      'a failure',
      (breaker: Breaker, context: object) => breaker.recordFailure('m', context as never),
    ],
    [
      'a success',
      (breaker: Breaker, context: object) => breaker.recordSuccess('m', context as never),
    ],
  ])(
    'ignores %s of a call whose check Redis ran after the circuit had opened and recovered',
    async (_name, report) => {
      const keyPrefix = ownPrefix();
      const slow = make(redisA, keyPrefix, { threshold: 5 });
      const other = make(redisB, keyPrefix, { threshold: 5 });
      await answered();
      const check = holdNextCheck(redisA);
      const late = admit(slow);

      await forceOpenAndRecover(other);
      check.send();
      await answered();
      // A newer failure, which a late success must not clear.
      other.recordFailure('m');
      await answered();
      report(slow, late);
      await answered();

      expect(await redisA.hget(keyPrefix, 'failures')).toBe('1');
      check.restore();
    },
  );

  it('counts a failure of a call whose delayed check found the circuit unchanged', async () => {
    const keyPrefix = ownPrefix();
    const other = make(redisB, keyPrefix, { threshold: 5 });
    await forceOpenAndRecover(other);
    const slow = make(redisA, keyPrefix, { threshold: 5 });
    await answered();
    const check = holdNextCheck(redisA);
    const context = admit(slow);

    // The delay under test, not a wait for Redis.
    await new Promise((resolve) => setTimeout(resolve, 100));
    check.send();
    await answered();
    slow.recordFailure('m', context);
    await answered();

    expect(await redisA.hget(keyPrefix, 'failures')).toBe('1');
    check.restore();
  });

  it('counts a call made after its own open() and close(), however late the replies are', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(redisA, keyPrefix, { threshold: 5 });
    await answered();
    const scripts = spyOnScripts(redisA);
    // Redis runs each script at once, and its reply arrives late.
    scripts.mockImplementation((command, ...args) => {
      const reply = scripts.real(command, ...args);
      return new Promise((resolve) => setTimeout(resolve, 50)).then(() => reply);
    });

    breaker.open!('m');
    breaker.close!('m');
    const context = admit(breaker);
    await answered();
    breaker.recordFailure('m', context);
    await answered();

    expect(await redisB.hget(keyPrefix, 'failures')).toBe('1');
    scripts.restore();
  });

  it('ignores a call admitted while open once a second open() and a close() follow', async () => {
    const keyPrefix = ownPrefix();
    const stale = make(redisA, keyPrefix, { threshold: 5, cooldownMs: 10_000 });
    const other = make(redisB, keyPrefix, { threshold: 5, cooldownMs: 10_000 });
    await answered();
    other.open!('m');
    await answered();
    // Still sees the circuit as closed, though Redis has it open.
    const late = admit(stale);
    await answered();

    other.open!('m');
    other.close!('m');
    await answered();
    stale.recordFailure('m', late);
    await answered();

    expect(await redisA.hget(keyPrefix, 'failures')).toBe('0');
  });
});

describe('redisCircuitBreaker, an admission check without a timely answer', () => {
  let redis: Redis;
  let other: Redis;

  beforeEach(() => {
    redis = connect();
    other = connect();
  });

  afterEach(async () => {
    await dropKeys(redis);
    await redis.quit();
    await other.quit();
  });

  const make = (
    client: Redis,
    keyPrefix: string,
    options: object = {},
    wrapped = fromIoredis(client),
  ) =>
    redisCircuitBreaker(wrapped, {
      threshold: 5,
      cooldownMs: 50,
      pollIntervalMs: 0,
      prepareTimeoutMs: 50,
      keyPrefix,
      logger: 'silent',
      ...options,
    });

  /** Holds back every script `held` picks, until the test settles it. */
  function holdScripts(held: (outcome: unknown) => boolean) {
    const scripts = spyOnScripts(redis);
    const waiting: Array<{ send: () => void; fail: (error: Error) => void }> = [];
    scripts.mockImplementation((command, ...args) =>
      held(args[3])
        ? new Promise((resolve, reject) => {
            waiting.push({ send: () => resolve(scripts.real(command, ...args)), fail: reject });
          })
        : scripts.real(command, ...args),
    );
    return { scripts, waiting };
  }

  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it.each([
    ['never', false],
    ['late', true],
  ])('sends the outcome once, at once, when the check answers %s', async (_name, answers) => {
    const keyPrefix = ownPrefix();
    const tracked = trackReplies(fromIoredis(redis));
    const breaker = make(redis, keyPrefix, {}, tracked.client);
    const { scripts, waiting } = holdScripts((outcome) => outcome === 'check');
    const context = callContext();
    breaker.assertClosed('m', context);

    breaker.recordFailure('m', context);
    await waitUntil(async () => (await other.hget(keyPrefix, 'failures')) === '1');

    if (answers) {
      waiting[0]!.send();
      await tracked.replied();
    }
    expect(await other.hget(keyPrefix, 'failures')).toBe('1');
    expect(scripts.mock.calls.filter((call) => call[4] === 'failure')).toHaveLength(1);
    scripts.restore();
  });

  it('dates a call the local breaker admitted while Redis stalled', async () => {
    const keyPrefix = ownPrefix();
    const options = { threshold: 1, prepareTimeoutMs: 100 };
    const tracked = trackReplies(fromIoredis(redis));
    const breaker = make(redis, keyPrefix, options, tracked.client);
    await tracked.replied();
    let held = true;
    const { scripts, waiting } = holdScripts(() => held && !(held = false));

    /** Every reply but the first, which is held. */
    const rest = () => repliesApplied(() => scripts.mock.results.slice(1).map((r) => r.value));

    // Unanswered for long enough that the next call is decided locally. The stall is the point.
    breaker.assertClosed('m', callContext());
    await settle(200);
    const late = callContext();
    breaker.assertClosed('m', late);
    await rest();

    const trackedOther = trackReplies(fromIoredis(other));
    const next = make(other, keyPrefix, options, trackedOther.client);
    next.open!('m');
    await waitUntil(async () => (await next.readState!('m')) === 'half-open');
    await next.prepare!('m');
    const trial = callContext();
    next.assertClosed('m', trial);
    next.recordSuccess('m', trial);
    await trackedOther.replied();
    breaker.recordFailure('m', late);
    await rest();

    expect(await next.readState!('m')).toBe('closed');
    waiting[0]!.send();
    scripts.restore();
  });

  it('logs an outcome that a hung connection ends up rejecting', async () => {
    const error = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error };
    const breaker = make(redis, ownPrefix(), { logger });
    const { scripts, waiting } = holdScripts(() => true);
    const context = callContext();
    breaker.assertClosed('m', context);

    breaker.recordFailure('m', context);
    // The check and the outcome.
    await waitUntil(() => waiting.length === 2);
    for (const command of waiting) command.fail(new Error('connection lost'));

    await waitUntil(() => error.mock.calls.length === 2);
    expect(error.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining('recordFailure transition failed'),
    );
    scripts.restore();
  });

  it('lets a trial lease end when neither the check nor the outcome arrives', async () => {
    const keyPrefix = ownPrefix();
    const options = { threshold: 1, probeLeaseMs: 150 };
    const breaker = make(redis, keyPrefix, options);
    breaker.recordFailure('m');
    await waitUntil(async () => (await breaker.readState!('m')) === 'half-open');
    await breaker.prepare!('m');

    const { scripts, waiting } = holdScripts(() => true);
    const trial = callContext();
    breaker.assertClosed('m', trial);
    breaker.recordSuccess('m', trial);
    await waitUntil(() => waiting.length === 2);
    await settle(300);

    // No renewal was sent either, so another process wins the reclaimed trial.
    expect(waiting).toHaveLength(2);
    const next = make(other, keyPrefix, options);
    await next.readState!('m');
    const [claimed] = await claimTrials(next, 1, { model: 'm' });
    next.recordSuccess('m', claimed!);
    await waitUntil(async () => (await next.readState!('m')) === 'closed');
    scripts.restore();
  });
});

describe('redisCircuitBreaker, outcomes reported before their check answers', () => {
  let redis: Redis;
  let other: Redis;
  let tracked: ReturnType<typeof trackReplies>;

  beforeEach(() => {
    redis = connect();
    other = connect();
    tracked = trackReplies(fromIoredis(redis));
  });

  afterEach(async () => {
    await dropKeys(other);
    await redis.quit().catch(() => {});
    await other.quit();
  });

  const make = (keyPrefix: string) =>
    redisCircuitBreaker(tracked.client, {
      threshold: 5,
      pollIntervalMs: 0,
      keyPrefix,
      logger: 'silent',
    });

  /** From here on Redis runs each script at once, and its reply arrives late. */
  function delayReplies() {
    const scripts = spyOnScripts(redis);
    scripts.mockImplementation((command, ...args) => {
      const reply = scripts.real(command, ...args);
      return new Promise((resolve) => setTimeout(resolve, 50)).then(() => reply);
    });
    return scripts;
  }

  it.each([
    ['one check has answered', true],
    ['neither has', false],
  ])('applies outcomes in the order they were reported when %s', async (_name, answered) => {
    const keyPrefix = ownPrefix();
    const breaker = make(keyPrefix);
    await breaker.prepare!('m');
    const scripts = delayReplies();
    const first = callContext();
    const second = callContext();
    breaker.assertClosed('m', first);
    if (answered) await tracked.replied();
    breaker.assertClosed('m', second);

    breaker.recordSuccess('m', second);
    breaker.recordFailure('m', first);
    await tracked.replied();

    expect(await other.hget(keyPrefix, 'failures')).toBe('1');
    scripts.restore();
  });

  it('keeps an outcome reported just before dispose() and quit()', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(keyPrefix);
    const context = callContext();

    breaker.assertClosed('m', context);
    breaker.recordFailure('m', context);
    breaker.dispose();
    await redis.quit();

    expect(await other.hget(keyPrefix, 'failures')).toBe('1');
  });

  it('keeps an admission when the same context is rejected afterwards', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(keyPrefix);
    const context = callContext();
    breaker.assertClosed('m', context);
    await tracked.replied();
    breaker.open!('m');
    await tracked.replied();

    expect(() => breaker.assertClosed('m', context)).toThrow();
    await tracked.replied();
    breaker.close!('m');
    breaker.recordFailure('m', context);
    await tracked.replied();

    expect(await other.hget(keyPrefix, 'failures')).toBe('0');
  });
});

describe('redisCircuitBreaker, an open circuit or a success and the failure history', () => {
  let redis: Redis;
  let tracked: ReturnType<typeof trackReplies>;

  beforeEach(() => {
    redis = connect();
    tracked = trackReplies(fromIoredis(redis));
  });

  afterEach(async () => {
    await dropKeys(redis);
    await redis.quit();
  });

  const make = (keyPrefix: string, options: object = {}, client = tracked.client) =>
    redisCircuitBreaker(client, {
      threshold: 5,
      pollIntervalMs: 0,
      keyPrefix,
      logger: 'silent',
      ...options,
    });

  it.each([
    ['consecutive', {}],
    ['rolling', { tripping: { ...ROLLING, minCalls: 10 } }],
  ])('starts the failure breakdown again after a success, %s', async (_name, options) => {
    const keyPrefix = ownPrefix();
    const breaker = make(keyPrefix, options);
    breaker.recordFailure('m', undefined, 'server_error');
    breaker.recordSuccess('m');
    await tracked.replied();
    expect(breaker.getFailureBreakdown!('m')).toEqual({});

    breaker.recordFailure('m', undefined, 'request_timeout');
    await tracked.replied();
    expect(breaker.getFailureBreakdown!('m')).toEqual({ request_timeout: 1 });
    // Only the breakdown goes: a rolling window still counts the first failure.
    const windowed = (await redis.hkeys(keyPrefix)).filter((field) => field.startsWith('wf:'));
    const counts = await Promise.all(windowed.map((field) => redis.hget(keyPrefix, field)));
    expect(counts.reduce((sum, count) => sum + Number(count), 0)).toBe(
      'tripping' in options ? 2 : 0,
    );
  });

  it('drops breakdown counts an earlier version left behind a success', async () => {
    const keyPrefix = ownPrefix();
    await redis.hset(keyPrefix, 'state', 'closed', 'failures', 0, 'fr:server_error', 3);
    const breaker = make(keyPrefix);
    breaker.recordSuccess('m');
    breaker.recordFailure('m', undefined, 'request_timeout');
    await tracked.replied();

    expect(breaker.getFailureBreakdown!('m')).toEqual({ request_timeout: 1 });
  });

  it('shows no breakdown for a circuit opened by hand after a success', async () => {
    const breaker = make(ownPrefix());
    breaker.recordFailure('m', undefined, 'server_error');
    breaker.recordSuccess('m');
    breaker.open!('m');
    await tracked.replied();

    expect(breaker.getFailureBreakdown!('m')).toEqual({});
  });

  it('drops old counts in a process that only hears of the open that followed a success', async () => {
    const keyPrefix = ownPrefix();
    const subscriber = redis.duplicate();
    const listening = make(keyPrefix, { subscriber: fromIoredisSubscriber(subscriber) });
    await waitForSubscribers(redis, `${keyPrefix}:events`);
    listening.recordFailure('m', undefined, 'server_error');
    await tracked.replied();
    expect(listening.getFailureBreakdown!('m')).toEqual({ server_error: 1 });

    // Closed stays closed, so the success publishes nothing.
    const other = make(keyPrefix);
    other.recordSuccess('m');
    other.open!('m');
    await tracked.replied();
    await waitUntil(() => listening.getState!('m') === 'open');

    expect(listening.getFailureBreakdown!('m')).toEqual({});
    await subscriber.quit();
  });

  it('counts nothing for a call without context that fails while open', async () => {
    const breaker = make(ownPrefix(), { threshold: 1 });
    breaker.recordFailure('m', undefined, 'server_error');
    breaker.recordFailure('m', undefined, 'request_timeout');
    await tracked.replied();

    expect(breaker.getFailureBreakdown!('m')).toEqual({ server_error: 1 });

    // A manual open and close still act on the circuit, and close forgets the history.
    breaker.open!('m');
    breaker.close!('m');
    await tracked.replied();
    expect(breaker.getState!('m')).toBe('closed');
    expect(breaker.getFailureBreakdown!('m')).toEqual({});
  });

  it('counts nothing for a call that fails while open before its check answers', async () => {
    const keyPrefix = ownPrefix();
    const breaker = make(keyPrefix);
    const held = spyOnScripts(redis);
    let answer = () => {};
    held.mockImplementation((command, ...args) => {
      const reply = held.real(command, ...args);
      return args[3] === 'check'
        ? new Promise<void>((resolve) => (answer = resolve)).then(() => reply)
        : reply;
    });
    const context = callContext();
    breaker.assertClosed('m', context);
    breaker.open!('m');
    breaker.recordFailure('m', context, 'request_timeout');
    await waitUntil(() => breaker.getState!('m') === 'open');
    answer();
    await tracked.replied();

    expect(await redis.hget(keyPrefix, 'failures')).toBe('0');
    expect(breaker.getFailureBreakdown!('m')).toEqual({});
    held.restore();
  });
});

describe('redisCircuitBreaker, a clock that moved backwards', () => {
  const HOUR = 3_600_000;
  let redis: Redis;
  let tracked: ReturnType<typeof trackReplies>;

  beforeEach(() => {
    redis = connect();
    tracked = trackReplies(fromIoredis(redis));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await dropKeys(redis);
    await redis.quit();
  });

  const make = (keyPrefix: string, options: object = {}) =>
    redisCircuitBreaker(tracked.client, {
      threshold: 1,
      cooldownMs: 5_000,
      pollIntervalMs: 0,
      keyPrefix,
      logger: 'silent',
      ...options,
    });

  const read = async (key: string, field: string) => Number(await redis.hget(key, field));

  /** Redis's clock stepping back looks, to the script, like a stamp in its future. */
  const stampAhead = async (key: string, field: string, ms = HOUR) => {
    const stamp = Date.now() + ms;
    await redis.hset(key, field, stamp);
    return stamp;
  };

  /** Lets `ms` of the wait pass, without sleeping through it. */
  const age = async (key: string, field: string, ms: number) =>
    redis.hset(key, field, (await read(key, field)) - ms);

  it('waits out a step smaller than the cooldown, without rewriting the stamp', async () => {
    const key = ownPrefix();
    const opener = make(key);
    opener.open!('m');
    await tracked.replied();
    const stamp = await stampAhead(key, 'openedAt', 3_000);

    const other = make(key);
    await other.prepare!('m');
    expect(() => other.assertClosed('m')).toThrow();
    await tracked.replied();

    expect(await redis.hget(key, 'state')).toBe('open');
    expect(await read(key, 'openedAt')).toBe(stamp);
  });

  it.each([
    ['just over the cooldown', 6_000],
    ['an hour', HOUR],
  ])('allows one trial after a step of %s, without rewriting the stamp', async (_name, step) => {
    const key = ownPrefix();
    const opener = make(key);
    opener.open!('m');
    await tracked.replied();
    const stamp = await stampAhead(key, 'openedAt', step);

    const first = make(key);
    const second = make(key);
    await Promise.all([first.prepare!('m'), second.prepare!('m')]);
    await tracked.replied();

    let admitted = 0;
    for (const breaker of [first, second]) {
      try {
        breaker.assertClosed('m', callContext());
        admitted += 1;
      } catch {
        // The other process holds the trial.
      }
    }
    await tracked.replied();
    expect(admitted).toBe(1);
    expect(await read(key, 'openedAt')).toBe(stamp);
  });

  it.each([
    ['less than the lease keeps it with its holder', 30_000, false],
    ['more than the lease passes it on', HOUR, true],
  ])('a step of %s', async (_name, step, reclaimed) => {
    const key = ownPrefix();
    const options = { cooldownMs: 0, probeLeaseMs: 60_000 };
    const holder = make(key, options);
    holder.open!('m');
    await tracked.replied();
    const held = await claimTrial(holder);
    await tracked.replied();
    const stamp = await stampAhead(key, 'grantAt', step);

    const other = make(key, options);
    await other.prepare!('m');

    if (!reclaimed) {
      expect(() => other.assertClosed('m')).toThrow();
      await tracked.replied();
      expect(await read(key, 'grantAt')).toBe(stamp);
      holder.recordSuccess('m', held);
      await tracked.replied();
      expect(await redis.hget(key, 'state')).toBe('closed');
      return;
    }

    const next = await claimTrial(other);
    holder.recordSuccess('m', held);
    await tracked.replied();
    expect(await redis.hget(key, 'state')).toBe('half-open');
    other.recordSuccess('m', next);
    await tracked.replied();
    expect(await redis.hget(key, 'state')).toBe('closed');
  });

  it('still ignores the outcome of a call admitted before the circuit opened', async () => {
    const key = ownPrefix();
    const slow = make(key, { cooldownMs: 0 });
    const other = make(key, { cooldownMs: 0 });
    const [failing, succeeding] = [callContext(), callContext()];
    slow.assertClosed('m', failing);
    slow.assertClosed('m', succeeding);
    await tracked.replied();
    other.open!('m');
    await tracked.replied();
    await stampAhead(key, 'openedAt');

    const trial = await claimTrial(other);
    other.recordSuccess('m', trial);
    await tracked.replied();
    expect(await redis.hget(key, 'state')).toBe('closed');

    slow.recordFailure('m', failing);
    await tracked.replied();
    expect(await redis.hget(key, 'state')).toBe('closed');
    expect(await redis.hget(key, 'failures')).toBe('0');
  });

  it('asks Redis again when this process clock steps back, after an open', async () => {
    const key = ownPrefix();
    const breaker = make(key, { cooldownMs: 60_000 });
    breaker.open!('m');
    await tracked.replied();
    expect(breaker.getState!('m')).toBe('open');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - HOUR);

    // Due, so a router still sends the call that brings the clock offset up to date.
    expect(breaker.getState!('m')).toBe('half-open');
    await breaker.prepare!('m');
    expect(breaker.getState!('m')).toBe('open');
  });

  it('stays open, without asking Redis, when this process clock steps back a little', async () => {
    const breaker = make(ownPrefix(), { cooldownMs: 60_000 });
    breaker.open!('m');
    await tracked.replied();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - 50);
    const sent = vi.spyOn(redis, 'eval');

    expect(breaker.getState!('m')).toBe('open');
    await breaker.prepare!('m');
    expect(sent).not.toHaveBeenCalled();
  });

  it('asks Redis again when this process clock steps back, during a trial', async () => {
    const key = ownPrefix();
    const options = { cooldownMs: 0 };
    const holder = make(key, options);
    holder.open!('m');
    await tracked.replied();
    await claimTrial(holder);
    const other = make(key, options);
    await other.prepare!('m');
    await tracked.replied();
    const sent = vi.spyOn(redis, 'eval');

    await other.prepare!('m');
    expect(sent).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - HOUR);
    await other.prepare!('m');
    expect(sent).toHaveBeenCalledOnce();
  });
});
