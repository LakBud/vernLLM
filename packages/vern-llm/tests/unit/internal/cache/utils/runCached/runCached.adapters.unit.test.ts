import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type CacheAdapter,
  InMemoryCacheAdapter,
  NormalizedCacheAdapter,
  TieredCacheAdapter,
} from '../../../../../../src/types/index.js';

describe('InMemoryCacheAdapter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns a miss for a missing key', async () => {
    const cache = new InMemoryCacheAdapter();
    expect(await cache.get('missing')).toEqual({ hit: false, value: null });
  });

  it('round-trips a value within its TTL', async () => {
    const cache = new InMemoryCacheAdapter<{ a: number }>();
    await cache.set('k', { a: 1 }, 60);
    expect(await cache.get('k')).toEqual({ hit: true, value: { a: 1 } });
  });

  it('expires a value after its TTL', async () => {
    vi.useFakeTimers();
    const cache = new InMemoryCacheAdapter<number>();

    await cache.set('k', 42, 1); // 1 second TTL
    vi.advanceTimersByTime(1001);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('deletes a cached value', async () => {
    const cache = new InMemoryCacheAdapter();

    await cache.set('k', { value: true }, 60);
    await cache.delete('k');

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('evicts the oldest entries when max size is exceeded', async () => {
    const cache = new InMemoryCacheAdapter<number>(2);

    await cache.set('a', 1, 60);
    await cache.set('b', 2, 60);
    await cache.set('c', 3, 60);

    expect(await cache.get('a')).toEqual({ hit: false, value: null });
    expect(await cache.get('b')).toEqual({ hit: true, value: 2 });
    expect(await cache.get('c')).toEqual({ hit: true, value: 3 });
  });

  it('returns a copy on every hit, so mutating one result leaves the cache intact', async () => {
    const cache = new InMemoryCacheAdapter<{ items: string[] }>();
    await cache.set('k', { items: ['a'] }, 60);

    const first = await cache.get('k');
    first.value?.items.push('poisoned');

    expect(await cache.get('k')).toEqual({ hit: true, value: { items: ['a'] } });
  });

  it('stores a copy, so mutating the written value after set leaves the cache intact', async () => {
    const cache = new InMemoryCacheAdapter<{ items: string[] }>();
    const value = { items: ['a'] };

    await cache.set('k', value, 60);
    value.items.push('poisoned');

    expect(await cache.get('k')).toEqual({ hit: true, value: { items: ['a'] } });
  });

  it('does not store a value holding a function, instead of sharing it by reference', async () => {
    const cache = new InMemoryCacheAdapter<{ fn: () => number }>();

    await cache.set('k', { fn: () => 1 }, 60);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('never hands back a class instance stripped of its prototype', async () => {
    class Money {
      constructor(readonly cents: number) {}
      format(): string {
        return `$${(this.cents / 100).toFixed(2)}`;
      }
    }
    const cache = new InMemoryCacheAdapter<{ total: Money }>();

    await cache.set('k', { total: new Money(250) }, 60);
    const result = await cache.get('k');

    // Not cached at all, rather than a hit whose `total.format` is missing.
    expect(result).toEqual({ hit: false, value: null });
  });

  it('drops the older value when a key is rewritten with a value it cannot copy', async () => {
    const cache = new InMemoryCacheAdapter<unknown>();

    await cache.set('k', { ok: true }, 60);
    await cache.set('k', { fn: () => 1 }, 60);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('copies built-ins structuredClone recreates with their own type', async () => {
    const cache = new InMemoryCacheAdapter<unknown>();
    const value = {
      at: new Date(0),
      pattern: /a+/g,
      tags: new Set(['x']),
      counts: new Map([['a', 1]]),
      bytes: new Uint8Array([1, 2]),
      bare: Object.assign(Object.create(null) as object, { n: 1 }),
      list: [1, 'two', null, undefined, 3n],
    };

    await cache.set('k', value, 60);
    const { hit, value: copy } = await cache.get('k');

    expect(hit).toBe(true);
    expect(copy).toEqual(value);
    expect(copy).not.toBe(value);
    expect((copy as typeof value).at).toBeInstanceOf(Date);
    expect((copy as typeof value).counts).toBeInstanceOf(Map);
  });

  it('copies a value with a cycle', async () => {
    const cache = new InMemoryCacheAdapter<Record<string, unknown>>();
    const value: Record<string, unknown> = { name: 'loop' };
    value.self = value;

    await cache.set('k', value, 60);
    const copy = (await cache.get('k')).value!;

    expect(copy.self).toBe(copy);
  });

  it.each([
    ['a symbol value', { s: Symbol('x') }],
    ['a symbol key', { [Symbol('x')]: 1 }],
    ['an accessor', Object.defineProperty({}, 'v', { get: () => 1, enumerable: true })],
    ['a class instance inside a Map', { m: new Map([['k', new (class Box {})()]]) }],
    ['a class instance as a Map key', { m: new Map([[new (class Key {})(), 1]]) }],
    ['a function inside a Set', { s: new Set([() => 1]) }],
  ])('does not store a value holding %s', async (_, value) => {
    const cache = new InMemoryCacheAdapter<unknown>();

    await cache.set('k', value, 60);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it.each([
    ['missing', undefined],
    ['NaN', Number.NaN],
    ['zero', 0],
    ['negative', -5],
  ])('stores nothing for a %s ttl instead of an entry that never expires', async (_, ttl) => {
    vi.useFakeTimers();
    const cache = new InMemoryCacheAdapter<number>();

    await cache.set('k', 1, ttl as number);
    vi.advanceTimersByTime(365 * 24 * 60 * 60 * 1000);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('drops the older value when a key is rewritten with an invalid ttl', async () => {
    const cache = new InMemoryCacheAdapter<number>();

    await cache.set('k', 1, 60);
    await cache.set('k', 2, Number.NaN);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('removes expired entries from the store on the next write', async () => {
    vi.useFakeTimers();
    const cache = new InMemoryCacheAdapter<number>();

    await cache.set('old', 1, 1);
    vi.advanceTimersByTime(1_001);
    await cache.set('new', 2, 60);

    const store = (cache as unknown as { store: Map<string, unknown> }).store;
    expect(store.has('old')).toBe(false);
    expect(store.has('new')).toBe(true);
  });

  it('keeps an Infinity ttl entry until it is deleted or evicted', async () => {
    vi.useFakeTimers();
    const cache = new InMemoryCacheAdapter<number>();

    await cache.set('k', 1, Infinity);
    vi.advanceTimersByTime(365 * 24 * 60 * 60 * 1000);

    expect(await cache.get('k')).toEqual({ hit: true, value: 1 });
  });
});

describe('NormalizedCacheAdapter', () => {
  it('treats keys that differ only in outer whitespace as the same entry', async () => {
    const cache = new NormalizedCacheAdapter<string>();

    await cache.set('  What is the capital of France?  ', 'Paris', 60);

    expect(await cache.get('What is the capital of France?')).toEqual({
      hit: true,
      value: 'Paris',
    });
    expect(await cache.get('\n\tWhat is the capital of France?\n')).toEqual({
      hit: true,
      value: 'Paris',
    });
  });

  it('resolveKey returns the normalized key', async () => {
    const cache = new NormalizedCacheAdapter<string>();
    expect(await cache.resolveKey?.('  Hello,  World!  ')).toBe('Hello,  World!');
  });

  it('deletes through to the wrapped adapter using the normalized key', async () => {
    const cache = new NormalizedCacheAdapter<string>();

    await cache.set('Hello World', 'v', 60);
    await cache.delete('  Hello World  ');

    expect(await cache.get('Hello World')).toEqual({ hit: false, value: null });
  });

  it('wraps a custom inner adapter instead of the default InMemoryCacheAdapter', async () => {
    const inner = new InMemoryCacheAdapter<string>();
    const setSpy = vi.spyOn(inner, 'set');
    const cache = new NormalizedCacheAdapter<string>(inner);

    await cache.set(' Hello World ', 'v', 60);

    expect(setSpy).toHaveBeenCalledWith('Hello World', 'v', 60);
  });

  it('never gives prompts that differ in an operator the same entry', async () => {
    const cache = new NormalizedCacheAdapter<string>();

    await cache.set('What is 2+2?', '4', 60);

    expect(await cache.get('What is 2-2?')).toEqual({ hit: false, value: null });
    expect(await cache.get('What is 2*2?')).toEqual({ hit: false, value: null });
    expect(await cache.resolveKey?.('2+2')).not.toBe(await cache.resolveKey?.('2-2'));
  });

  it('keeps case, punctuation, and inner whitespace in the key', async () => {
    const cache = new NormalizedCacheAdapter<string>();

    expect(await cache.resolveKey?.('Polish')).not.toBe(await cache.resolveKey?.('polish'));
    expect(await cache.resolveKey?.('done.')).not.toBe(await cache.resolveKey?.('done?'));
    // Indentation is meaningful in code prompts.
    expect(await cache.resolveKey?.('if x:\n  y\nz')).not.toBe(
      await cache.resolveKey?.('if x:\n  y\n  z'),
    );
  });

  it('matches keys that differ only in line ending style or Unicode composition', async () => {
    const cache = new NormalizedCacheAdapter<string>();

    expect(await cache.resolveKey?.('a\r\nb\rc')).toBe('a\nb\nc');
    // "é" precomposed vs "e" plus a combining acute accent.
    expect(await cache.resolveKey?.('caf\u00e9')).toBe(await cache.resolveKey?.('cafe\u0301'));
  });
});

describe('TieredCacheAdapter', () => {
  it('reads from L1 first without touching L2 on an L1 hit', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const l2GetSpy = vi.spyOn(l2, 'get');
    const cache = new TieredCacheAdapter(l1, l2);

    await l1.set('k', 'from-l1', 60);

    expect(await cache.get('k')).toEqual({ hit: true, value: 'from-l1' });
    expect(l2GetSpy).not.toHaveBeenCalled();
  });

  it('falls back to L2 on an L1 miss and backfills L1', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2);

    await l2.set('k', 'from-l2', 60);

    expect(await cache.get('k')).toEqual({ hit: true, value: 'from-l2' });
    // L1 should now be populated so the next read skips L2 entirely
    expect(await l1.get('k')).toEqual({ hit: true, value: 'from-l2' });
  });

  it('returns a miss when neither tier has the key', async () => {
    const cache = new TieredCacheAdapter(new InMemoryCacheAdapter(), new InMemoryCacheAdapter());
    expect(await cache.get('missing')).toEqual({ hit: false, value: null });
  });

  it('writes to both tiers on set', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2);

    await cache.set('k', 'v', 60);

    expect(await l1.get('k')).toEqual({ hit: true, value: 'v' });
    expect(await l2.get('k')).toEqual({ hit: true, value: 'v' });
  });

  it('deletes from both tiers', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2);

    await cache.set('k', 'v', 60);
    await cache.delete('k');

    expect(await l1.get('k')).toEqual({ hit: false, value: null });
    expect(await l2.get('k')).toEqual({ hit: false, value: null });
  });

  it('backfills L1 when L2 has a cached null value', async () => {
    const l1 = new InMemoryCacheAdapter<null>();
    const l2 = new InMemoryCacheAdapter<null>();
    const cache = new TieredCacheAdapter(l1, l2);

    await l2.set('k', null, 60);

    expect(await cache.get('k')).toEqual({ hit: true, value: null });

    expect(await l1.get('k')).toEqual({ hit: true, value: null });
  });

  it('forwards resolveKey to L1 when L1 implements it', async () => {
    const l1 = new NormalizedCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2);

    expect(await cache.resolveKey?.('  Hello,  World!  ')).toBe('Hello,  World!');
  });

  it('falls back to L2 resolveKey when L1 has none', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new NormalizedCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2);

    expect(await cache.resolveKey?.('  Hello,  World!  ')).toBe('Hello,  World!');
  });

  it('returns the key unchanged when neither tier implements resolveKey', async () => {
    const cache = new TieredCacheAdapter(new InMemoryCacheAdapter(), new InMemoryCacheAdapter());
    expect(await cache.resolveKey?.('Some Key')).toBe('Some Key');
  });

  it('prefers L1 resolveKey over L2 when both implement it', async () => {
    const l1: CacheAdapter<string> = {
      get: async () => ({ hit: false, value: null }),
      set: async () => {},
      resolveKey: async () => 'from-l1',
    };
    const l2: CacheAdapter<string> = {
      get: async () => ({ hit: false, value: null }),
      set: async () => {},
      resolveKey: async () => 'from-l2',
    };
    const cache = new TieredCacheAdapter(l1, l2);

    expect(await cache.resolveKey?.('anything')).toBe('from-l1');
  });
});

describe('TieredCacheAdapter expiry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('caps the L1 ttl at the L2 ttl on set, so L1 never outlives L2', async () => {
    vi.useFakeTimers();
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2, 60);

    await cache.set('k', 'v', 10);
    vi.advanceTimersByTime(10_001);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('still uses the shorter l1Ttl when it is below the L2 ttl', async () => {
    vi.useFakeTimers();
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const setSpy = vi.spyOn(l1, 'set');
    const cache = new TieredCacheAdapter(l1, l2, 5);

    await cache.set('k', 'v', 60);

    expect(setSpy).toHaveBeenCalledWith('k', 'v', 5);
  });

  it('caps a promoted L1 entry at the time L2 has left for a key it wrote', async () => {
    vi.useFakeTimers();
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2, 60);

    await cache.set('k', 'v', 100);
    vi.advanceTimersByTime(90_000);
    // L1 expired at 60s, so this read promotes from L2 with 10s left.
    await l1.delete('k');
    expect(await cache.get('k')).toEqual({ hit: true, value: 'v' });

    vi.advanceTimersByTime(10_001);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
    expect(await l1.get('k')).toEqual({ hit: false, value: null });
  });

  it('promotes an entry another process wrote with l1Ttl, since its L2 expiry is unknown', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const setSpy = vi.spyOn(l1, 'set');
    const cache = new TieredCacheAdapter(l1, l2, 30);

    await l2.set('k', 'v', 3600);
    await cache.get('k');

    expect(setSpy).toHaveBeenCalledWith('k', 'v', 30);
  });

  it('forgets a tracked expiry on delete', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const setSpy = vi.spyOn(l1, 'set');
    const cache = new TieredCacheAdapter(l1, l2);

    await cache.set('k', 'v', 5);
    await cache.delete('k');
    await l2.set('k', 'w', 3600);
    await cache.get('k');

    expect(setSpy).toHaveBeenLastCalledWith('k', 'w', 60);
  });

  it('passes a NaN ttl through to both tiers, which then store nothing', async () => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const cache = new TieredCacheAdapter(l1, l2, 60);

    await cache.set('k', 'v', Number.NaN);

    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('stops tracking an expiry once it has passed', async () => {
    vi.useFakeTimers();
    const cache = new TieredCacheAdapter<number>(
      new InMemoryCacheAdapter<number>(),
      new InMemoryCacheAdapter<number>(),
    );

    await cache.set('short', 1, 1);
    vi.advanceTimersByTime(1_001);
    await cache.set('long', 2, 60);

    const tracked = (cache as unknown as { l2ExpiresAt: Map<string, number> }).l2ExpiresAt;
    expect(tracked.has('short')).toBe(false);
    expect(tracked.has('long')).toBe(true);
  });

  it("treats an L2 hit on a key whose tracked write expired as another process's entry", async () => {
    vi.useFakeTimers();
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    const setSpy = vi.spyOn(l1, 'set');
    const cache = new TieredCacheAdapter(l1, l2, 30);

    await cache.set('k', 'mine', 5);
    vi.advanceTimersByTime(6_000);
    // Another process rewrote the key in L2 after this process's write expired.
    await l2.set('k', 'theirs', 3600);

    expect(await cache.get('k')).toEqual({ hit: true, value: 'theirs' });
    expect(setSpy).toHaveBeenLastCalledWith('k', 'theirs', 30);

    const tracked = (cache as unknown as { l2ExpiresAt: Map<string, number> }).l2ExpiresAt;
    expect(tracked.has('k')).toBe(false);
  });

  it('prunes by expiry, not write order, and never lets a stale record remove a newer one', async () => {
    vi.useFakeTimers();
    const noop = { get: async () => ({ hit: false, value: null }), set: async () => {} };
    const cache = new TieredCacheAdapter<number>(noop, noop);
    const tracked = (cache as unknown as { l2ExpiresAt: Map<string, number> }).l2ExpiresAt;

    await cache.set('long', 1, 3600); // written first, expires last
    await cache.set('short', 2, 1);
    await cache.set('rewritten', 3, 1);
    await cache.set('rewritten', 4, 3600); // its old 1s record is now stale

    vi.advanceTimersByTime(1_001);
    await cache.set('trigger', 5, 3600);

    expect(tracked.has('short')).toBe(false);
    expect(tracked.has('long')).toBe(true);
    expect(tracked.has('rewritten')).toBe(true);
  });

  it('prunes exactly the expired records across many mixed ttls, step by step', async () => {
    vi.useFakeTimers();
    const noop = { get: async () => ({ hit: false, value: null }), set: async () => {} };
    const cache = new TieredCacheAdapter<number>(noop, noop);
    const tracked = (cache as unknown as { l2ExpiresAt: Map<string, number> }).l2ExpiresAt;
    const start = Date.now();

    // A fixed, shuffled spread of ttls from 1s to 40s.
    const ttls = Array.from({ length: 40 }, (_, i) => ((i * 17) % 40) + 1);
    for (const [i, ttl] of ttls.entries()) await cache.set(`k${i}`, i, ttl);

    for (const elapsed of [5, 12, 25, 39]) {
      vi.setSystemTime(start + elapsed * 1_000 + 1);
      await cache.set('probe', 0, 3600);

      const expected = ttls.flatMap((ttl, i) => (ttl > elapsed ? [`k${i}`] : []));
      expect([...tracked.keys()].filter((k) => k !== 'probe').sort()).toEqual(expected.sort());
    }
  });

  it('keeps the expiry heap bounded when the same keys are rewritten over and over', async () => {
    const noop = { get: async () => ({ hit: false, value: null }), set: async () => {} };
    const cache = new TieredCacheAdapter<number>(noop, noop);

    for (let i = 0; i < 5_000; i++) await cache.set(`k${i % 10}`, i, 3600);

    const heap = (cache as unknown as { expiryHeap: unknown[] }).expiryHeap;
    expect(heap.length).toBeLessThanOrEqual(2 * 10 + 64 + 1);
  });

  it('bounds the number of tracked expiries', async () => {
    const cache = new TieredCacheAdapter<number>(
      { get: async () => ({ hit: false, value: null }), set: async () => {} },
      { get: async () => ({ hit: false, value: null }), set: async () => {} },
    );

    for (let i = 0; i < 10_050; i++) await cache.set(`k${i}`, i, 3600);

    const tracked = (cache as unknown as { l2ExpiresAt: Map<string, number> }).l2ExpiresAt;
    expect(tracked.size).toBe(10_000);
    expect(tracked.has('k0')).toBe(false);
    expect(tracked.has('k10049')).toBe(true);
  });
});

