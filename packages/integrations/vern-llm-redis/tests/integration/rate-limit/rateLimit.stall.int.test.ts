import { VernLLM } from 'vern-llm';
import { describe, expect } from 'vitest';

import { it } from '../../fixtures.js';
import { createMockClient, spyOnScripts, uniquePrefix, waitUntil } from '../../helpers.js';

import type { RedisRateLimiterAdapter } from '../../../src/rateLimit.js';
import type { Redis } from 'ioredis';

/**
 * Runs every script, but holds back the replies for keys containing `part`,
 * as a stalled Redis would. `answer` lets them land, or fails them.
 */
function stall(redis: Redis, part: string) {
  const scripts = spyOnScripts(redis);
  let answer!: (error?: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    answer = (error) => (error ? reject(error) : resolve());
  });
  gate.catch(() => {});
  let held = 0;

  scripts.mockImplementation(async (command, ...args) => {
    const reply = scripts.real(command, ...args);
    if (!String(args[2]).includes(part)) return reply;

    held += 1;
    await gate;
    return reply;
  });

  return { answer, held: () => held };
}

const limits = { requestsPerMinute: 5, tokensPerMinute: 1000, maxConcurrent: 2 };

async function expectUntouched(limiter: RedisRateLimiterAdapter) {
  await waitUntil(async () => {
    const state = await limiter.readState();
    return (
      state.concurrentInFlight === 0 &&
      state.requestsRemaining! >= 4.99 &&
      state.tokensRemaining! >= 999
    );
  });
}

const aborted = { type: 'aborted' };
const unanswered = { type: 'network', code: 'connection_failed' };
const timedOut = { type: 'rate_limited', code: 'rate_limit_queue_timeout' };

