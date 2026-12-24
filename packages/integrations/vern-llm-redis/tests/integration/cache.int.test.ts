import { InMemoryCacheAdapter, TieredCacheAdapter, VernLLM } from 'vern-llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { redisCache } from '../../src/cache.js';
import { fromIoredis } from '../../src/clients/ioredis.js';
import { sleep } from '../breakerHelpers.js';
import { connect, createMockClient, uniquePrefix } from '../helpers.js';

import type { Redis } from 'ioredis';

describe('redisCache, real Redis', () => {
  let redis: Redis;

  beforeEach(() => {
    redis = connect();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('stores and retrieves a value round trip', async () => {
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('cache') });

    await cache.set('k', { hello: 'world' }, 60);
    await expect(cache.get('k')).resolves.toEqual({ hit: true, value: { hello: 'world' } });
  });

  it('reports a miss for a key that was never set', async () => {
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('cache') });
    await expect(cache.get('never-set')).resolves.toEqual({ hit: false, value: null });
  });

  it('expires a value after its TTL elapses', async () => {
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('cache') });

    // A fraction of a second is enough: the TTL is in seconds and rounds up to whole milliseconds.
    await cache.set('k', 'v', 0.3);
    await expect(cache.get('k')).resolves.toEqual({ hit: true, value: 'v' });

    await new Promise((resolve) => setTimeout(resolve, 450));
    await expect(cache.get('k')).resolves.toEqual({ hit: false, value: null });
  });

  it('deletes a value immediately, before its TTL would otherwise expire it', async () => {
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('cache') });

    await cache.set('k', 'v', 60);
    await cache.delete?.('k');

    await expect(cache.get('k')).resolves.toEqual({ hit: false, value: null });
  });

  it('keeps two different prefixes fully isolated from each other', async () => {
    const prefix = uniquePrefix('cache');
    const cacheA = redisCache(fromIoredis(redis), { keyPrefix: `${prefix}:a` });
    const cacheB = redisCache(fromIoredis(redis), { keyPrefix: `${prefix}:b` });

    await cacheA.set('k', 'from-a', 60);
    await expect(cacheB.get('k')).resolves.toEqual({ hit: false, value: null });
  });
});

describe('redisCache TTL edge cases, real Redis', () => {
  it.each([0, -1, 0.0005, Infinity])('ttl %s never makes Redis reject the write', async (ttl) => {
    const redis = connect();
    const cache = redisCache<{ a: number }>(fromIoredis(redis), { keyPrefix: uniquePrefix('c') });

    await expect(cache.set('k', { a: 1 }, ttl)).resolves.toBeUndefined();
    await redis.quit();
  });
});

class Point {
  x = 1;
}

const cycle: Record<string, unknown> = {};
cycle.self = cycle;

let deep: unknown = 1;
for (let depth = 0; depth < 20_000; depth++) deep = { deep };

