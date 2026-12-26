import { Redis } from 'ioredis';
import { createClient, type RedisClientType } from 'redis';
import { vi } from 'vitest';

import type { RedisClient, RedisSubscriber } from '../src/types.js';
import type { LLMClient } from 'vern-llm';

/** Which server the integration tests talk to. Set `REDIS_PORT` to run the same suite against another Redis version. */
const REDIS_PORT = Number(process.env.REDIS_PORT ?? 6379);

/** A RedisClient stand-in whose eval/get/set/del/scan are individually stubbable per test, no real Redis involved. scan defaults to an empty result (no keys, cursor '0'), so redisCircuitBreaker's startup snapshot is a no-op unless a test explicitly configures otherwise, and never touches eval's own mock queue. */
export function fakeRedisClient(): RedisClient & {
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
  scan: ReturnType<typeof vi.fn>;
} {
  return {
    get: vi.fn<RedisClient['get']>(),
    set: vi.fn<RedisClient['set']>(),
    del: vi.fn<RedisClient['del']>(),
    eval: vi.fn<RedisClient['eval']>(),
    scan: vi.fn(async () => ['0', []] as [string, string[]]),
  };
}

/** A RedisSubscriber stand-in that lets a test fire a message directly, without a real pub/sub connection. */
export function fakeSubscriber(): RedisSubscriber & {
  subscribe: ReturnType<typeof vi.fn>;
  emit: (channel: string, message: string) => void;
  /** How many message listeners are attached right now. */
  listenerCount: () => number;
} {
  const listeners: Array<(channel: string, message: string) => void> = [];

  return {
    subscribe: vi.fn(async () => undefined),
    on(event, listener) {
      if (event === 'message') listeners.push(listener);
      return this;
    },
    off(event, listener) {
      const index = event === 'message' ? listeners.indexOf(listener) : -1;
      if (index !== -1) listeners.splice(index, 1);
      return this;
    },
    emit(channel, message) {
      for (const listener of [...listeners]) listener(channel, message);
    },
    listenerCount: () => listeners.length,
  };
}

/** Which command a script call went out as. */
export type ScriptCommand = 'eval' | 'evalsha';

/**
 * Routes both script commands on `redis` through one mock, so a test can
 * count, delay or fail every script call however it is sent: the adapters
 * send a script's source once and its SHA1 after that. Calls pass through
 * to Redis until the mock is given another implementation; `real` sends
 * one on unchanged, for an implementation that only adds to it.
 */
export function spyOnScripts(redis: Redis) {
  const realEval = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
  const realEvalsha = redis.evalsha.bind(redis) as (...args: unknown[]) => Promise<unknown>;
  const real = (command: ScriptCommand, ...args: unknown[]): Promise<unknown> =>
    command === 'eval' ? realEval(...args) : realEvalsha(...args);

  const scripts = vi.fn(real);
  const evalSpy = vi
    .spyOn(redis, 'eval')
    .mockImplementation(((...args: unknown[]) => scripts('eval', ...args)) as never);
  const evalshaSpy = vi
    .spyOn(redis, 'evalsha')
    .mockImplementation(((...args: unknown[]) => scripts('evalsha', ...args)) as never);

  /** Puts both commands back on `redis`, leaving every other spy alone. */
  const restore = () => {
    evalSpy.mockRestore();
    evalshaSpy.mockRestore();
  };

  return Object.assign(scripts, { real, restore });
}

/** A fresh ioredis connection to the local Redis instance the integration suite runs against. */
export function connect(): Redis {
  return new Redis({ host: '127.0.0.1', port: REDIS_PORT, lazyConnect: false });
}

/**
 * A fresh, already-connected node-redis (the "redis" package) connection
 * to the same local Redis instance, for integration tests that exercise
 * fromNodeRedis/fromNodeRedisSubscriber specifically.
 */
