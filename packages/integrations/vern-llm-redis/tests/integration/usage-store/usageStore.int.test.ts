import { LLMError, VernLLM, type LLMClient } from 'vern-llm';
import { usageMiddleware, type UsageStore } from 'vern-llm-usage';
import { describe, expect } from 'vitest';

import { SETTLE_SCRIPT } from '../../../src/internal/usage-store/scripts.js';
import { redisUsageStore, type UsageScope } from '../../../src/usageStore.js';
import { it } from '../../fixtures.js';
import { connect, uniquePrefix, waitUntil } from '../../helpers.js';

import type { RedisClient } from '../../../src/types.js';
import type { Redis } from 'ioredis';

const HOUR = 60 * 60 * 1000;

const scope = (key: string, overrides: Partial<UsageScope> = {}): UsageScope => ({
  key,
  label: `${key} per day`,
  unit: 'usd',
  limit: 1_000,
  mode: 'hard',
  resetsAtMs: Date.now() + HOUR,
  ...overrides,
});

const amount = (nanoUsd: number, tokens = 0) => ({ nanoUsd, tokens });

describe.concurrent('redisUsageStore, real Redis', () => {
  it('holds, settles and reads a scope', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');

    const held = await store.reserve([s], amount(300, 30), 60_000);
    expect(held.ok).toBe(true);
    await expect(store.read(s)).resolves.toEqual({
      spent: amount(0),
      reserved: amount(300, 30),
    });

    if (held.ok) await store.commit(held.id, amount(120, 12));
    await expect(store.read(s)).resolves.toEqual({
      spent: amount(120, 12),
      reserved: amount(0),
    });
  });

  it('holds once when the client sends the same reserve again, as ioredis does on a reconnect', async ({
    redis,
  }) => {
    const resending: RedisClient = {
      get: (key) => redis.get(key),
      set: (key, value, mode, ms) => redis.set(key, value, mode, ms),
      del: (...keys) => redis.del(...keys),
      eval: async (script, keys, ...args) => {
        await redis.eval(script, keys, ...args);
        return redis.eval(script, keys, ...args);
      },
    };
    const store = redisUsageStore(resending, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');

    // 600 of 1,000, so a second hold would not even fit.
    const held = await store.reserve([s], amount(600), 60_000);
    expect(held).toMatchObject({ ok: true, used: [600] });

    if (held.ok) await store.commit(held.id, amount(100));
    await expect(store.read(s)).resolves.toEqual({ spent: amount(100), reserved: amount(0) });
  });

  /** A client whose `eval` goes through `run`, numbered from 1. */
  const through = (
    redis: Redis,
    run: (n: number, send: () => Promise<unknown>) => Promise<unknown>,
  ): RedisClient => {
    let calls = 0;
    return {
      get: (key) => redis.get(key),
      set: (key, value, mode, ms) => redis.set(key, value, mode, ms),
      del: (...keys) => redis.del(...keys),
      eval: (script, keys, ...args) => run(++calls, () => redis.eval(script, keys, ...args)),
    };
  };
  const lost = () => new Error('Command timed out');

  it('releases the hold of a reserve whose reply was lost', async ({ redis }) => {
    const client = through(redis, async (n, send) => {
      const reply = await send();
      if (n === 1) throw lost();
      return reply;
    });
    const store = redisUsageStore(client, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');

    await expect(store.reserve([s], amount(600), 60_000)).rejects.toThrow('reserve');

    await waitUntil(async () => (await store.read(s)).reserved.nanoUsd === 0);
    await expect(store.reserve([s], amount(1_000), 60_000)).resolves.toMatchObject({ ok: true });
  });

  it('holds nothing for a reserve that runs after its cleanup, and leaves newer holds', async ({
    redis,
  }) => {
    let late!: () => Promise<unknown>;
    let cleaned!: Promise<unknown>;
    const client = through(redis, (n, send) => {
      if (n === 1) {
        late = send;
        return Promise.reject(lost());
      }
      const reply = send();
      if (n === 2) cleaned = reply;
      return reply;
    });
    const store = redisUsageStore(client, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');

    await expect(store.reserve([s], amount(600), 60_000)).rejects.toThrow('reserve');
    await cleaned;
    await expect(store.reserve([s], amount(300), 60_000)).resolves.toMatchObject({ ok: true });
    await late();

    await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(300) });
  });

  it.each([
    ['fails', () => Promise.reject(lost())],
    ['never gets an answer', () => new Promise(() => {})],
  ])('tries again when the cleanup %s', async (_label, broken) => {
    const redis = connect();
    try {
      const client = through(redis, async (n, send) => {
        if (n === 2) return broken();
        const reply = await send();
        if (n === 1) throw lost();
        return reply;
      });
      const store = redisUsageStore(client, { keyPrefix: uniquePrefix('us') });
      const s = scope('a');

      await expect(store.reserve([s], amount(600), 60_000)).rejects.toThrow('reserve');

      await waitUntil(async () => (await store.read(s)).reserved.nanoUsd === 0, {
        timeoutMs: 5_000,
      });
    } finally {
      await redis.quit();
    }
  });

  it('frees the hold of a dead process when the client adds its own key prefix', async ({
    redis,
  }) => {
    const prefixed = redis.duplicate({ keyPrefix: `${uniquePrefix('ns')}:` });

    try {
      const store = redisUsageStore(prefixed);
      const s = scope('a');

      await store.reserve([s], amount(1_000), 50);
      await waitUntil(async () => (await store.read(s)).reserved.nanoUsd === 0);

      const next = await store.reserve([s], amount(1_000), 60_000);
      expect(next.ok).toBe(true);
      if (next.ok) await store.commit(next.id, amount(400));
      await expect(store.read(s)).resolves.toEqual({ spent: amount(400), reserved: amount(0) });
      // A settled hold leaves nothing on the expiry list to sweep.
      await expect(prefixed.zcard('{vernllm:usage}:exp')).resolves.toBe(0);
    } finally {
      prefixed.disconnect();
    }
  });

  it('reports what each scope holds after the reservation, in its own unit', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const dollars = scope('d');
    const tokens = scope('t', { unit: 'tokens' });

    const first = await store.reserve([dollars, tokens], amount(300, 30), 60_000);
    expect(first).toMatchObject({ ok: true, used: [300, 30] });
    if (first.ok) await store.commit(first.id, amount(100, 10));

    // 100 spent, plus this hold of 50.
    await expect(store.reserve([dollars, tokens], amount(50, 5), 60_000)).resolves.toMatchObject({
      used: [150, 15],
    });
  });

  it('frees a hold on release without recording spend', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');

    const held = await store.reserve([s], amount(300), 60_000);
    if (held.ok) await store.release(held.id);

    await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(0) });
  });

  it('refuses a reservation that would go over, and says what is left', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('a', { limit: 500 });

    await store.reserve([s], amount(400), 60_000);
    const refused = await store.reserve([s], amount(200), 60_000);

    expect(refused).toEqual({ ok: false, scope: s, remaining: 100 });
    // The refused call held nothing.
    await expect(store.read(s)).resolves.toMatchObject({ reserved: amount(400) });
  });

  it('never refuses a scope given the unreachable limit a soft budget uses, and keeps its spend', async ({
    redis,
  }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const soft = scope('soft', { limit: Number.MAX_SAFE_INTEGER, mode: 'soft' });

    for (let i = 0; i < 3; i++) {
      const held = await store.reserve([soft], amount(1_000_000_000_000), 60_000);
      expect(held.ok).toBe(true);
      if (held.ok)
        await expect(store.commit(held.id, amount(1_000_000_000_000))).resolves.toBe(true);
    }

    await expect(store.read(soft)).resolves.toEqual({
      spent: amount(3_000_000_000_000),
      reserved: amount(0),
    });
  });

  it('limits tokens and dollars independently', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const tokens = scope('t', { unit: 'tokens', limit: 50 });

    expect((await store.reserve([tokens], amount(999_999, 40), 60_000)).ok).toBe(true);
    expect(await store.reserve([tokens], amount(0, 20), 60_000)).toMatchObject({
      ok: false,
      remaining: 10,
    });
  });

  it('holds every scope or none', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const roomy = scope('roomy', { limit: 1_000 });
    const tight = scope('tight', { limit: 100 });

    const refused = await store.reserve([roomy, tight], amount(200), 60_000);

    expect(refused).toMatchObject({ ok: false, scope: tight, remaining: 100 });
    await expect(store.read(roomy)).resolves.toEqual({ spent: amount(0), reserved: amount(0) });
  });

  it('lets exactly as many parallel reservations through as fit', async ({
    redis,
    newConnection,
  }) => {
    const prefix = uniquePrefix('us');
    const stores = [redis, newConnection(), newConnection()].map((c) =>
      redisUsageStore(c, { keyPrefix: prefix }),
    );
    const s = scope('race', { limit: 100 });

    const outcomes = await Promise.all(
      Array.from({ length: 30 }, (_, i) => stores[i % 3]!.reserve([s], amount(10), 60_000)),
    );

    expect(outcomes.filter((o) => o.ok)).toHaveLength(10);
    await expect(stores[0]!.read(s)).resolves.toMatchObject({ reserved: amount(100) });
  });

  it('shares a budget between processes on one prefix, and separates other prefixes', async ({
    redis,
    newConnection,
  }) => {
    const prefix = uniquePrefix('us');
    const a = redisUsageStore(redis, { keyPrefix: prefix });
    const b = redisUsageStore(newConnection(), { keyPrefix: prefix });
    const other = redisUsageStore(newConnection(), { keyPrefix: uniquePrefix('us') });
    const s = scope('shared', { limit: 100 });

    const held = await a.reserve([s], amount(60), 60_000);
    if (held.ok) await a.commit(held.id, amount(60));

    expect((await b.reserve([s], amount(60), 60_000)).ok).toBe(false);
    expect((await other.reserve([s], amount(60), 60_000)).ok).toBe(true);
  });

  it('returns every expired reservation in one pass, not only the first 100', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('many', { limit: 120 });

    for (let i = 0; i < 120; i++) await store.reserve([s], amount(1), 100);
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect((await store.reserve([s], amount(120), 60_000)).ok).toBe(true);
  });

  it('returns a reservation that was never settled once its ttl passes', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('lost', { limit: 100 });

    await store.reserve([s], amount(80), 1000);
    expect((await store.reserve([s], amount(80), 60_000)).ok).toBe(false);

    await waitUntil(async () => (await store.reserve([s], amount(80), 60_000)).ok, {
      timeoutMs: 3000,
    });
  });

  it('still records the spend of a call that settles after its reservation expired', async ({
    redis,
  }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('late');

    const held = await store.reserve([s], amount(80), 100);
    await waitUntil(async () => (await store.read(s)).reserved.nanoUsd === 0);
    if (!held.ok) throw new Error('expected a hold');
    await expect(store.commit(held.id, amount(80))).resolves.toBe(true);

    await expect(store.read(s)).resolves.toEqual({ spent: amount(80), reserved: amount(0) });

    // A second settle of the same id adds nothing, and says the spend is in.
    await expect(store.commit(held.id, amount(80))).resolves.toBe(true);
    await expect(store.read(s)).resolves.toEqual({ spent: amount(80), reserved: amount(0) });
  });

  it('forgets an expired reservation once it is released', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('late-release');

    const held = await store.reserve([s], amount(80), 100);
    await waitUntil(async () => (await store.read(s)).reserved.nanoUsd === 0);
    if (!held.ok) throw new Error('expected a hold');
    await store.release(held.id);
    // Released first, so the spend has nowhere to go, and the commit says so.
    await expect(store.commit(held.id, amount(80))).resolves.toBe(false);

    await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(0) });
  });

  it('says a commit for an id it never saw added nothing, and ignores its release', async ({
    redis,
  }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });

    await expect(store.commit('nope', amount(5))).resolves.toBe(false);
    await expect(store.release('nope')).resolves.toBeUndefined();
  });

  it('says a commit applied, and adds nothing twice when a lost reply makes it repeat', async ({
    redis,
  }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');
    const held = await store.reserve([s], amount(300), 60_000);
    if (!held.ok) throw new Error('expected a hold');

    await expect(store.commit(held.id, amount(250))).resolves.toBe(true);
    await expect(store.commit(held.id, amount(250))).resolves.toBe(true);

    await expect(store.read(s)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
  });

  it('rejects an amount it could not add exactly, before writing anything', async ({ redis }) => {
    const store = redisUsageStore(redis, { keyPrefix: uniquePrefix('us') });
    const s = scope('a');
    const held = await store.reserve([s], amount(300), 60_000);
    if (!held.ok) throw new Error('expected a hold');

    await expect(store.commit(held.id, amount(1.5))).rejects.toThrow(TypeError);
    await expect(store.commit(held.id, amount(2 ** 53))).rejects.toThrow(TypeError);
    await expect(store.reserve([s], amount(-1), 60_000)).rejects.toThrow(TypeError);
    await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(300) });

    await store.commit(held.id, amount(250));
    await expect(store.read(s)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
  });

  it('refuses a reserve amount in the script too, before holding anything', async ({ redis }) => {
    // Swaps in an amount the client side check would have refused, as another caller could send.
    const raw: RedisClient = {
      get: (key) => redis.get(key),
      set: (key, value, mode, ms) => redis.set(key, value, mode, ms),
      del: (...keys) => redis.del(...keys),
      eval: (script, keys, ...args) =>
        redis.eval(script, keys, ...args.map((arg, i) => (i === keys + 3 ? '1.5' : arg))),
    };
    const prefix = uniquePrefix('us');
    const s = scope('a');

    await expect(
      redisUsageStore(raw, { keyPrefix: prefix }).reserve([s], amount(2), 60_000),
    ).rejects.toThrow('whole numbers');

    await expect(redisUsageStore(redis, { keyPrefix: prefix }).read(s)).resolves.toEqual({
      spent: amount(0),
      reserved: amount(0),
    });
  });

  it('refuses a reserve on a scope it could not add to, holding nothing on the others', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const [a, b, c] = [scope('a'), scope('b'), scope('c')];
    // Each reads as a number, but HINCRBY would refuse it after the earlier scopes were written.
    await redis.hset(`{${prefix}}:s:b`, 'rt', '1.0');
    await redis.set(`{${prefix}}:s:c`, 'not a hash');

    await expect(store.reserve([a, b], amount(300), 60_000)).rejects.toThrow('not a whole number');
    await expect(store.reserve([a, c], amount(300), 60_000)).rejects.toThrow('not a usage scope');
    await expect(store.read(a)).resolves.toEqual({ spent: amount(0), reserved: amount(0) });

    await redis.hset(`{${prefix}}:s:b`, 'rt', '1');
    const held = await store.reserve([a, b], amount(300), 60_000);
    if (!held.ok) throw new Error('expected a hold');
    await expect(store.commit(held.id, amount(250))).resolves.toBe(true);
    await expect(store.read(a)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
  });

  it('refuses a reserve that would pass the safe integer range, before any write', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const [a, b] = [scope('a'), scope('b')];
    // A dollar budget has room, but the tokens it also holds would pass what a number reads exactly.
    await redis.hset(`{${prefix}}:s:b`, 'rt', String(Number.MAX_SAFE_INTEGER));

    await expect(store.reserve([a, b], amount(300, 5), 60_000)).rejects.toThrow(
      'safe integer range',
    );
    await expect(store.read(a)).resolves.toEqual({ spent: amount(0), reserved: amount(0) });
  });

  it('frees a hold once even when its settle fails partway, so the sweep never frees it again', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const s = scope('a');
    const mine = await store.reserve([s], amount(300), 50);
    const other = await store.reserve([s], amount(400), 60_000);
    if (!mine.ok || !other.ok) throw new Error('expected holds');
    // A spend field that is not a number makes the script's HINCRBY fail after the hold is freed.
    await redis.hset(`{${prefix}}:s:${s.key}`, 'su', 'corrupt');

    await expect(store.commit(mine.id, amount(250))).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Past mine's ttl, and a read runs the sweep first: the other hold is still counted in full.
    await expect(store.read(s)).resolves.toMatchObject({ reserved: amount(400) });
  });

  it('refuses a settle it could not finish before any write, then applies it in full once repaired', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const [a, b] = [scope('a'), scope('b')];
    const mine = await store.reserve([a, b], amount(300), 60_000);
    const other = await store.reserve([a], amount(400), 60_000);
    if (!mine.ok || !other.ok) throw new Error('expected holds');
    // The second scope is corrupt, so a settle that wrote the first could never finish.
    await redis.hset(`{${prefix}}:s:b`, 'su', 'corrupt');

    await expect(store.commit(mine.id, amount(250))).rejects.toThrow('not a whole number');
    await expect(store.read(a)).resolves.toEqual({ spent: amount(0), reserved: amount(700) });

    await redis.hdel(`{${prefix}}:s:b`, 'su');
    await expect(store.commit(mine.id, amount(250))).resolves.toBe(true);
    await expect(store.commit(mine.id, amount(250))).resolves.toBe(true);

    await expect(store.read(a)).resolves.toEqual({ spent: amount(250), reserved: amount(400) });
    await expect(store.read(b)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
  });

  it('refuses a counter HINCRBY would refuse before any write, so a repaired retry applies once', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const a = scope('a');
    const mine = await store.reserve([a], amount(300), 60_000);
    const other = await store.reserve([a], amount(400), 60_000);
    if (!mine.ok || !other.ok) throw new Error('expected holds');
    // Reads as a whole number, but HINCRBY refuses it, after the dollar spend would be written.
    await redis.hset(`{${prefix}}:s:a`, 'st', '1.0');

    await expect(store.commit(mine.id, amount(250))).rejects.toThrow('not a whole number');
    await expect(store.read(a)).resolves.toEqual({ spent: amount(0, 1), reserved: amount(700) });

    await redis.hset(`{${prefix}}:s:a`, 'st', '1');
    await expect(store.commit(mine.id, amount(250))).resolves.toBe(true);

    await expect(store.read(a)).resolves.toEqual({ spent: amount(250, 1), reserved: amount(400) });
  });

  it('says a commit did not reach every budget when a live scope was lost, and keeps saying it', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const [a, b] = [scope('a'), scope('b')];
    const held = await store.reserve([a, b], amount(300), 60_000);
    if (!held.ok) throw new Error('expected a hold');
    // Its window has not ended, so the key should still be there: it was lost, as on an eviction.
    await redis.del(`{${prefix}}:s:b`);

    await expect(store.commit(held.id, amount(250))).resolves.toBe(false);
    await expect(store.commit(held.id, amount(250))).resolves.toBe(false);

    await expect(store.read(a)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
  });

  it('settles without the TYPE command, for a user whose commands are restricted', async ({
    redis,
    newConnection,
  }) => {
    const user = `noType${Date.now()}`;
    await redis.call('ACL', 'SETUSER', user, 'on', 'nopass', '~*', '&*', '+@all', '-type');
    const restricted = newConnection();
    try {
      await restricted.call('AUTH', user, 'any');
      const store = redisUsageStore(restricted, { keyPrefix: uniquePrefix('us') });
      const s = scope('a');
      const held = await store.reserve([s], amount(300), 60_000);
      if (!held.ok) throw new Error('expected a hold');

      await expect(store.commit(held.id, amount(250))).resolves.toBe(true);
      await expect(store.read(s)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
    } finally {
      // Deleting a user disconnects its clients, which would race the fixture's own quit.
      await restricted.call('AUTH', 'default', 'any');
      await redis.call('ACL', 'DELUSER', user);
    }
  });

  it('refuses to settle, before any write, for a user denied DEL', async ({
    redis,
    newConnection,
  }) => {
    const user = `noDel${Date.now()}`;
    await redis.call('ACL', 'SETUSER', user, 'on', 'nopass', '~*', '&*', '+@all', '-del');
    const restricted = newConnection();
    try {
      await restricted.call('AUTH', user, 'any');
      const prefix = uniquePrefix('us');
      const store = redisUsageStore(restricted, { keyPrefix: prefix });
      const s = scope('a');
      const held = await store.reserve([s], amount(300), 60_000);
      if (!held.ok) throw new Error('expected a hold');

      await expect(store.commit(held.id, amount(250))).rejects.toThrow(
        'settling needs the DEL command',
      );
      await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(300) });

      // Once DEL is allowed, the same commit applies in full.
      await expect(
        redisUsageStore(redis, { keyPrefix: prefix }).commit(held.id, amount(250)),
      ).resolves.toBe(true);
      await expect(store.read(s)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
    } finally {
      await restricted.call('AUTH', 'default', 'any');
      await redis.call('ACL', 'DELUSER', user);
    }
  });

  it('still reports a lost scope on a retry after a settle failed past its scope writes', async ({
    redis,
    newConnection,
  }) => {
    const user = `noZrem${Date.now()}`;
    // Denied ZREM, which a settle runs after its scope writes, so it fails past them.
    await redis.call('ACL', 'SETUSER', user, 'on', 'nopass', '~*', '&*', '+@all', '-zrem');
    const restricted = newConnection();
    try {
      await restricted.call('AUTH', user, 'any');
      const prefix = uniquePrefix('us');
      const store = redisUsageStore(redis, { keyPrefix: prefix });
      const [a, b] = [scope('a'), scope('b')];
      const held = await store.reserve([a, b], amount(300), 60_000);
      if (!held.ok) throw new Error('expected a hold');
      await redis.del(`{${prefix}}:s:b`);

      await expect(
        redisUsageStore(restricted, { keyPrefix: prefix }).commit(held.id, amount(250)),
      ).rejects.toThrow();

      // Every scope is marked done, so only the kept loss can tell the retry b missed the spend.
      await expect(store.commit(held.id, amount(250))).resolves.toBe(false);
      await expect(store.commit(held.id, amount(250))).resolves.toBe(false);
      await expect(store.read(a)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
    } finally {
      await restricted.call('AUTH', 'default', 'any');
      await redis.call('ACL', 'DELUSER', user);
    }
  });

  it('resumes a settle that stopped partway from the scopes it already did', async ({ redis }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const [a, b] = [scope('a'), scope('b')];
    const mine = await store.reserve([a, b], amount(300), 60_000);
    if (!mine.ok) throw new Error('expected a hold');
    // What a settle had written when it stopped after its first scope.
    await redis.hset(`{${prefix}}:s:a`, 'ru', 0, 'su', 250);
    await redis.hset(`{${prefix}}:r:${mine.id}`, 'p', 1);

    await expect(store.commit(mine.id, amount(250))).resolves.toBe(true);

    await expect(store.read(a)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
    await expect(store.read(b)).resolves.toEqual({ spent: amount(250), reserved: amount(0) });
  });

  it('frees only the scopes a stopped settle did not reach once the hold expires', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const [a, b] = [scope('a'), scope('b')];
    const mine = await store.reserve([a, b], amount(300), 50);
    const other = await store.reserve([a], amount(400), 60_000);
    if (!mine.ok || !other.ok) throw new Error('expected holds');
    // A release that stopped after its first scope.
    await redis.hset(`{${prefix}}:s:a`, 'ru', 400);
    await redis.hset(`{${prefix}}:r:${mine.id}`, 'p', 1);

    await waitUntil(async () => (await store.read(b)).reserved.nanoUsd === 0);

    // The first scope was not freed again, so the other call's hold still counts in full.
    await expect(store.read(a)).resolves.toEqual({ spent: amount(0), reserved: amount(400) });
  });

  it('keeps only the settled mark, so an older version of the script finds nothing to settle', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const held = await store.reserve([scope('a')], amount(300), 60_000);
    if (!held.ok) throw new Error('expected a hold');

    await store.commit(held.id, amount(250));

    // An older script reads `n` to find a live hold: without it, it settles nothing.
    await expect(redis.hgetall(`{${prefix}}:r:${held.id}`)).resolves.toEqual({ d: '1' });
  });

  it('keeps every other hold intact when the settle script refuses an amount', async ({
    redis,
  }) => {
    // Swaps in an amount the client side check would have refused, as another caller could send.
    const raw: RedisClient = {
      get: (key) => redis.get(key),
      set: (key, value, mode, ms) => redis.set(key, value, mode, ms),
      del: (...keys) => redis.del(...keys),
      eval: (script, keys, ...args) =>
        script === SETTLE_SCRIPT && args[keys + 1] === '1'
          ? redis.eval(script, keys, ...args.slice(0, -1), '1.5')
          : redis.eval(script, keys, ...args),
    };
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const s = scope('a');
    const mine = await store.reserve([s], amount(300), 60_000);
    const other = await store.reserve([s], amount(400), 60_000);
    if (!mine.ok || !other.ok) throw new Error('expected holds');

    await expect(
      redisUsageStore(raw, { keyPrefix: prefix }).commit(mine.id, amount(2)),
    ).rejects.toThrow('whole numbers');
    await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(700) });

    // Freed once, so the other call's hold is still counted in full.
    await store.release(mine.id);
    await expect(store.read(s)).resolves.toEqual({ spent: amount(0), reserved: amount(400) });
  });

  it('lets a scope expire after its window, with a day of grace', async ({ redis }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    const resetsAtMs = Date.now() + HOUR;

    await store.reserve([scope('ttl', { resetsAtMs })], amount(1), 60_000);

    const keys = await redis.keys(`{${prefix}}:s:*`);
    expect(keys).toHaveLength(1);
    const ttl = await redis.pttl(keys[0]!);
    expect(ttl).toBeGreaterThan(HOUR + 23 * HOUR);
    expect(ttl).toBeLessThanOrEqual(HOUR + 24 * HOUR);
  });

  it('puts every key under one hash tag, so a Cluster keeps them in one slot', async ({
    redis,
  }) => {
    const prefix = uniquePrefix('us');
    const store = redisUsageStore(redis, { keyPrefix: prefix });
    await store.reserve([scope('x'), scope('y')], amount(1), 60_000);

    const keys = await redis.keys(`*${prefix}*`);
    expect(keys.length).toBeGreaterThanOrEqual(4);
    for (const key of keys) expect(key.startsWith(`{${prefix}}:`)).toBe(true);
  });

  it('meters real calls through usageMiddleware, shared by two instances', async ({
    redis,
    newConnection,
  }) => {
    const prefix = uniquePrefix('us');
    const build = (connection: Redis) => {
      const client: LLMClient = {
        chat: {
          completions: {
            create: async () => ({
              choices: [{ message: { content: 'ok' } }],
              usage: { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 },
              model: 'gpt-6-sol',
            }),
          },
        },
      };
      const store: UsageStore = redisUsageStore(connection, { keyPrefix: prefix });
      return new VernLLM({
        client,
        model: 'gpt-6-sol',
        maxRetries: 0,
        logger: 'silent',
        defaultMaxTokens: 50,
        middleware: [
          usageMiddleware({
            prices: { 'gpt-6-sol': { input: 2, output: 10 } },
            pricesAsOf: new Date().toISOString().slice(0, 10),
            attribute: ['tenantId'],
            budgets: [{ key: 'tenantId', limitTokens: 120, per: 'day' }],
            store,
            logger: 'silent',
          }),
        ],
      });
    };
    const a = build(redis);
    const b = build(newConnection());
    const tenant = `acme-${prefix}`;
    const call = { userContent: 'hi', jsonMode: false as const, context: { tenantId: tenant } };

    await expect(a.call(call)).resolves.toBe('ok');
    // 100 tokens are spent, so another process's call no longer fits in 120.
    await expect(b.call(call)).rejects.toSatisfy(
      (error) => error instanceof LLMError && error.code === 'budget_exceeded',
    );
  });

  // The same budget for a process that calls a provider SDK directly, with no VernLLM.
  const standaloneUsage = (connection: Redis, prefix: string, limitTokens: number) =>
    usageMiddleware({
      prices: { 'gpt-6-sol': { input: 2, output: 10 } },
      pricesAsOf: new Date().toISOString().slice(0, 10),
      attribute: ['tenantId'],
      budgets: [{ key: 'tenantId', limitTokens, per: 'day' }],
      store: redisUsageStore(connection, { keyPrefix: prefix }),
      logger: 'silent',
    });
  const targets = [{ name: 'primary', model: 'gpt-6-sol' }];

  it('shares one budget between a process without VernLLM and one with it', async ({
    redis,
    newConnection,
  }) => {
    const prefix = uniquePrefix('us');
    const tenant = `acme-${prefix}`;
    const outside = standaloneUsage(redis, prefix, 120);
    const llm = new VernLLM({
      client: {
        chat: {
          completions: {
            create: async () => ({ choices: [{ message: { content: 'ok' } }], model: 'gpt-6-sol' }),
          },
        },
      },
      model: 'gpt-6-sol',
      maxRetries: 0,
      logger: 'silent',
      defaultMaxTokens: 50,
      middleware: [standaloneUsage(newConnection(), prefix, 120)],
    });

    const hold = await outside.reserve({ targets, context: { tenantId: tenant } });
    await outside.settle(hold, { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 });

    await expect(
      llm.call({ userContent: 'hi', jsonMode: false, context: { tenantId: tenant } }),
    ).rejects.toSatisfy((error) => error instanceof LLMError && error.code === 'budget_exceeded');
  });

  it('lets exactly as many holds through as fit, across two processes without VernLLM', async ({
    redis,
    newConnection,
  }) => {
    const prefix = uniquePrefix('us');
    const context = { tenantId: `acme-${prefix}` };
    const processes = [
      standaloneUsage(redis, prefix, 100),
      standaloneUsage(newConnection(), prefix, 100),
    ];

    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        processes[i % 2]!.reserve({ targets, context, estimate: { tokens: 30 } }),
      ),
    );

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(3);
  });
});