describe.concurrent('redisRateLimit, a Redis that stops answering', () => {
  it.for(['concurrency', ':rpm', ':tpm'])(
    'an abort ends the wait on the %s take, and its late grant is given back',
    async (part, { redis, newConnection, makeLimiter }) => {
      const keyPrefix = uniquePrefix('rl');
      const limiter = makeLimiter({ ...limits, keyPrefix });
      const other = makeLimiter({ ...limits, keyPrefix }, newConnection());
      const stalled = stall(redis, part);
      const controller = new AbortController();

      const pending = limiter.acquire(100, controller.signal);
      await waitUntil(() => stalled.held() === 1);
      controller.abort();

      await expect(pending).rejects.toMatchObject(aborted);
      stalled.answer();
      await expectUntouched(other);
    },
  );

  it('fails as a Redis failure once maxQueueMs passes, and gives back a later grant', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ ...limits, keyPrefix, maxQueueMs: 100 });
    const other = makeLimiter({ ...limits, keyPrefix }, newConnection());
    const stalled = stall(redis, ':tpm');

    await expect(limiter.acquire(100)).rejects.toMatchObject(unanswered);
    stalled.answer();
    await expectUntouched(other);
  });

  it('a rejection that lands after the caller gave up is handled, and earlier takes are undone', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ ...limits, keyPrefix, maxQueueMs: 100 });
    const other = makeLimiter({ ...limits, keyPrefix }, newConnection());
    const stalled = stall(redis, ':tpm');

    await expect(limiter.acquire(100)).rejects.toMatchObject(unanswered);
    stalled.answer(new Error('connection closed'));
    await waitUntil(async () => (await other.readState()).concurrentInFlight === 0);
  });

  it.for([
    ['enter', 'answers late', 2, undefined],
    ['enter', 'fails late', 2, new Error('connection closed')],
    ['check', 'answers late', 3, undefined],
  ] as const)(
    'a stalled queue %s that %s never holds the call past its signal, and leaves no place behind',
    async ([, , nth, failure], { redis, newConnection, makeLimiter }) => {
      const keyPrefix = uniquePrefix('rl');
      const holder = makeLimiter({ maxConcurrent: 1, keyPrefix }, newConnection());
      await holder.acquire(1);

      const limiter = makeLimiter({ maxConcurrent: 1, keyPrefix });
      const scripts = spyOnScripts(redis);
      let queueCalls = 0;
      let answer!: () => void;
      const gate = new Promise<void>((resolve, reject) => {
        answer = () => (failure ? reject(failure) : resolve());
      });
      gate.catch(() => {});
      scripts.mockImplementation(async (command, ...args) => {
        const reply = scripts.real(command, ...args);
        if (String(args[2]).endsWith(':queue') && ++queueCalls === nth) await gate;
        return reply;
      });
      const controller = new AbortController();

      const pending = limiter.acquire(1, controller.signal);
      await waitUntil(() => queueCalls === nth);
      controller.abort();

      await expect(pending).rejects.toMatchObject(aborted);
      answer();
      const observer = newConnection();
      await waitUntil(async () => (await observer.hlen(`${keyPrefix}:queue`)) === 0);
    },
  );

  it('a stalled queue leave does not hold a granted call past maxQueueMs', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const holder = makeLimiter({ maxConcurrent: 1, keyPrefix }, newConnection());
    const held = await holder.acquire(1);

    const limiter = makeLimiter({
      maxConcurrent: 1,
      keyPrefix,
      pollIntervalMs: 20,
      maxQueueMs: 400,
    });
    const scripts = spyOnScripts(redis);
    scripts.mockImplementation(async (command, ...args) => {
      const reply = scripts.real(command, ...args);
      if (args[3] === 'leave') await new Promise(() => {});
      return reply;
    });

    const pending = limiter.acquire(1);
    await waitUntil(() => scripts.mock.calls.some((call) => call[4] === 'enter'));
    held.release();

    await expect(pending).resolves.toMatchObject({ reason: 'concurrency' });
  });

  it('stalled lease renewals hold nothing up, and a late failure is only logged', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ maxConcurrent: 1, keyPrefix, concurrencyLeaseMs: 90 });
    const { release } = await limiter.acquire(1);
    const stalled = stall(redis, 'concurrency');
    await waitUntil(() => stalled.held() >= 1);

    release();
    stalled.answer(new Error('connection closed'));
    const other = makeLimiter({ maxConcurrent: 1, keyPrefix }, newConnection());
    await waitUntil(async () => (await other.readState()).concurrentInFlight === 0);
  });

  it('a subscription that never confirms does not hold the call past maxQueueMs', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      maxConcurrent: 1,
      keyPrefix: uniquePrefix('rl'),
      maxQueueMs: 100,
      pollIntervalMs: 60_000,
      subscriber: { subscribe: () => new Promise(() => {}), on: () => {} },
    });
    stall(redis, 'concurrency');

    await expect(limiter.acquire(1)).rejects.toMatchObject(unanswered);
  });

  it('a VernLLM deadlineMs ends a stalled acquire as deadline_exceeded', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({ requestsPerMinute: 5, keyPrefix: uniquePrefix('rl') });
    const { client } = createMockClient([{ content: 'hi' }]);
    const llm = new VernLLM({ client, model: 'm', logger: 'silent', rateLimit: limiter });
    stall(redis, ':rpm');

    await expect(
      llm.call({ userContent: 'x', jsonMode: false, deadlineMs: 100 }),
    ).rejects.toMatchObject({ type: 'aborted', code: 'deadline_exceeded' });
  });

  it.for(['concurrency', ':rpm', ':tpm'])(
    'a %s take whose reply never comes is still given back',
    async (part, { redis, newConnection, makeLimiter }) => {
      const keyPrefix = uniquePrefix('rl');
      const limiter = makeLimiter({ ...limits, keyPrefix });
      const other = makeLimiter({ ...limits, keyPrefix }, newConnection());
      const stalled = stall(redis, part);
      const controller = new AbortController();

      const pending = limiter.acquire(100, controller.signal);
      await waitUntil(() => stalled.held() === 1);
      controller.abort();

      await expect(pending).rejects.toMatchObject(aborted);
      await expectUntouched(other);
    },
  );

  it('a take whose reply is lost with the connection is given back, once Redis can be reached again', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ ...limits, keyPrefix });
    const other = makeLimiter({ ...limits, keyPrefix }, newConnection());
    const scripts = spyOnScripts(redis);
    let down = false;
    scripts.mockImplementation(async (command, ...args) => {
      if (down) throw new Error('connection closed');
      await scripts.real(command, ...args).finally(() => {
        down = String(args[2]).endsWith(':tpm');
      });
      if (down) throw new Error('connection closed');
      return [1, '1', '1', '-1'];
    });

    await expect(limiter.acquire(100)).rejects.toMatchObject(unanswered);
    expect((await other.readState()).concurrentInFlight).toBe(1);

    scripts.mockImplementation(scripts.real);
    await waitUntil(async () => (await other.readState()).concurrentInFlight === 0, {
      timeoutMs: 5000,
    });
    await expectUntouched(other);
  });

  it.for([
    ['a take that was abandoned', 1],
    ['a retry of it too', 2],
  ] as const)(
    'a rollback that hangs before reaching Redis is sent again, %s',
    async ([, hanging], { redis, newConnection, makeLimiter }) => {
      const keyPrefix = uniquePrefix('rl');
      const options = { requestsPerMinute: 5, fairQueue: false, keyPrefix };
      const limiter = makeLimiter(options);
      const other = makeLimiter(options, newConnection());
      const scripts = spyOnScripts(redis);
      const controller = new AbortController();
      // The take is applied, then the caller gives up on its reply.
      scripts.mockImplementationOnce(async (command, ...args) => {
        await scripts.real(command, ...args);
        controller.abort();
        return new Promise(() => {});
      });
      for (let i = 0; i < hanging; i++) {
        scripts.mockImplementationOnce(() => new Promise(() => {}));
      }

      await expect(limiter.acquire(1, controller.signal)).rejects.toMatchObject(aborted);
      expect((await other.readState()).requestsRemaining).toBeLessThan(4.5);

      // Sooner than the bucket could refill by itself, which takes 12 seconds.
      await waitUntil(async () => (await other.readState()).requestsRemaining! >= 4.99, {
        timeoutMs: 6000,
      });
    },
  );

  it('a take the client sends again after losing the reply is charged once', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      requestsPerMinute: 5,
      tokensPerMinute: 1000,
      maxConcurrent: 1,
      keyPrefix: uniquePrefix('rl'),
      fairQueue: false,
      maxQueueMs: 100,
    });
    const scripts = spyOnScripts(redis);
    // As ioredis does on reconnecting: Redis runs the command twice, and only the second reply lands.
    scripts.mockImplementation(async (command, ...args) => {
      await scripts.real(command, ...args);
      return scripts.real(command, ...args);
    });

    const { release } = await limiter.acquire(100);

    const held = await limiter.readState();
    expect(held.concurrentInFlight).toBe(1);
    expect(held.requestsRemaining).toBeGreaterThan(3.9);
    expect(held.tokensRemaining).toBeGreaterThanOrEqual(900);
    release();
  });

  it('VernLLM retries a stalled acquire, and the call succeeds once Redis answers again', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      requestsPerMinute: 5,
      keyPrefix: uniquePrefix('rl'),
      maxQueueMs: 100,
    });
    const { client } = createMockClient([{ content: 'hi' }]);
    const llm = new VernLLM({
      client,
      model: 'm',
      logger: 'silent',
      rateLimit: limiter,
      maxRetries: 1,
    });
    const scripts = spyOnScripts(redis);
    scripts.mockImplementationOnce(() => new Promise(() => {}));

    await expect(llm.call({ userContent: 'x', jsonMode: false })).resolves.toBe('hi');
  });
});