export async function connectNodeRedis(): Promise<RedisClientType> {
  const client = createClient({ socket: { host: '127.0.0.1', port: REDIS_PORT } });
  await client.connect();
  return client as RedisClientType;
}

/**
 * Polls condition until it returns true, or throws once timeoutMs
 * elapses. For asserting an async background operation has landed (a
 * circuit breaker's fire-and-forget Redis confirmation, e.g.), this is
 * more robust than a single fixed sleep followed by one assertion
 * attempt: a fixed sleep flakes whenever that one round trip happens to
 * take longer than the wait chosen, which real network variance
 * eventually produces no matter how generous the fixed wait is.
 */
export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  { timeoutMs = 2000, intervalMs = 20 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitUntil: condition not met within ${timeoutMs}ms`);
}

/** Waits until `channel` has at least `count` subscribers, so a publish can't miss a SUBSCRIBE still in flight. */
export async function waitForSubscribers(redis: Redis, channel: string, count = 1): Promise<void> {
  await waitUntil(async () => {
    const reply = (await redis.pubsub('NUMSUB', channel)) as unknown[];
    return Number(reply[1]) >= count;
  });
}

/**
 * Polls a Redis-backed read until it satisfies a predicate. This is the
 * integration-test equivalent of waitUntil for server state, and it avoids
 * hard-coded sleeps when the real Redis instance is slower or busier than CI.
 */
export async function waitForRedisValue<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  { timeoutMs = 2000, intervalMs = 20 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const lastValue = await read();
  throw new Error(
    `waitForRedisValue: condition not met within ${timeoutMs}ms (last value: ${String(lastValue)})`,
  );
}

/** A unique key prefix per test, so parallel tests never collide over the same Redis keys. */
export function uniquePrefix(base: string): string {
  return `${base}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

/**
 * Longest a call meant to be "near instant" (not made to wait for
 * rate-limit capacity) is allowed to take, in ms. Deliberately generous:
 * a real network round trip is never exactly instant, and the two
 * client libraries this suite exercises differ in overhead (node-redis's
 * RESP3 handshake costs more per command than ioredis over the same
 * connection), so a tight literal like 50ms doesn't really assert "this
 * call wasn't delayed for capacity", it asserts "raw network latency
 * stayed under an arbitrary and occasionally too-tight number", exactly
 * the kind of assertion that flakes under real CI load or a slower
 * client. This only needs to stay well below the seconds-scale waits a
 * genuine rate-limit block produces elsewhere in these same tests, not
 * act as a tight bound on raw network latency.
 *
 * Where there's a second duration to compare against instead (a genuine
 * wait vs a near-instant one), prefer a relative assertion over this
 * absolute one, e.g. `expect(blocked.waitedMs).toBeGreaterThan(unblocked.waitedMs)`,
 * matching how vern-llm's own integration tests assert timing.
 */
export const NEAR_INSTANT_MS = 500;

/** Asserts ms is small enough to mean "this call was not made to wait for capacity", not a tight bound on raw network latency. */
export function expectNearInstant(ms: number): void {
  if (ms >= NEAR_INSTANT_MS) {
    throw new Error(
      `Expected a near-instant call (< ${NEAR_INSTANT_MS}ms), took ${ms}ms. ` +
        'If this fails consistently, it is a real regression. If only occasionally, ' +
        'NEAR_INSTANT_MS may need to grow further for this environment.',
    );
  }
}

/**
 * Waits until every script reply `sent` lists has arrived and been applied by the adapter that asked
 * for it, including any resend it led to. A held reply never arrives, so leave those out.
 */
export async function repliesApplied(sent: () => unknown[]): Promise<void> {
  const started = Date.now();
  await waitUntil(async () => {
    const count = sent().length;
    await Promise.allSettled(sent());
    // A macrotask, so every promise step between a reply and its adapter has run.
    await new Promise((resolve) => setImmediate(resolve));
    return sent().length === count;
  });
  expectNearInstant(Date.now() - started);
}

/**
 * Wraps a client so a test can wait for what its adapters have sent, scripts and the startup scan,
 * instead of sleeping. `replied` resolves once all of it is answered and applied.
 *
 * It offers no `evalsha`, so the adapter sends every script the moment it asks. The script cache
 * holds a call back while it computes a SHA1, where `replied` could not see it yet.
 */
export function trackReplies(redis: RedisClient) {
  const sent: Promise<unknown>[] = [];
  const track = <T>(reply: Promise<T>): Promise<T> => {
    sent.push(reply);
    return reply;
  };

  const client: RedisClient = {
    get: redis.get.bind(redis),
    set: redis.set.bind(redis),
    del: redis.del.bind(redis),
    eval: (...args) => track(redis.eval(...args)),
    scan: redis.scan && ((...args) => track(redis.scan!(...args))),
  };

  return { client, replied: () => repliesApplied(() => sent) };
}

/**
 * A minimal stand-in for vern-llm's own (private, test-only)
 * createMockClient, rebuilt here since it isn't part of vern-llm's
 * public exports. Matches the same LLMClient shape: a scripted queue of
 * responses or errors, one consumed per call, the last entry repeating
 * once the queue runs out.
 */
export function createMockClient(script: Array<{ content: string } | Error>): {
  client: LLMClient;
  create: ReturnType<typeof vi.fn>;
} {
  let i = 0;

  const create = vi.fn(async () => {
    const entry = script[Math.min(i, script.length - 1)];
    i += 1;

    if (!entry) throw new Error('createMockClient: script is empty');
    if (entry instanceof Error) throw entry;

    return { choices: [{ message: { content: entry.content } }] };
  });

  const client: LLMClient = { chat: { completions: { create } } };
  return { client, create };
}

let lastVersion = 0;

/**
 * A transition version newer than any handed out before, the way Redis
 * raises one on every real change. Fake replies and messages default to
 * it, so each reads as news unless a test pins `ver` itself.
 */
export function nextVersion(): number {
  lastVersion += 1;
  return lastVersion;
}

/**
 * A pub/sub message as TRANSITION_SCRIPT publishes it, with the clock,
 * cooldown, slot, version and epoch fields filled in. Override only what a test
 * cares about. `from` defaults to `state`, a message that only says where
 * the bucket is now.
 */
export function transitionMessage(
  fields: { key: string; state: string; failures: number; openedAt: number } & Partial<{
    from: string;
    now: number;
    cooldown: number;
    slots: number;
    grantAt: number;
    ver: number;
    epoch: number;
  }>,
): string {
  return JSON.stringify({
    from: fields.state,
    now: 1000,
    cooldown: 30_000,
    slots: 0,
    grantAt: 0,
    ver: nextVersion(),
    epoch: 0,
    ...fields,
  });
}

/**
 * Waits until every node of the cluster in REDIS_CLUSTER_NODES reports
 * cluster_state:ok, i.e. globalSetup.cluster.ts has finished forming it.
 * Cheap when the cluster is already up, and it is what lets that setup start
 * the cluster without making the other test files wait for it.
 */
export async function waitForCluster(
  nodes: Array<{ host: string; port: number }>,
  timeoutMs = 20_000,
): Promise<void> {
  await waitUntil(
    async () => {
      const states = await Promise.all(
        nodes.map(async ({ host, port }) => {
          const node = new Redis({ host, port, lazyConnect: true, maxRetriesPerRequest: 0 });
          try {
            await node.connect();
            const info = String(await node.cluster('INFO'));
            return (
              info.includes('cluster_state:ok') &&
              info.includes(`cluster_known_nodes:${nodes.length}`)
            );
          } catch {
            return false;
          } finally {
            node.disconnect();
          }
        }),
      );
      return states.every(Boolean);
    },
    { timeoutMs, intervalMs: 50 },
  );
}