describe('redisCache, a value JSON cannot restore, real Redis', () => {
  it.each<[string, unknown, string]>([
    ['a Date', { d: new Date(0) }, 'value.d is an instance of Date'],
    ['a Set', new Set(['a']), 'value is an instance of Set'],
    ['a Map', { a: [new Map()] }, 'value.a.0 is an instance of Map'],
    ['a class instance', [new Point()], 'value.0 is an instance of Point'],
    ['an object with no class', Object.create(Object.create(null)), 'instance of an unknown class'],
    ['a RegExp', { r: /a/ }, 'value.r is an instance of RegExp'],
    ['a typed array', new Uint8Array(1), 'value is an instance of Uint8Array'],
    ['a BigInt', { n: 1n }, 'value.n is a bigint'],
    ['NaN', { n: Number.NaN }, 'value.n is NaN'],
    ['Infinity', [Infinity], 'value.0 is Infinity'],
    ['minus zero', { n: -0 }, 'value.n is -0'],
    ['undefined', undefined, 'value is undefined'],
    ['undefined in an array', [1, undefined], 'value.1 is undefined'],
    // eslint-disable-next-line no-sparse-arrays
    ['a sparse array', [, 1], 'value.0 is undefined'],
    ['an extra array property', Object.assign([1], { index: 0 }), 'value has properties'],
    [
      'a hidden array toJSON',
      Object.defineProperty([1], 'toJSON', { value: () => 1 }),
      'value has',
    ],
    ['a symbol key', { [Symbol('s')]: 1 }, 'value has properties'],
    ['a hidden property', Object.defineProperty({}, 'h', { value: 1 }), 'value has properties'],
    ['a function', { f: () => 1 }, 'value.f is a function'],
    ['a toJSON method', { toJSON: () => 1 }, 'value.toJSON is a function'],
    ['a symbol', Symbol('s'), 'value is a symbol'],
    ['a cycle', cycle, 'value.self is a cycle'],
    ['a value nested too deeply', deep, 'nested too deeply'],
  ])('%s is not stored, drops the older entry and says why', async (_name, value, reason) => {
    const redis = connect();
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c'), logger });
    await cache.set('k', 'older', 60);

    await expect(cache.set('k', value, 60)).resolves.toBeUndefined();

    await expect(cache.get('k')).resolves.toEqual({ hit: false, value: null });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
    await redis.quit();
  });

  it('stores plain data, and leaves out fields set to undefined', async () => {
    const redis = connect();
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c'), logger });
    const shared = { n: 0 };
    const value = Object.assign(Object.create(null) as Record<string, unknown>, {
      list: [null, true, 'a', 1.5, shared, shared],
      missing: undefined,
    });

    await cache.set('k', value, 60);

    const { value: hit } = await cache.get('k');
    expect(hit).toEqual(value);
    expect(hit).not.toHaveProperty('missing');
    expect(logger.warn).not.toHaveBeenCalled();
    await redis.quit();
  });

  it('logs once per cache, and to the console unless silenced', async () => {
    const redis = connect();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loud = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c') });
    const quiet = redisCache(fromIoredis(redis), {
      keyPrefix: uniquePrefix('c'),
      logger: 'silent',
    });

    await loud.set('a', { email: new Date() }, 60);
    await loud.set('b', new Date(), 60);
    await quiet.set('a', new Date(), 60);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('part of it is an instance of Date'),
    );
    // Keys and field names may identify someone, and nobody chose to log them.
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/"a"|email/));
    warn.mockRestore();
    await redis.quit();
  });

  it('reads each getter once, so what was checked is what is stored', async () => {
    const redis = connect();
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c') });
    const reads = { field: 0, item: 0 };
    const list = Object.defineProperty([0], 0, {
      enumerable: true,
      get: () => (reads.item++ === 0 ? 'first' : new Date()),
    });
    const value = {
      get field() {
        return reads.field++ === 0 ? 'first' : new Date();
      },
      list,
    };

    await cache.set('k', value, 60);

    expect(reads).toEqual({ field: 1, item: 1 });
    await expect(cache.get('k')).resolves.toEqual({
      hit: true,
      value: { field: 'first', list: ['first'] },
    });
    await redis.quit();
  });

  it('stores a field named __proto__ like any other', async () => {
    const redis = connect();
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c') });

    await cache.set('k', JSON.parse('{"__proto__":{"a":1}}'), 60);

    const { value } = await cache.get('k');
    expect(JSON.stringify(value)).toBe('{"__proto__":{"a":1}}');
    await redis.quit();
  });

  it('passes on an error thrown while reading the value', async () => {
    const redis = connect();
    const cache = redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c') });
    const value = {
      get broken(): never {
        throw new Error('getter failed');
      },
    };

    await expect(cache.set('k', value, 60)).rejects.toThrow('getter failed');
    await redis.quit();
  });

  const toDate = {
    safeParse: (data: unknown) => ({
      success: true as const,
      data: { at: new Date((data as { at: string }).at) },
    }),
  };

  it('cachedCall keeps returning what a miss returns, calling the provider again', async () => {
    const redis = connect();
    const { client, create } = createMockClient([{ content: '{"at":"2020-01-01T00:00:00Z"}' }]);
    const cache = redisCache(fromIoredis(redis), {
      keyPrefix: uniquePrefix('c'),
      logger: 'silent',
    });
    const llm = new VernLLM({ client, model: 'm', logger: 'silent', cache });
    const params = { cacheKey: 'k', ttl: 60, call: { userContent: 'x', schema: toDate } };

    await expect(llm.cachedCall(params)).resolves.toEqual({ at: new Date('2020-01-01') });
    // `cachedCall` needn't wait for its cache write, so give it time to land.
    await sleep(50);
    await expect(llm.cachedCall(params)).resolves.toEqual({ at: new Date('2020-01-01') });

    expect(create).toHaveBeenCalledTimes(2);
    await redis.quit();
  });

  it('a tiered cache serves the value from its local tier and keeps it out of Redis', async () => {
    const redis = connect();
    const shared = redisCache(fromIoredis(redis), {
      keyPrefix: uniquePrefix('c'),
      logger: 'silent',
    });
    const tiered = new TieredCacheAdapter(new InMemoryCacheAdapter(), shared);
    const value = { at: new Date(0) };

    await tiered.set('k', value, 60);

    await expect(tiered.get('k')).resolves.toEqual({ hit: true, value });
    await expect(shared.get('k')).resolves.toEqual({ hit: false, value: null });
    await redis.quit();
  });

  it.each([
    ['plain tool arguments are stored', undefined, 1],
    ['tool arguments holding a Date are not', toDate, 2],
  ])('%s', async (_name, argumentsSchema, providerCalls) => {
    const redis = connect();
    const create = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: '1',
                type: 'function' as const,
                function: { name: 'book', arguments: '{"at":"2020-01-01T00:00:00Z"}' },
              },
            ],
          },
        },
      ],
    }));
    const llm = new VernLLM({
      client: { chat: { completions: { create } } },
      model: 'm',
      logger: 'silent',
      cache: redisCache(fromIoredis(redis), { keyPrefix: uniquePrefix('c'), logger: 'silent' }),
    });
    const tools = [{ name: 'book', description: 'd', parameters: {}, argumentsSchema }];
    const params = { cacheKey: 'k', ttl: 60, call: { userContent: 'x', tools } };

    const miss = await llm.cachedCall(params);
    // `cachedCall` needn't wait for its cache write, so give it time to land.
    await sleep(50);
    await expect(llm.cachedCall(params)).resolves.toEqual(miss);

    expect(create).toHaveBeenCalledTimes(providerCalls);
    await redis.quit();
  });
});