describe.concurrent('redisRateLimit, a rollback that reaches Redis late', () => {
  /** An acquire whose requests take is applied, then rolled back only when `land` is called. */
  async function abandonTake(redis: Redis, limiter: RedisRateLimiterAdapter) {
    const scripts = spyOnScripts(redis);
    const controller = new AbortController();
    let land!: () => void;
    const gate = new Promise<void>((resolve) => (land = resolve));
    const rollbacks: Promise<unknown>[] = [];

    scripts.mockImplementationOnce(async (command, ...args) => {
      await scripts.real(command, ...args);
      controller.abort();
      return new Promise(() => {});
    });
    scripts.mockImplementation((command, ...args) => {
      const rollback = gate.then(() => scripts.real(command, ...args));
      rollbacks.push(rollback);
      return rollback;
    });

    await expect(limiter.acquire(1, controller.signal)).rejects.toMatchObject(aborted);
    return {
      land: async () => {
        expect(rollbacks).not.toHaveLength(0);
        land();
        await Promise.all(rollbacks);
      },
    };
  }

  const options = { requestsPerMinute: 5, fairQueue: false };

  it('never credits a bucket that expired and was made again', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const abandoned = await abandonTake(redis, makeLimiter({ ...options, keyPrefix }));
    const connection = newConnection();
    const other = makeLimiter({ ...options, keyPrefix }, connection);

    await connection.del(`${keyPrefix}:rpm`);
    await other.acquire(1);
    await other.acquire(1);
    await abandoned.land();

    expect((await other.readState()).requestsRemaining).toBeLessThan(3.5);
  });

  it('never credits a bucket that has refilled since', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const abandoned = await abandonTake(redis, makeLimiter({ ...options, keyPrefix }));
    const connection = newConnection();
    const other = makeLimiter({ ...options, keyPrefix }, connection);

    // A minute passes, as the bucket sees it.
    await connection.hincrby(`${keyPrefix}:rpm`, 'last', -60_000);
    await other.acquire(1);
    await other.acquire(1);
    await abandoned.land();

    expect((await other.readState()).requestsRemaining).toBeLessThan(3.5);
  });

  it('a busy bucket forgets takes older than a minute, and keeps the recent ones', async ({
    redis,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ ...options, keyPrefix });
    await limiter.acquire(1);
    const key = `${keyPrefix}:rpm`;
    const takes = async () => (await redis.hkeys(key)).filter((field) => /^[nt]:/.test(field));
    const [old] = (await takes()).filter((field) => field.startsWith('t:'));
    await limiter.acquire(1);
    // As if it was taken long ago.
    await redis.hset(key, old!, '1:1:1');

    await limiter.acquire(1);

    const left = await takes();
    expect(left).toHaveLength(4);
    expect(left).not.toContain(old);
  });
});

