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

  it('fails with a queue timeout once maxQueueMs passes, and gives back a later grant', async ({
    redis,
    newConnection,
    makeLimiter,
  }) => {
    const keyPrefix = uniquePrefix('rl');
    const limiter = makeLimiter({ ...limits, keyPrefix, maxQueueMs: 100 });
    const other = makeLimiter({ ...limits, keyPrefix }, newConnection());
    const stalled = stall(redis, ':tpm');

    await expect(limiter.acquire(100)).rejects.toMatchObject(timedOut);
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

    await expect(limiter.acquire(100)).rejects.toMatchObject(timedOut);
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

    await expect(limiter.acquire(1)).rejects.toMatchObject(timedOut);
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