describe('TieredCacheAdapter, reads that overlap a write or delete', () => {
  /** An adapter whose named operations wait until released. */
  function gated(...slow: Array<'get' | 'set' | 'delete'>) {
    const inner = new InMemoryCacheAdapter<string>();
    const waiting: Array<{ release: () => void; fail: () => void }> = [];
    const wait = (operation: (typeof slow)[number]) =>
      slow.includes(operation)
        ? new Promise<void>((resolve, reject) => {
            waiting.push({ release: resolve, fail: () => reject(new Error('L2 down')) });
          })
        : Promise.resolve();
    const adapter: CacheAdapter<string> = {
      // Reads before it waits, like a reply still on its way back.
      get: async (key) => {
        const read = await inner.get(key);
        await wait('get');
        return read;
      },
      set: async (key, value, ttl) => {
        await wait('set');
        await inner.set(key, value, ttl);
      },
      delete: async (key) => {
        await wait('delete');
        await inner.delete(key);
      },
    };

    return { adapter, inner, waiting };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Reads and writes the cache still tracks. */
  const tracked = (cache: TieredCacheAdapter<string>) => {
    const { reads, writes } = cache as unknown as { reads: Set<unknown>; writes: Set<unknown> };
    return reads.size + writes.size;
  };

  it.each(['delete', 'set'] as const)('does not promote a value read before a %s', async (op) => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = gated('get');
    await l2.inner.set('k', 'old', 60);
    const cache = new TieredCacheAdapter(l1, l2.adapter);

    const reading = cache.get('k');
    await tick();
    await (op === 'delete' ? cache.delete('k') : cache.set('k', 'new', 60));
    l2.waiting[0]!.release();

    await expect(reading).resolves.toEqual({ hit: true, value: 'old' });
    await expect(l1.get('k')).resolves.toMatchObject(
      op === 'delete' ? { hit: false } : { value: 'new' },
    );
    expect(tracked(cache)).toBe(0);
  });

  it.each(['delete', 'set'] as const)('does not promote during a slow %s', async (op) => {
    const l1 = new InMemoryCacheAdapter<string>();
    const l2 = gated(op);
    await l2.inner.set('k', 'old', 60);
    const cache = new TieredCacheAdapter(l1, l2.adapter);

    const writing = op === 'delete' ? cache.delete('k') : cache.set('k', 'new', 60);
    await l1.delete('k');
    await expect(cache.get('k')).resolves.toMatchObject({ value: 'old' });
    l2.waiting[0]!.release();
    await writing;

    await expect(l1.get('k')).resolves.toMatchObject({ hit: false });
    expect(tracked(cache)).toBe(0);
  });

  it('keeps blocking promotion until the other tier settles after one fails', async () => {
    const l1 = gated('set');
    const l2 = gated('set');
    await l2.inner.set('k', 'old', 60);
    const cache = new TieredCacheAdapter(l1.adapter, l2.adapter);

    const writing = cache.set('k', 'new', 60);
    l1.waiting[0]!.fail();
    await expect(writing).rejects.toThrow('L2 down');
    await cache.get('k');
    await expect(l1.inner.get('k')).resolves.toMatchObject({ hit: false });

    l2.waiting[0]!.release();
    await tick();
    expect(tracked(cache)).toBe(0);
    const promoting = cache.get('k');
    await tick();
    l1.waiting[1]!.release();
    await promoting;
    await expect(l1.inner.get('k')).resolves.toMatchObject({ value: 'new' });
  });

  it('removes a promotion that a slow L1 applies after a delete', async () => {
    const l1 = gated('set');
    const l2 = new InMemoryCacheAdapter<string>();
    await l2.set('k', 'old', 60);
    const cache = new TieredCacheAdapter(l1.adapter, l2);

    const reading = cache.get('k');
    await tick();
    await cache.delete('k');
    l1.waiting[0]!.release();
    await reading;

    await expect(cache.get('k')).resolves.toMatchObject({ hit: false });
  });

  it.each([
    ['removes it', false],
    ['still gives the hit when removing it fails too', true],
  ])(
    'after a delete, a promotion that lands and loses its reply: %s',
    async (_label, deleteFails) => {
      const inner = new InMemoryCacheAdapter<string>();
      const l2 = new InMemoryCacheAdapter<string>();
      await l2.set('k', 'old', 60);
      let land!: () => void;
      let deletes = 0;
      const cache = new TieredCacheAdapter<string>(
        {
          get: (key) => inner.get(key),
          set: async (key, value, ttl) => {
            await new Promise<void>((resolve) => (land = resolve));
            await inner.set(key, value, ttl);
            throw new Error('reply lost');
          },
          delete: async (key) => {
            // The first is the caller's own delete, the second the cleanup.
            if (deletes++ > 0 && deleteFails) throw new Error('cleanup failed');
            await inner.delete(key);
          },
        },
        l2,
      );

      const reading = cache.get('k');
      await tick();
      await cache.delete('k');
      land();

      await expect(reading).resolves.toEqual({ hit: true, value: 'old' });
      expect(deletes).toBe(2);
      await expect(inner.get('k')).resolves.toMatchObject({ hit: deleteFails });
      expect(tracked(cache)).toBe(0);
    },
  );

  it('keeps a newer write over a promotion that fails', async () => {
    const inner = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    await l2.set('k', 'old', 60);
    let fail!: () => void;
    let sets = 0;
    const cache = new TieredCacheAdapter<string>(
      {
        get: (key) => inner.get(key),
        // Only the promotion, the first write, is held. It applies late and then fails.
        set: async (key, value, ttl) => {
          if (sets++ === 0) await new Promise<void>((resolve) => (fail = resolve));
          await inner.set(key, value, ttl);
          if (value === 'old') throw new Error('L1 full');
        },
        delete: (key) => inner.delete(key),
      },
      l2,
    );

    const reading = cache.get('k');
    await tick();
    await cache.set('k', 'new', 60);
    fail();

    await expect(reading).resolves.toEqual({ hit: true, value: 'old' });
    await expect(cache.get('k')).resolves.toMatchObject({ value: 'new' });
  });

  it('gives the hit when removing an outdated promotion fails', async () => {
    let land!: () => void;
    const l2 = new InMemoryCacheAdapter<string>();
    await l2.set('k', 'old', 60);
    let deletes = 0;
    const cache = new TieredCacheAdapter<string>(
      {
        get: async () => ({ hit: false, value: null }),
        set: () => new Promise<void>((resolve) => (land = resolve)),
        delete: async () => {
          if (deletes++ > 0) throw new Error('cleanup failed');
        },
      },
      l2,
    );

    const reading = cache.get('k');
    await tick();
    await cache.delete('k');
    land();

    await expect(reading).resolves.toEqual({ hit: true, value: 'old' });
    expect(deletes).toBe(2);
  });

  const brokenGets: Array<[string, () => Promise<never>]> = [
    [
      'throws',
      () => {
        throw new Error('L1 down');
      },
    ],
    ['gives nothing', async () => undefined as never],
  ];

  describe.each(brokenGets)('when the L1 get %s', (_name, get) => {
    const l1 = { get, set: async () => {} };

    it('asks L2', async () => {
      const l2 = new InMemoryCacheAdapter<string>();
      await l2.set('k', 'v', 60);

      await expect(new TieredCacheAdapter<string>(l1, l2).get('k')).resolves.toEqual({
        hit: true,
        value: 'v',
      });
    });

    it(`${_name === 'throws' ? 'leaves' : 'fills'} L1`, async () => {
      const set = vi.fn(async () => {});
      const l2 = new InMemoryCacheAdapter<string>();
      await l2.set('k', 'v', 60);

      await new TieredCacheAdapter<string>({ get, set }, l2).get('k');

      expect(set).toHaveBeenCalledTimes(_name === 'throws' ? 0 : 1);
    });

    it('passes on what a failing L2 gave', async () => {
      const failing = new TieredCacheAdapter<string>(l1, {
        get: async () => {
          throw new Error('L2 down');
        },
        set: async () => {},
      });
      const empty = new TieredCacheAdapter<string>(l1, { get, set: async () => {} });

      await expect(failing.get('k')).rejects.toThrow('L2 down');
      if (_name === 'throws') await expect(empty.get('k')).rejects.toThrow('L1 down');
      else await expect(empty.get('k')).resolves.toBeUndefined();
    });
  });

  it('still writes and deletes while a promotion into L1 never settles', async () => {
    const inner = new InMemoryCacheAdapter<string>();
    const l2 = new InMemoryCacheAdapter<string>();
    await l2.set('k', 'old', 60);
    let promotions = 0;
    const cache = new TieredCacheAdapter<string>(
      {
        get: (key) => inner.get(key),
        // Only the promotion, the first write, hangs.
        set: (key, value, ttl) =>
          promotions++ === 0 ? new Promise<void>(() => {}) : inner.set(key, value, ttl),
        delete: (key) => inner.delete(key),
      },
      l2,
    );

    void cache.get('k');
    await tick();
    await cache.set('k', 'new', 60);
    await expect(cache.get('k')).resolves.toMatchObject({ value: 'new' });
    await cache.delete('k');

    await expect(cache.get('k')).resolves.toMatchObject({ hit: false });
    // Held for the hung read only.
    expect(tracked(cache)).toBe(1);
  });

  it('does not promote over a delete into an L1 that cannot delete', async () => {
    const inner = new InMemoryCacheAdapter<string>();
    const l2 = gated('get');
    await l2.inner.set('k', 'old', 60);
    const cache = new TieredCacheAdapter<string>(
      { get: (key) => inner.get(key), set: (key, value, ttl) => inner.set(key, value, ttl) },
      l2.adapter,
    );

    const reading = cache.get('k');
    await tick();
    await cache.delete('k');
    l2.waiting[0]!.release();
    await reading;

    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
  });

  it('forgets a key whose L2 read fails', async () => {
    const cache = new TieredCacheAdapter(new InMemoryCacheAdapter<string>(), {
      get: async () => {
        throw new Error('L2 down');
      },
      set: async () => {},
    });

    await expect(cache.get('k')).rejects.toThrow('L2 down');
    expect(tracked(cache)).toBe(0);
  });

  describe('keys a tier treats as the same', () => {
    const normalized = () => {
      const l2 = gated('get');
      const l1 = new NormalizedCacheAdapter<string>();
      return { l1, l2, cache: new TieredCacheAdapter(l1, new NormalizedCacheAdapter(l2.adapter)) };
    };

    it.each(['delete', 'set'] as const)(
      'does not promote over a %s made with a differently formatted key',
      async (op) => {
        const { l1, l2, cache } = normalized();
        await l2.inner.set('k', 'old', 60);

        const reading = cache.get(' k ');
        await tick();
        await (op === 'delete' ? cache.delete('k') : cache.set('k', 'new', 60));
        l2.waiting[0]!.release();

        await expect(reading).resolves.toEqual({ hit: true, value: 'old' });
        await expect(l1.get('k')).resolves.toMatchObject(
          op === 'delete' ? { hit: false } : { value: 'new' },
        );
        expect(tracked(cache)).toBe(0);
      },
    );

    it('does not promote a value read during a delete made with another format', async () => {
      const l1 = new NormalizedCacheAdapter<string>();
      const l2 = gated('delete');
      await l2.inner.set('k', 'old', 60);
      const cache = new TieredCacheAdapter(l1, new NormalizedCacheAdapter(l2.adapter));

      const deleting = cache.delete('k');
      await expect(cache.get(' k ')).resolves.toMatchObject({ value: 'old' });
      await expect(l1.get('k')).resolves.toMatchObject({ hit: false });

      l2.waiting[0]!.release();
      await deleting;
      expect(tracked(cache)).toBe(0);
    });

    it.each(['normalizing', 'exact'])(
      'still promotes over a write for a different key with %s tiers',
      async (tiers) => {
        const l1 =
          tiers === 'exact'
            ? new InMemoryCacheAdapter<string>()
            : new NormalizedCacheAdapter<string>();
        const l2 = gated('get');
        await l2.inner.set('k', 'old', 60);
        const cache = new TieredCacheAdapter(l1, l2.adapter);

        const reading = cache.get('k');
        await tick();
        await cache.delete('other');
        l2.waiting[0]!.release();
        await reading;

        await expect(l1.get('k')).resolves.toMatchObject({ value: 'old' });
      },
    );

    it.each([
      ['rejects', () => Promise.reject(new Error('resolver down'))],
      ['never settles', () => new Promise<string>(() => {})],
    ])('deletes, and skips the promotion, when resolveKey %s', async (_, resolveKey) => {
      const l1 = new InMemoryCacheAdapter<string>();
      const l2 = gated('get');
      await l2.inner.set('k', 'old', 60);
      const cache = new TieredCacheAdapter<string>(
        {
          resolveKey,
          get: (key) => l1.get(key),
          set: (key, value, ttl) => l1.set(key, value, ttl),
        },
        l2.adapter,
      );

      const reading = cache.get('k');
      await tick();
      await cache.delete(' k ');
      l2.waiting[0]!.release();

      await expect(reading).resolves.toMatchObject({ value: 'old' });
      await expect(l1.get('k')).resolves.toMatchObject({ hit: false });
      expect(tracked(cache)).toBe(0);
    });

    it('does not call resolveKey when nothing overlaps', async () => {
      const inner = new NormalizedCacheAdapter<string>();
      const resolveKey = vi.spyOn(inner, 'resolveKey');
      const cache = new TieredCacheAdapter(inner, new InMemoryCacheAdapter<string>());

      await cache.set('k', 'v', 60);
      await cache.get('missing');
      await cache.delete('k');

      expect(resolveKey).not.toHaveBeenCalled();
    });
  });
});