/** Sends every script at once, but delivers each reply `ms` late: a slow Redis, not a stalled one. */
function slow(redis: Redis, ms: number) {
  const scripts = spyOnScripts(redis);
  scripts.mockImplementation(async (command, ...args) => {
    const reply = await scripts.real(command, ...args);
    await new Promise((resolve) => setTimeout(resolve, ms));
    return reply;
  });
}

describe.concurrent('redisRateLimit, a Redis that answers slowly', () => {
  it.for([
    [60, 1],
    [200, 100],
    // Three takes add up past maxQueueMs and the allowance of any one command.
    [600, 100],
  ] as const)(
    '%sms replies and free capacity are served with maxQueueMs %s',
    async ([delay, maxQueueMs], { redis, makeLimiter }) => {
      const limiter = makeLimiter({ ...limits, keyPrefix: uniquePrefix('rl'), maxQueueMs });
      slow(redis, delay);

      const { release } = await limiter.acquire(100);
      release(100);
    },
  );

  it('a slow subscription does not use up the time Redis has to answer', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      maxConcurrent: 1,
      keyPrefix: uniquePrefix('rl'),
      maxQueueMs: 50,
      pollIntervalMs: 2000,
      subscriber: {
        subscribe: () => new Promise((resolve) => setTimeout(resolve, 900)),
        on: () => {},
      },
    });
    slow(redis, 400);

    const { release } = await limiter.acquire(1);
    release();
  });

  it('maxQueueMs 0 waits for a slow subscription as long as the poll allows', async ({
    redis,
    makeLimiter,
  }) => {
    const limiter = makeLimiter({
      maxConcurrent: 1,
      keyPrefix: uniquePrefix('rl'),
      maxQueueMs: 0,
      subscriber: {
        subscribe: () => new Promise((resolve) => setTimeout(resolve, 100)),
        on: () => {},
      },
    });
    slow(redis, 1100);

    const { release } = await limiter.acquire(1);
    release();
  });

  it('a stalled rollback of an earlier take does not hold the call', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const options = { maxConcurrent: 1, requestsPerMinute: 1, keyPrefix, maxQueueMs: 100 };
    const first = await makeLimiter(options, newConnection()).acquire(1);
    first.release();

    const limiter = makeLimiter(options);
    const scripts = spyOnScripts(redis);
    // The requests take misses, then giving the concurrency slot back stalls.
    scripts.mockImplementation(async (command, ...args) => {
      const reply = scripts.real(command, ...args);
      if (String(args[4]).endsWith(':wake')) await new Promise(() => {});
      return reply;
    });

    await expect(limiter.acquire(1)).rejects.toMatchObject(timedOut);
  });
});