describe('NormalizedCacheAdapter over an adapter with its own resolveKey', () => {
  it('remembers a bounded number of resolved keys, dropping the oldest', async () => {
    const inner = Object.assign(new InMemoryCacheAdapter<string>(), {
      resolveKey: async (key: string) => ` ${key} `,
    });
    const get = vi.spyOn(inner, 'get');
    const cache = new NormalizedCacheAdapter<string>(inner);

    for (let i = 0; i < 10_000; i++) await cache.resolveKey(`k${i}`);
    // Resolved again, so it is no longer the oldest.
    await cache.resolveKey('k0');
    await cache.resolveKey('one more');
    for (const key of [' k0 ', ' k1 ', ' one more ']) await cache.get(key);

    expect(get.mock.calls.flat()).toEqual([' k0 ', 'k1', ' one more ']);
  });

  const lowercasing = () => {
    const inner = new InMemoryCacheAdapter<string>();
    return Object.assign(inner, { resolveKey: async (key: string) => key.toLowerCase() });
  };

  it.each([
    ['alone', () => new NormalizedCacheAdapter<string>(lowercasing())],
    [
      'around a tiered pair',
      () =>
        new NormalizedCacheAdapter<string>(
          new TieredCacheAdapter(lowercasing(), new InMemoryCacheAdapter<string>()),
        ),
    ],
    [
      'inside a tiered pair',
      () =>
        new TieredCacheAdapter<string>(
          new NormalizedCacheAdapter(lowercasing()),
          new InMemoryCacheAdapter<string>(),
        ),
    ],
  ])('matches by both rules %s', async (_name, build) => {
    const cache = build();

    const key = await cache.resolveKey!(' Hello\r\n');
    expect(key).toBe('hello');
    await expect(cache.resolveKey!(key)).resolves.toBe(key);
    await cache.set(key, 'v', 60);
    await expect(cache.get(await cache.resolveKey!('HELLO '))).resolves.toMatchObject({
      value: 'v',
    });
  });
});
