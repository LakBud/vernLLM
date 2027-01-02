import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  InMemoryCacheAdapter,
  NormalizedCacheAdapter,
  type CacheAdapter,
  type CallMeta,
  type LLMClient,
  type StreamCallResult,
  type VernLLMEvent,
  type VernLLMMiddleware,
} from '../../src/types/index.js';
import { VernLLM } from '../../src/vernLLM.js';
import {
  createMockClient,
  createMockStreamingClient,
  drain,
  jsonResponse,
  textResponse,
} from '../helpers.js';

import type { Logger } from '../../src/logger.js';

describe('cachedCall workflow integration', () => {
  it('does not call underlying LLM after cache hit', async () => {
    const { client, create } = createMockClient([jsonResponse({ ok: true })]);

    const llm = new VernLLM({
      client,
      model: 'test',
    });

    const callParams = {
      cacheKey: 'abc',
      ttl: 100,
      call: { systemPrompt: 'sys', userContent: 'hi' },
    };

    const first = await llm.cachedCall(callParams);
    const second = await llm.cachedCall(callParams);

    expect(first).toEqual(second);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('allows deleting a cached entry so the next call recomputes', async () => {
    const { client, create } = createMockClient([
      jsonResponse({ ok: true }),
      jsonResponse({ ok: false }),
    ]);

    const llm = new VernLLM({
      client,
      model: 'test',
    });

    const callParams = {
      cacheKey: 'abc',
      ttl: 100,
      call: { jsonMode: true, systemPrompt: 'sys', userContent: 'hi' },
    };

    const first = await llm.cachedCall(callParams);

    await llm.deleteCache('abc');

    const second = await llm.cachedCall(callParams);

    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: false });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not fail when cache adapter does not implement delete', async () => {
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(async () => {}),
    };

    const llm = new VernLLM({
      client: createMockClient([]).client,
      model: 'm',
      cache,
    });

    await expect(llm.deleteCache('k1')).resolves.toBeUndefined();
  });

  describe('call context', () => {
    it('does not change the cache key, so a different context still hits the same entry', async () => {
      const { client, create } = createMockClient([jsonResponse({ ok: true })]);
      const llm = new VernLLM({ client, model: 'test', logger: 'silent' });
      const params = (context: { tenantId: string }) => ({
        cacheKey: 'abc',
        ttl: 100,
        call: { systemPrompt: 'sys', userContent: 'hi', context },
      });

      const first = await llm.cachedCall(params({ tenantId: 'A' }));
      const second = await llm.cachedCall(params({ tenantId: 'B' }));

      expect(second).toEqual(first);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("gives each caller's own middleware its own context on a hit, a miss and a join", async () => {
      const { client } = createMockClient([
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return jsonResponse({ ok: true });
        },
      ]);
      const seen: Record<string, unknown> = {};
      const events: VernLLMEvent[] = [];

      const llm = new VernLLM({
        client,
        model: 'test',
        logger: 'silent',
        onEvent: (event) => void events.push(event),
        middleware: [
          {
            name: 'reader',
            wrap: async (_request, next, ctx) => {
              seen[ctx.requestId] = ctx.context;
              return next();
            },
          },
        ],
      });
      const call = (requestId: string, tenantId: string) =>
        llm.cachedCall({
          cacheKey: 'shared',
          ttl: 100,
          call: { userContent: 'hi', requestId, context: { tenantId } },
        });

      // Concurrent: the first is the miss that runs the request, the second joins it.
      await Promise.all([call('leader', 'A'), call('follower', 'B')]);
      // Later: a plain hit.
      await call('hit', 'C');

      expect(seen).toEqual({
        leader: { tenantId: 'A' },
        follower: { tenantId: 'B' },
        hit: { tenantId: 'C' },
      });

      // The shared request ran once, for the leader, so its events carry the leader's context
      // and the follower's is never used for them.
      const sharedEvents = events.filter((event) => event.kind === 'usage');
      expect(
        sharedEvents.every((event) => JSON.stringify(event.context) === '{"tenantId":"A"}'),
      ).toBe(true);
      expect(events.some((event) => JSON.stringify(event.context ?? '').includes('"B"'))).toBe(
        false,
      );
    });

    it('rejects an invalid context without leaving the cache key claimed, so the next call still runs', async () => {
      const { client, create } = createMockClient([jsonResponse({ ok: true })]);
      const llm = new VernLLM({ client, model: 'test', logger: 'silent' });
      const params = (context: unknown) => ({
        cacheKey: 'abc',
        ttl: 100,
        call: { jsonMode: true, userContent: 'hi', context: context as never },
      });

      await expect(llm.cachedCall(params([1]))).rejects.toMatchObject({
        code: 'invalid_context',
      });
      await expect(llm.cachedCall(params({ tenantId: 'A' }))).resolves.toEqual({
        ok: true,
      });

      expect(create).toHaveBeenCalledTimes(1);
    });
  });
});

const never = <T>() => new Promise<T>(() => {});
const miss = async () => ({ hit: false, value: null });
const params = (extra: { deadlineMs?: number; stream?: boolean } = {}) => ({
  cacheKey: 'k',
  ttl: 60,
  call: { userContent: 'hi', ...extra },
});

function build(cache: CacheAdapter, logger: Logger | 'silent' = 'silent') {
  const { client, create } = createMockClient([textResponse('first'), textResponse('second')]);
  return { llm: new VernLLM({ client, model: 'test', cache, logger }), create };
}

const streaming = (delta: string) =>
  createMockStreamingClient([[{ type: 'text-delta', delta }]]).client;

describe('cachedCall with a slow or dead cache read', () => {
  const dead: Array<[string, CacheAdapter]> = [
    ['get', { get: () => never(), set: async () => {} }],
    ['resolveKey', { get: miss, set: async () => {}, resolveKey: () => never() }],
  ];

  describe.each(dead)('%s never settles', (_name, cache) => {
    it('ends at the deadline', async () => {
      const { llm, create } = build(cache);

      await expect(llm.cachedCall(params({ deadlineMs: 20 }))).rejects.toMatchObject({
        type: 'aborted',
        code: 'deadline_exceeded',
      });
      expect(create).not.toHaveBeenCalled();
    });

    it("ends on the caller's signal, for a stream too, reserving nothing", async () => {
      const { llm, create } = build(cache);
      const controller = new AbortController();
      const reserveUsage = vi.fn();
      const plain = llm.cachedCall({
        ...params(),
        signal: controller.signal,
        reserveUsage,
      });
      const streamed = llm.cachedCall({
        cacheKey: 'k',
        ttl: 60,
        reserveUsage,
        call: { userContent: 'hi', stream: true, signal: controller.signal },
      });

      setTimeout(() => controller.abort(), 10);

      await expect(plain).rejects.toMatchObject({ type: 'aborted' });
      await expect(streamed).rejects.toMatchObject({ type: 'aborted' });
      expect(reserveUsage).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });
  });

  it('lets one caller leave a slow read without ending it for another', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { llm, create } = build({
      get: () => gate.then(miss),
      set: async () => {},
    });
    const controller = new AbortController();

    const leaver = llm.cachedCall({ ...params(), signal: controller.signal });
    const stayer = llm.cachedCall(params());
    controller.abort();
    await expect(leaver).rejects.toMatchObject({ type: 'aborted' });
    release();

    await expect(stayer).resolves.toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('looks the key up once, so a rerun never waits on resolveKey', async () => {
    let lookups = 0;
    const cache: CacheAdapter = {
      get: miss,
      set: async () => {},
      resolveKey: (key) => (++lookups > 1 ? never() : Promise.resolve(key)),
    };

    for (const stream of [false, true]) {
      lookups = 0;
      const { client } = createMockClient([textResponse('first')]);
      const llm = new VernLLM({
        client: stream ? streaming('first') : client,
        model: 'test',
        cache,
        logger: 'silent',
        middleware: [
          {
            name: 'again',
            reruns: true,
            wrap: async (_request, next) => {
              await next();
              return next.again!();
            },
          },
        ],
      });

      const result = await llm.cachedCall(params({ deadlineMs: 50, stream }));

      if (typeof result === 'string') expect(result).toBe('first');
      else await expect(result.finalResult).resolves.toBe('first');
      expect(lookups).toBe(1);
    }
  });

  it('rejects a hit for a caller that had already left', async () => {
    const { llm } = build({
      get: async () => ({ hit: true, value: 'stored' }),
      set: async () => {},
    });

    await expect(
      llm.cachedCall({ ...params(), signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ type: 'aborted' });
  });
});

describe('cachedCall does not wait for a cache write', () => {
  const hung = (): CacheAdapter => ({
    get: miss,
    set: () => never(),
    delete: async () => {},
  });

  it('returns the answer while the write hangs', async () => {
    const { llm } = build(hung());

    await expect(llm.cachedCall(params())).resolves.toBe('first');
  });

  it('resolves finalResult while the write hangs, on a miss and on a rerun', async () => {
    const llm = new VernLLM({
      client: streaming('streamed'),
      model: 'test',
      cache: hung(),
      logger: 'silent',
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next, ctx) => {
            const first = await next();
            return ctx.context?.again ? next.again!() : first;
          },
        },
      ],
    });

    for (const again of [false, true]) {
      const { chunks, finalResult } = await llm.cachedCall({
        cacheKey: `k${again}`,
        ttl: 60,
        call: { userContent: 'hi', stream: true, context: { again } },
      });
      for await (const _chunk of chunks);

      await expect(finalResult).resolves.toBe('streamed');
    }
  });

  it('serves the answer to the next caller as a hit while the write is in flight', async () => {
    const { llm, create } = build(hung());
    const reserveUsage = vi.fn();
    await llm.cachedCall(params());

    await expect(llm.cachedCall({ ...params(), reserveUsage })).resolves.toBe('first');
    const { chunks, finalResult } = await llm.cachedCall({
      cacheKey: 'k',
      ttl: 60,
      call: { userContent: 'hi', stream: true },
    });

    await expect(finalResult).resolves.toBe('first');
    for await (const chunk of chunks) {
      expect(chunk).toEqual({ type: 'text-delta', delta: 'first' });
    }
    expect(reserveUsage).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not serve it past its ttl to a slow read that missed, once written', async () => {
    vi.useFakeTimers();
    try {
      let answer!: () => void;
      let reads = 0;
      const { llm, create } = build({
        get: () =>
          ++reads === 1 ? miss() : new Promise((resolve) => (answer = () => resolve(miss()))),
        set: () => new Promise<void>((resolve) => setTimeout(resolve, 100)),
      });
      await llm.cachedCall({ ...params(), ttl: 1 });

      const second = llm.cachedCall({ ...params(), ttl: 1 });
      await vi.advanceTimersByTimeAsync(1_000);
      answer();

      await expect(second).resolves.toBe('second');
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves it over an older answer the cache still has', async () => {
    let stored = false;
    const { llm, create } = build({
      ...hung(),
      get: async () => ({ hit: stored, value: stored ? 'older' : null }),
    });
    await llm.cachedCall(params());
    stored = true;

    await expect(llm.cachedCall(params())).resolves.toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('serves it to a read that began before the write landed and missed', async () => {
    let written!: () => void;
    let answer!: () => void;
    let reads = 0;
    const { llm, create } = build({
      get: () =>
        ++reads === 1 ? miss() : new Promise((resolve) => (answer = () => resolve(miss()))),
      set: () => new Promise<void>((resolve) => (written = resolve)),
    });
    await llm.cachedCall(params());

    const second = llm.cachedCall(params());
    await vi.waitFor(() => expect(reads).toBe(2));
    written();
    await new Promise((resolve) => setTimeout(resolve, 0));
    answer();

    await expect(second).resolves.toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('write boom'))],
    [
      'throws',
      () => {
        throw new Error('write boom');
      },
    ],
  ])('logs a write that %s and calls the provider again', async (_name, set) => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { llm, create } = build({ get: miss, set }, logger);

    await llm.cachedCall(params());
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(llm.cachedCall(params())).resolves.toBe('second');
    expect(logger.warn).toHaveBeenCalledWith('[VernLLM] cache write failed: write boom');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['after 5 seconds', 60, 5_000],
    ['at its ttl when that is sooner', 2, 2_000],
    ['at once with a ttl of 0', 0, 0],
  ])('stops serving the answer of a hung write %s', async (_name, ttl, heldMs) => {
    vi.useFakeTimers();
    try {
      const { llm, create } = build(hung());
      const call = () => llm.cachedCall({ ...params(), ttl });
      await call();

      if (heldMs) {
        await vi.advanceTimersByTimeAsync(heldMs - 1);
        await expect(call()).resolves.toBe('first');
        await vi.advanceTimersByTimeAsync(1);
      }

      await expect(call()).resolves.toBe('second');
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deleteCache drops the answer and deletes after the write lands', async () => {
    const inner = new InMemoryCacheAdapter();
    let land!: () => void;
    const gate = new Promise<void>((resolve) => (land = resolve));
    const { llm, create } = build({
      get: (key) => inner.get(key),
      // Only the first write is slow. The next is applied as soon as it is issued.
      set: (key, value, ttl) =>
        value === 'first'
          ? gate.then(() => inner.set(key, value, ttl))
          : inner.set(key, value, ttl),
      delete: (key) => inner.delete(key),
    });
    await llm.cachedCall(params());

    const deleted = llm.deleteCache('k');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const duringDelete = llm.cachedCall(params());
    await expect(duringDelete).resolves.toBe('second');
    land();
    await deleted;

    // The answer made after the delete stays, although its write was queued behind the old one.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await inner.get('k')).value).toBe('second');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('deleteCache logs a resolveKey that fails, and deletes nothing', async () => {
    const remove = vi.fn(async () => {});
    const warn = vi.fn();
    const resolveKey = () => Promise.reject(new Error('embed down'));
    const { llm } = build(
      { ...hung(), delete: remove, resolveKey },
      { debug: vi.fn(), warn, error: vi.fn() },
    );

    await expect(llm.deleteCache('k')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[VernLLM] cache resolveKey failed, the entry was not deleted',
    );
    expect(remove).not.toHaveBeenCalled();
  });

  it('deleteCache does not wait on a hung write forever', async () => {
    vi.useFakeTimers();
    try {
      const cache = hung();
      const remove = vi.spyOn(cache, 'delete' as never);
      const { llm } = build(cache);
      await llm.cachedCall(params());

      const deleted = llm.deleteCache('k');
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(deleted).resolves.toBeUndefined();
      expect(remove).toHaveBeenCalledWith('k');
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes a rerun answer after the one it replaces', async () => {
    const written: unknown[] = [];
    let land!: () => void;
    const { client } = createMockClient([textResponse('first'), textResponse('second')]);
    const llm = new VernLLM({
      client,
      model: 'test',
      cache: {
        get: miss,
        set: async (_key, value) => {
          if (value === 'first') {
            await new Promise<void>((resolve) => (land = resolve));
          }
          written.push(value);
        },
      },
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next) => {
            await next();
            return next.again!();
          },
        },
      ],
    });

    await expect(llm.cachedCall(params())).resolves.toBe('second');
    expect(written).toEqual([]);
    land();

    await vi.waitFor(() => expect(written).toEqual(['first', 'second']));
  });
});

describe('cachedCall storing an answer around a deleteCache', () => {
  /** An adapter that cannot delete, still writing 'first' while the rerun's 'second' is queued. */
  async function queuedAnswer() {
    const { cache, writes } = manualStore();
    const { client, create } = createMockClient([
      textResponse('first'),
      textResponse('second'),
      textResponse('third'),
    ]);
    const llm = new VernLLM({
      client,
      model: 'test',
      cache: { get: cache.get, set: cache.set },
      logger: 'silent',
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next, ctx) => {
            const answer = await next();
            return ctx.context?.again ? next.again!() : answer;
          },
        },
      ],
    });
    await expect(
      llm.cachedCall({ ...params(), call: { userContent: 'hi', context: { again: true } } }),
    ).resolves.toBe('second');
    expect(writes.map((write) => write.value)).toEqual(['first']);
    return { llm, create, writes };
  }

  it('never stores a queued answer, even when the adapter cannot delete', async () => {
    const { llm, writes } = await queuedAnswer();

    await llm.deleteCache('k');
    await writes[0]!.land();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writes).toHaveLength(1);
  });

  it('starts fresh after dropping a queued answer, and still writes in order', async () => {
    const { llm, create, writes } = await queuedAnswer();

    await llm.deleteCache('k');

    await expect(llm.cachedCall(params())).resolves.toBe('third');
    expect(create).toHaveBeenCalledTimes(3);
    // The new answer still waits its turn, so the first can't land on top of it.
    expect(writes).toHaveLength(1);
    await writes[0]!.land();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.value).toBe('third');
  });

  it('still serves an answer already handed to an adapter that cannot delete', async () => {
    const { cache } = manualStore();
    const { llm, create } = build({ get: cache.get, set: cache.set });
    await llm.cachedCall(params());

    await llm.deleteCache('k');

    await expect(llm.cachedCall(params())).resolves.toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
  });

  /** An adapter whose deletes take effect only when told to. */
  function slowDelete() {
    const inner = new InMemoryCacheAdapter();
    const deletes: Array<() => Promise<void>> = [];
    const cache: CacheAdapter = {
      get: (key) => inner.get(key),
      set: (key, value, ttl) => inner.set(key, value, ttl),
      delete: (key) =>
        new Promise<void>((resolve) =>
          deletes.push(async () => {
            await inner.delete(key);
            resolve();
          }),
        ),
    };
    return { inner, cache, deletes };
  }

  it('stores an answer made during a slow delete once every delete is done', async () => {
    const { inner, cache, deletes } = slowDelete();
    const { llm, create } = build(cache);
    const deleted = Promise.all([llm.deleteCache('k'), llm.deleteCache('k')]);
    await vi.waitFor(() => expect(deletes).toHaveLength(2));

    await expect(llm.cachedCall(params())).resolves.toBe('first');
    // Served while it waits, but not stored where the delete would erase it.
    await expect(llm.cachedCall(params())).resolves.toBe('first');
    await deletes[0]!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
    await deletes[1]!();
    await deleted;

    await vi.waitFor(async () => expect((await inner.get('k')).value).toBe('first'));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('drops an answer waiting for a slow delete when the key is deleted again', async () => {
    const { inner, cache, deletes } = slowDelete();
    const { llm } = build(cache);
    const first = llm.deleteCache('k');
    await vi.waitFor(() => expect(deletes).toHaveLength(1));
    await llm.cachedCall(params());

    const second = llm.deleteCache('k');
    await deletes[0]!();
    await vi.waitFor(() => expect(deletes).toHaveLength(2));
    await deletes[1]!();
    await Promise.all([first, second]);

    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
    await expect(llm.cachedCall(params())).resolves.toBe('second');
  });

  it('stops waiting for a delete that hangs after 5 seconds', async () => {
    vi.useFakeTimers();
    try {
      const { inner, cache } = slowDelete();
      const { llm } = build(cache);
      void llm.deleteCache('k');
      await llm.cachedCall(params());

      await vi.advanceTimersByTimeAsync(4_999);
      await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
      await vi.advanceTimersByTimeAsync(1);
      await expect(inner.get('k')).resolves.toMatchObject({ value: 'first' });
    } finally {
      vi.useRealTimers();
    }
  });

  describe('when a delete finishes after it is no longer waited on', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** Stores 'first' past a delete that still runs, 10 seconds after the delete began. */
    async function storedPastDelete(ttl = 60, extra: Partial<CacheAdapter> = {}) {
      const store = slowDelete();
      const { llm, create } = build({ ...store.cache, ...extra });
      const call = () => llm.cachedCall({ ...params(), ttl });
      void llm.deleteCache('k');
      await vi.advanceTimersByTimeAsync(0);
      await call();
      await vi.advanceTimersByTimeAsync(10_000);
      return { ...store, llm, create, call };
    }

    it('keeps the replacement, for no longer than its own ttl', async () => {
      const { inner, deletes, create, call } = await storedPastDelete();
      await expect(inner.get('k')).resolves.toMatchObject({ value: 'first' });

      await deletes[0]!();
      await vi.advanceTimersByTimeAsync(0);

      await expect(inner.get('k')).resolves.toMatchObject({ value: 'first' });
      await expect(call()).resolves.toBe('first');
      expect(create).toHaveBeenCalledTimes(1);

      // Written 5 seconds in, so its minute is over 65 seconds in.
      await vi.advanceTimersByTimeAsync(55_000);
      await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
    });

    it('serves the replacement once erased, before the delete has answered', async () => {
      const { inner, create, call } = await storedPastDelete();
      await inner.delete('k');

      await expect(call()).resolves.toBe('first');
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('serves it to a read that saw it erased and returns once it is stored again', async () => {
      let answerRead: (() => void) | undefined;
      let slow = false;
      const inner = new InMemoryCacheAdapter();
      const { deletes, create, call } = await storedPastDelete(60, {
        set: (key, value, ttl) => inner.set(key, value, ttl),
        get: async (key) => {
          if (!slow) return inner.get(key);
          await new Promise<void>((resolve) => (answerRead = resolve));
          return { hit: false, value: null };
        },
      });
      slow = true;
      const reading = call();
      await vi.advanceTimersByTimeAsync(0);
      await deletes[0]!();
      await vi.advanceTimersByTimeAsync(6_000);
      answerRead!();

      await expect(reading).resolves.toBe('first');
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('keeps the replacement through two late deletes', async () => {
      const { inner, cache, deletes } = slowDelete();
      const { llm, create } = build(cache);
      void llm.deleteCache('k');
      void llm.deleteCache('k');
      await vi.advanceTimersByTimeAsync(0);
      await llm.cachedCall(params());
      await vi.advanceTimersByTimeAsync(10_000);

      for (const finish of deletes) {
        await finish();
        await vi.advanceTimersByTimeAsync(0);
        await expect(inner.get('k')).resolves.toMatchObject({ value: 'first' });
      }
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('does not bring the replacement back once the key is deleted again', async () => {
      const { inner, deletes, llm, call } = await storedPastDelete();
      const second = llm.deleteCache('k');
      await vi.advanceTimersByTimeAsync(0);
      await deletes[1]!();
      await second;
      await deletes[0]!();
      await vi.advanceTimersByTimeAsync(0);

      await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
      await expect(call()).resolves.toBe('second');
    });

    it('does not serve the replacement to a read that the key was deleted during', async () => {
      let answerRead: (() => void) | undefined;
      let slow = false;
      const { llm, call } = await storedPastDelete(60, {
        get: async () => {
          if (slow) await new Promise<void>((resolve) => (answerRead = resolve));
          return { hit: false, value: null };
        },
      });
      slow = true;
      const reading = call();
      await vi.advanceTimersByTimeAsync(0);
      void llm.deleteCache('k');
      answerRead!();

      await expect(reading).resolves.toBe('second');
    });

    it('does not store a replacement that has expired again', async () => {
      const { inner, deletes } = await storedPastDelete(2);
      const set = vi.spyOn(inner, 'set');
      await deletes[0]!();
      await vi.advanceTimersByTimeAsync(0);

      expect(set).not.toHaveBeenCalled();
    });

    it('does not keep a replacement the cache failed to store', async () => {
      const set = vi.fn(async () => Promise.reject(new Error('down')));
      const { deletes, call } = await storedPastDelete(60, { set });
      await deletes[0]!();
      await vi.advanceTimersByTimeAsync(0);

      expect(set).toHaveBeenCalledTimes(1);
      await expect(call()).resolves.toBe('second');
    });

    it('stores a write that was running once more, and never over a newer one', async () => {
      const { inner, cache, writes } = manualStore();
      const { deletes, cache: deleting } = slowDelete();
      const { client } = createMockClient([textResponse('first'), textResponse('second')]);
      const llm = new VernLLM({
        client,
        model: 'test',
        cache: { ...cache, delete: deleting.delete! },
        logger: 'silent',
      });
      void llm.deleteCache('k');
      await vi.advanceTimersByTimeAsync(0);
      await llm.cachedCall({ ...params(), ttl: 60 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(writes.map((write) => write.value)).toEqual(['first']);

      // Its 5 seconds of being served are over, so this runs the call and queues a newer answer.
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(llm.cachedCall(params())).resolves.toBe('second');
      await deletes[0]!();
      await writes[0]!.land();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes.map((write) => write.value)).toEqual(['first', 'second']);
      await writes[1]!.land();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes).toHaveLength(2);
      await expect(inner.get('k')).resolves.toMatchObject({ value: 'second' });
    });

    it('stores a write again that was still running when the delete finished', async () => {
      const { cache, writes } = manualStore();
      const { deletes } = await storedPastDelete(60, { set: cache.set });
      // The write began 5 seconds in and is no longer waited on 10 seconds in, but still runs.
      await deletes[0]!();
      await vi.advanceTimersByTimeAsync(0);

      expect(writes.map((write) => write.value)).toEqual(['first', 'first']);
    });
  });
});

/** A store whose writes land only when told to, in whatever order the test picks. */
function manualStore() {
  const inner = new InMemoryCacheAdapter();
  const writes: Array<{ value: unknown; land: () => Promise<void> }> = [];
  const cache: CacheAdapter = {
    get: (key) => inner.get(key),
    set: (key, value) =>
      new Promise<void>((resolve) =>
        writes.push({
          value,
          land: async () => {
            await inner.set(key, value, 60);
            resolve();
          },
        }),
      ),
    delete: (key) => inner.delete(key),
  };
  return { inner, cache, writes };
}

describe('cachedCall with a write slower than its ttl', () => {
  it('deleteCache still waits for it', async () => {
    vi.useFakeTimers();
    try {
      const { inner, cache, writes } = manualStore();
      const { llm } = build(cache);
      await llm.cachedCall({ ...params(), ttl: 1 });
      await vi.advanceTimersByTimeAsync(2_000);

      const deleted = llm.deleteCache('k');
      await vi.advanceTimersByTimeAsync(0);
      await writes[0]!.land();
      await deleted;

      expect((await inner.get('k')).hit).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a newer write still waits for it', async () => {
    vi.useFakeTimers();
    try {
      const { cache, writes } = manualStore();
      const { llm } = build(cache);
      const call = () => llm.cachedCall({ ...params(), ttl: 1 });
      await call();
      await vi.advanceTimersByTimeAsync(2_000);

      await expect(call()).resolves.toBe('second');
      expect(writes).toHaveLength(1);
      await writes[0]!.land();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes.map((write) => write.value)).toEqual(['first', 'second']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a queued write its 5 seconds from when it starts, and skips replaced ones', async () => {
    vi.useFakeTimers();
    try {
      const { cache, writes } = manualStore();
      const { client } = createMockClient([
        textResponse('first'),
        textResponse('second'),
        textResponse('third'),
      ]);
      const llm = new VernLLM({ client, model: 'test', cache, logger: 'silent' });
      const call = () => llm.cachedCall({ ...params(), ttl: 1 });
      for (let i = 0; i < 3; i++) {
        await call();
        await vi.advanceTimersByTimeAsync(1_000);
      }

      // The first write is given up on at 5 seconds, then only the newest one starts.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(writes.map((write) => write.value)).toEqual(['first', 'third']);

      // Still waited on 4 seconds after it started.
      await vi.advanceTimersByTimeAsync(4_000);
      let deleted = false;
      const deleting = llm.deleteCache('k').then(() => (deleted = true));
      await vi.advanceTimersByTimeAsync(999);
      expect(deleted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await deleting;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cachedCall with a write that lands after it is no longer waited on', () => {
  /** Runs a call whose write is given up on after 5 seconds but still runs. */
  async function overdue(extra: Partial<CacheAdapter> = {}) {
    const { inner, cache, writes } = manualStore();
    const warn = vi.fn();
    const logger = { debug: vi.fn(), warn, error: vi.fn() };
    const { llm, create } = build({ ...cache, ...extra }, logger);
    await llm.cachedCall(params());
    await vi.advanceTimersByTimeAsync(5_000);
    return { inner, llm, create, writes, warn };
  }

  const land = async (write: { land: () => Promise<void> } | undefined) => {
    await write!.land();
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('keeps the answer when nothing replaced it', async () => {
    const { llm, create, writes } = await overdue();
    await land(writes[0]);

    await expect(llm.cachedCall(params())).resolves.toBe('first');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['after', 0],
    ['before', 5_000],
  ])('does not undo a deleteCache made %s the wait ended', async (_label, waitMs) => {
    const { inner, cache, writes } = manualStore();
    const { llm } = build(cache);
    await llm.cachedCall(params());
    await vi.advanceTimersByTimeAsync(waitMs ? 0 : 5_000);

    const deleted = llm.deleteCache('k');
    await vi.advanceTimersByTimeAsync(waitMs);
    await deleted;
    await land(writes[0]);

    expect((await inner.get('k')).hit).toBe(false);
    await expect(llm.cachedCall(params())).resolves.toBe('second');
  });

  it('does not bring an older answer back over a newer one', async () => {
    const { inner, llm, writes } = await overdue();
    await expect(llm.cachedCall(params())).resolves.toBe('second');
    await land(writes[1]);
    await land(writes[0]);

    expect((await inner.get('k')).value).not.toBe('first');
  });

  /** Replaces the overdue answer with a newer one, then lets the old write land on top of it. */
  const landOnTop = async (llm: VernLLM, writes: ReturnType<typeof manualStore>['writes']) => {
    await expect(llm.cachedCall(params())).resolves.toBe('second');
    await land(writes[1]);
    await land(writes[0]);
  };

  it('never serves the old answer while its removal is still running', async () => {
    let removed!: () => void;
    const { inner, llm, writes } = await overdue({
      delete: (key) =>
        new Promise<void>((resolve) => (removed = () => void inner.delete(key).then(resolve))),
    });
    await landOnTop(llm, writes);
    expect((await inner.get('k')).value).toBe('first');

    await expect(llm.cachedCall(params())).resolves.toBe('second');

    // Removed after all, so the cache is trusted again.
    removed();
    await vi.advanceTimersByTimeAsync(0);
    await inner.set('k', 'stored', 60);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(llm.cachedCall(params())).resolves.toBe('stored');
  });

  it('does not serve an old answer read before its removal and returned after', async () => {
    let answer: (() => void) | undefined;
    let slow = false;
    const { inner, llm, writes } = await overdue({
      get: async (key) => {
        const read = await inner.get(key);
        if (slow) await new Promise<void>((resolve) => (answer = resolve));
        return read;
      },
      delete: (key) =>
        new Promise((resolve) => setTimeout(() => void inner.delete(key).then(resolve), 100)),
    });
    await landOnTop(llm, writes);

    slow = true;
    const reading = llm.cachedCall(params());
    await vi.advanceTimersByTimeAsync(100);
    answer!();

    await expect(reading).resolves.toBe('second');
  });

  it.each<[string, Partial<CacheAdapter>]>([
    ['its removal failed', { delete: () => Promise.reject(new Error('no')) }],
    ['the adapter cannot remove it', { delete: undefined }],
  ])('never serves the old answer when %s, until a new one is stored', async (_label, extra) => {
    const { inner, llm, create, writes } = await overdue(extra);
    await landOnTop(llm, writes);
    expect((await inner.get('k')).value).toBe('first');

    await expect(llm.cachedCall(params())).resolves.toBe('second');
    expect(create).toHaveBeenCalledTimes(3);
    await land(writes[2]);

    await expect(llm.cachedCall(params())).resolves.toBe('second');
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('keeps distrusting the cache when a second old write lands during the first removal', async () => {
    const { inner, cache, writes } = manualStore();
    const confirm: Array<() => void> = [];
    const { client } = createMockClient(
      ['first', 'second', 'third', 'fourth'].map((text) => textResponse(text)),
    );
    const llm = new VernLLM({
      client,
      model: 'test',
      logger: 'silent',
      cache: {
        ...cache,
        // The first removal is applied at once but confirmed late, and the second never gets through.
        delete: async (key) => {
          if (confirm.length === 0) await inner.delete(key);
          await new Promise<void>((resolve) => confirm.push(resolve));
        },
      },
    });
    for (let i = 0; i < 2; i++) {
      await llm.cachedCall(params());
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await expect(llm.cachedCall(params())).resolves.toBe('third');
    await land(writes[2]);

    await land(writes[0]);
    await land(writes[1]);
    confirm[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect((await inner.get('k')).value).toBe('second');

    await expect(llm.cachedCall(params())).resolves.toBe('fourth');
  });

  it('trusts the cache again once an answer it could not remove has expired', async () => {
    const { inner, llm, create, writes } = await overdue({ delete: undefined });
    await landOnTop(llm, writes);
    await vi.advanceTimersByTimeAsync(60_000);
    await inner.set('k', 'stored', 60);

    await expect(llm.cachedCall(params())).resolves.toBe('stored');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('does not trust the cache for a deleted key while its old write still runs', async () => {
    const { inner, llm } = await overdue();
    await llm.deleteCache('k');
    // Applied by the cache, which has not said so yet.
    await inner.set('k', 'first', 60);

    await expect(llm.cachedCall(params())).resolves.toBe('second');
  });

  it('logs a removal that fails', async () => {
    const { llm, writes, warn } = await overdue({ delete: () => Promise.reject(new Error('no')) });
    await llm.deleteCache('k');
    await land(writes[0]);

    expect(warn.mock.calls).toEqual([
      ['[VernLLM] cache delete failed: no'],
      ['[VernLLM] cache delete failed: no'],
    ]);
  });
});

describe('cachedCall serving an answer whose write is pending', () => {
  const items = () => createMockClient([jsonResponse({ items: [1] })]).client;
  const json = { cacheKey: 'k', ttl: 60, call: { userContent: 'hi', jsonMode: true as const } };
  const mutate = (value: unknown) => (value as { items: number[] }).items.push(2);

  it('gives each caller, and the adapter still writing, its own copy', async () => {
    const { cache, writes } = manualStore();
    const llm = new VernLLM({ client: items(), model: 'test', cache, logger: 'silent' });

    const first = await llm.cachedCall(json);
    mutate(first);
    const second = await llm.cachedCall(json);
    expect(second).toEqual({ items: [1] });
    mutate(second);
    await expect(llm.cachedCall(json)).resolves.toEqual({ items: [1] });

    await writes[0]!.land();
    await expect(llm.cachedCall(json)).resolves.toEqual({ items: [1] });
  });

  it('copies before the first caller gets the value of a stream', async () => {
    const { cache } = manualStore();
    const llm = new VernLLM({
      client: streaming('{"items":[1]}'),
      model: 'test',
      cache,
      logger: 'silent',
    });
    const stream = () => llm.cachedCall({ ...json, call: { ...json.call, stream: true } });

    const first = await stream();
    for await (const _chunk of first.chunks);
    mutate(await first.finalResult);

    await expect((await stream()).finalResult).resolves.toEqual({ items: [1] });
  });

  it('queues a copy of the answer, not the object the caller holds', async () => {
    const { cache, writes } = manualStore();
    const { client } = createMockClient([
      jsonResponse({ items: [0] }),
      jsonResponse({ items: [1] }),
    ]);
    const llm = new VernLLM({
      client,
      model: 'test',
      cache,
      logger: 'silent',
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next) => {
            await next();
            return next.again!();
          },
        },
      ],
    });

    mutate(await llm.cachedCall(json));
    await writes[0]!.land();

    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.value).toEqual({ items: [1] });
  });

  it('still writes a queued answer it cannot copy', async () => {
    const { cache, writes } = manualStore();
    const { client } = createMockClient([jsonResponse({}), jsonResponse({})]);
    const llm = new VernLLM({
      client,
      model: 'test',
      cache,
      logger: 'silent',
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next) => {
            await next();
            return next.again!();
          },
        },
      ],
    });

    await llm.cachedCall({
      cacheKey: 'k',
      ttl: 60,
      call: {
        userContent: 'hi',
        jsonMode: true,
        schema: { safeParse: () => ({ success: true as const, data: new Answer() }) },
      },
    });
    await writes[0]!.land();

    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.value).toBeInstanceOf(Answer);
  });

  it('queues a write with a ttl of 0 behind a pending one without serving it', async () => {
    const { cache, writes } = manualStore();
    const { llm, create } = build(cache);
    const call = () => llm.cachedCall({ ...params(), ttl: 0 });

    await call();
    await expect(call()).resolves.toBe('second');
    await writes[0]!.land();

    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(create).toHaveBeenCalledTimes(2);
  });

  class Answer {
    text = 'x';
  }

  it.each<[string, () => unknown]>([
    ['a class instance', () => new Answer()],
    ['a proxy', () => new Proxy({ text: 'x' }, {})],
  ])('does not serve %s, which it cannot copy', async (_label, answer) => {
    const { cache } = manualStore();
    const { client, create } = createMockClient([jsonResponse({}), jsonResponse({})]);
    const llm = new VernLLM({ client, model: 'test', cache, logger: 'silent' });
    const typed = () =>
      llm.cachedCall({
        cacheKey: 'k',
        ttl: 60,
        call: {
          userContent: 'hi',
          jsonMode: true,
          schema: { safeParse: () => ({ success: true as const, data: answer() }) },
        },
      });

    await typed();
    await expect(typed()).resolves.toEqual(answer());
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('copies the answer only once for a write that finishes at once', async () => {
    const clone = vi.spyOn(globalThis, 'structuredClone');
    try {
      const inner = new InMemoryCacheAdapter();
      const llm = new VernLLM({ client: items(), model: 'test', logger: 'silent', cache: inner });

      await llm.cachedCall(json);

      // The one handed to the adapter, and the adapter's own on set.
      expect(clone).toHaveBeenCalledTimes(2);
    } finally {
      clone.mockRestore();
    }
  });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A client whose answers are released one by one, plain or streamed. */
function heldClient() {
  const calls: Array<{ answer: (text: string, finish?: string) => void; fail: () => void }> = [];
  const hold = () =>
    new Promise<{ text: string; finish: string }>((resolve, reject) => {
      calls.push({
        answer: (text, finish = 'stop') => resolve({ text, finish }),
        fail: () => reject(new Error('provider down')),
      });
    });
  const client = {
    chat: {
      completions: {
        create: async () => {
          const { text, finish } = await hold();
          return { choices: [{ message: { content: text }, finish_reason: finish }] };
        },
        createStream: () => {
          const answer = hold();
          return (async function* () {
            const { text, finish } = await answer;
            yield { type: 'text-delta' as const, delta: text };
            yield { type: 'finish' as const, reason: finish };
          })();
        },
      },
    },
  };

  return { client, calls };
}

function held(cache: CacheAdapter = new InMemoryCacheAdapter()) {
  const { client, calls } = heldClient();
  const error = vi.fn();
  const llm = new VernLLM({
    client,
    model: 'test',
    cache,
    maxRetries: 0,
    logger: { debug: vi.fn(), warn: vi.fn(), error },
  });

  return { llm, calls, error };
}

/** `cachedCall` as plain text, whether it streams or not. */
async function ask(
  llm: VernLLM,
  stream: boolean,
  extra: Record<string, unknown> = {},
  call: Record<string, unknown> = {},
): Promise<string> {
  const result = await llm.cachedCall({
    cacheKey: 'k',
    ttl: 60,
    ...extra,
    call: { userContent: 'hi', jsonMode: false, stream, ...call },
  });

  return typeof result === 'string' ? result : ((await result.finalResult) as string);
}

/** Usage hooks that log what they were asked, and can be told to fail the reservation. */
function hooks(name: string, log: string[], overBudget = false) {
  return {
    reserveUsage: async ({ coalesced }: { coalesced: boolean }) => {
      await settle();
      log.push(`${name} reserve ${coalesced ? 'join' : 'full'}`);
      if (overBudget) throw new Error(`${name} over budget`);
    },
    refundUsage: async ({ coalesced }: { coalesced: boolean }) => {
      log.push(`${name} refund ${coalesced ? 'join' : 'full'}`);
    },
  };
}

describe.each([
  ['plain', false],
  ['streamed', true],
])('cachedCall, %s: a first caller over budget', (_name, stream) => {
  const overBudget = { type: 'quota_exceeded' };

  it('fails alone, and the next caller with budget pays for one call', async () => {
    const { llm, calls } = held();
    const log: string[] = [];
    const all = Promise.allSettled([
      ask(llm, stream, hooks('a', log, true)),
      ask(llm, false, hooks('b', log, true)),
      ask(llm, stream, hooks('c', log)),
      ask(llm, stream, hooks('d', log)),
    ]);

    await vi.waitFor(() => expect(log).toHaveLength(4));
    expect(calls).toHaveLength(1);
    calls[0]!.answer('answer');

    expect(await all).toMatchObject([
      { status: 'rejected', reason: overBudget },
      { status: 'rejected', reason: overBudget },
      { status: 'fulfilled', value: 'answer' },
      { status: 'fulfilled', value: 'answer' },
    ]);
    expect(log).toEqual(['a reserve full', 'b reserve full', 'c reserve full', 'd reserve join']);
  });

  it('makes no call when every caller is over budget, and leaves the key free', async () => {
    const { llm, calls } = held();
    const log: string[] = [];

    const all = await Promise.allSettled([
      ask(llm, stream, hooks('a', log, true)),
      ask(llm, stream, hooks('b', log, true)),
    ]);

    expect(all).toMatchObject([
      { reason: { message: 'a over budget' } },
      { reason: { message: 'b over budget' } },
    ]);
    expect(calls).toHaveLength(0);

    const next = ask(llm, stream);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('later');
    await expect(next).resolves.toBe('later');
  });

  it('never reserves for a caller that leaves while it waits for the first one', async () => {
    const { llm, calls } = held();
    const log: string[] = [];
    let admit!: () => void;
    const first = ask(llm, stream, {
      reserveUsage: () => new Promise<void>((resolve) => (admit = resolve)),
    });
    await settle();
    const leaver = new AbortController();
    const second = ask(llm, stream, { ...hooks('b', log), signal: leaver.signal });
    await settle();

    leaver.abort();
    await expect(second).rejects.toMatchObject({ type: 'aborted' });
    expect(log).toEqual([]);

    admit();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('answer');
    await expect(first).resolves.toBe('answer');
  });

  it('hands over before a slow refund of an abort', async () => {
    const { llm, calls } = held();
    const leaver = new AbortController();
    let admit!: () => void;
    const first = ask(llm, stream, {
      signal: leaver.signal,
      reserveUsage: () => new Promise<void>((resolve) => (admit = resolve)),
      refundUsage: () => never<void>(),
    });
    first.catch(() => {});
    await settle();
    const second = ask(llm, stream);
    await settle();

    leaver.abort();
    admit();

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('answer');
    await expect(second).resolves.toBe('answer');
  });

  it('hands over when it leaves while its reservation is pending, and refunds that once made', async () => {
    const { llm, calls } = held();
    const log: string[] = [];
    const leaver = new AbortController();
    let admit!: () => void;
    const first = ask(llm, stream, {
      ...hooks('a', log),
      signal: leaver.signal,
      reserveUsage: () => new Promise<void>((resolve) => (admit = resolve)),
    });
    first.catch(() => {});
    await settle();
    const second = ask(llm, stream, hooks('b', log));
    await settle();

    leaver.abort();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(log).toEqual(['b reserve full']);

    // The call now runs for the other caller, whose reservation covers it.
    admit();
    await expect(first).rejects.toMatchObject({ type: 'aborted' });
    expect(log).toEqual(['b reserve full', 'a refund full']);

    calls[0]!.answer('answer');
    await expect(second).resolves.toBe('answer');
    expect(log).toHaveLength(2);
  });

  it('leaves the key free when it was alone and leaves while its reservation is pending', async () => {
    const { llm, calls } = held();
    const leaver = new AbortController();
    const first = ask(llm, stream, { signal: leaver.signal, reserveUsage: () => never<void>() });
    first.catch(() => {});
    await settle();
    leaver.abort();

    const next = ask(llm, stream);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('answer');
    await expect(next).resolves.toBe('answer');
  });

  // The lead reaches the next caller over a few microtasks, so it can leave at any point of that.
  it.each(Array.from({ length: 12 }, (_, ticks) => ticks))(
    'passes the lead on when the next caller leaves %i microtasks after the hand over',
    async (ticks) => {
      const { llm, calls } = held();
      const log: string[] = [];
      const leaver = new AbortController();
      let refuse!: (error: Error) => void;
      const first = ask(llm, stream, {
        reserveUsage: () => new Promise<void>((_resolve, reject) => (refuse = reject)),
      });
      first.catch(() => {});
      await settle();
      const second = ask(llm, stream, { ...hooks('b', log), signal: leaver.signal });
      second.catch(() => {});
      // Joins after the second, so the second is next in line.
      await settle();
      const third = ask(llm, stream, hooks('c', log));
      await settle();

      refuse(new Error('over budget'));
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      leaver.abort();

      await expect(first).rejects.toMatchObject({ type: 'quota_exceeded' });
      await expect(second).rejects.toMatchObject({ type: 'aborted' });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      calls[0]!.answer('answer');
      await expect(third).resolves.toBe('answer');
      expect(log.filter((line) => line.startsWith('c'))).toEqual(['c reserve full']);
    },
  );

  it.each(Array.from({ length: 12 }, (_, ticks) => ticks))(
    'keeps the call when a waiting caller leaves %i microtasks after the first one is admitted',
    async (ticks) => {
      const { llm, calls } = held();
      const leaver = new AbortController();
      let admit!: () => void;
      const first = ask(llm, stream, {
        reserveUsage: () => new Promise<void>((resolve) => (admit = resolve)),
      });
      await settle();
      const second = ask(llm, stream, { signal: leaver.signal });
      second.catch(() => {});
      await settle();

      admit();
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      leaver.abort();

      await expect(second).rejects.toMatchObject({ type: 'aborted' });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      calls[0]!.answer('answer');
      await expect(first).resolves.toBe('answer');
      expect(calls).toHaveLength(1);
    },
  );
});

describe.each([
  ['plain', false],
  ['streamed', true],
])('cachedCall, %s: the first caller leaves a running call', (_name, stream) => {
  async function twoCallers(refund?: () => Promise<void>) {
    const context = held();
    const log: string[] = [];
    const leaver = new AbortController();
    const mine = hooks('a', log);
    const first = ask(context.llm, stream, {
      ...mine,
      ...(refund && { refundUsage: refund }),
      signal: leaver.signal,
    });
    first.catch(() => {});
    await vi.waitFor(() => expect(context.calls).toHaveLength(1));
    const other = new AbortController();
    const second = ask(context.llm, stream, { ...hooks('b', log), signal: other.signal });
    second.catch(() => {});
    await vi.waitFor(() => expect(log).toHaveLength(2));

    leaver.abort();
    await expect(first).rejects.toMatchObject({ type: 'aborted' });

    return { ...context, log, second, other };
  }

  const refunds = (log: string[]) => log.filter((line) => line.includes('refund'));

  it('keeps its spend when the call answers for another caller', async () => {
    const { calls, log, second } = await twoCallers();
    calls[0]!.answer('answer');

    await expect(second).resolves.toBe('answer');
    await settle();
    expect(refunds(log)).toEqual([]);
  });

  it('is refunded once when the call fails', async () => {
    const { calls, log, second } = await twoCallers();
    expect(refunds(log)).toEqual([]);
    calls[0]!.fail();

    await expect(second).rejects.toMatchObject({ type: 'unknown' });
    await settle();
    expect(refunds(log).sort()).toEqual(['a refund full', 'b refund join']);
  });

  it('is refunded once when everyone else leaves too', async () => {
    const { log, second, other } = await twoCallers();
    other.abort();

    await expect(second).rejects.toMatchObject({ type: 'aborted' });
    await settle();
    expect(refunds(log).sort()).toEqual(['a refund full', 'b refund join']);
  });

  it.each<[string, () => Promise<void>]>([
    ['rejects', () => Promise.reject(new Error('ledger down'))],
    [
      'throws',
      () => {
        throw new Error('ledger down');
      },
    ],
  ])('logs a late refund that %s', async (_label, refund) => {
    const spy = vi.fn(refund);
    const { calls, error, second } = await twoCallers(spy);
    calls[0]!.fail();

    await expect(second).rejects.toMatchObject({ type: 'unknown' });
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      '[VernLLM] refundUsage failed after the shared call',
      expect.anything(),
    );
  });
});

describe('cachedCall, a stream the first caller breaks out of', () => {
  it('keeps its spend when another caller gets the answer', async () => {
    const log: string[] = [];
    const llm = new VernLLM({
      client: createMockStreamingClient([
        () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'text-delta' as const, delta: 'a' };
            await settle();
            await settle();
            yield { type: 'text-delta' as const, delta: 'b' };
          },
        }),
      ]).client,
      model: 'test',
      logger: 'silent',
    });
    const call = { userContent: 'hi', jsonMode: false, stream: true as const };
    const first = await llm.cachedCall({ cacheKey: 'k', ttl: 60, ...hooks('a', log), call });
    const second = await llm.cachedCall({ cacheKey: 'k', ttl: 60, call });

    for await (const chunk of first.chunks) {
      expect(chunk).toBeDefined();
      break;
    }

    await expect(second.finalResult).resolves.toBe('ab');
    await expect(first.finalResult).rejects.toMatchObject({ type: 'aborted' });
    expect(log).toEqual(['a reserve full']);
  });
});

describe.each([
  ['plain', false],
  ['streamed', true],
])('cachedCall, %s: deleteCache while a call runs', (_name, stream) => {
  const started = (calls: unknown[], count: number) =>
    vi.waitFor(() => expect(calls).toHaveLength(count));

  it('gives the old answer to its callers and stores only the new one', async () => {
    const inner = new InMemoryCacheAdapter();
    const { llm, calls } = held(inner);
    const oldFirst = ask(llm, stream);
    await started(calls, 1);
    const oldSecond = ask(llm, stream);
    await settle();

    await llm.deleteCache('k');
    const fresh = ask(llm, stream);
    await started(calls, 2);
    calls[1]!.answer('new');
    await expect(fresh).resolves.toBe('new');
    // The old call ends last, so it could land on top.
    calls[0]!.answer('old');

    await expect(Promise.all([oldFirst, oldSecond])).resolves.toEqual(['old', 'old']);
    await settle();
    await expect(inner.get('k')).resolves.toEqual({ hit: true, value: 'new' });
    await expect(ask(llm, stream)).resolves.toBe('new');
    expect(calls).toHaveLength(2);
  });

  it('retires each call that a later delete finds running', async () => {
    const inner = new InMemoryCacheAdapter();
    const { llm, calls } = held(inner);
    const first = ask(llm, stream);
    await started(calls, 1);
    await llm.deleteCache('k');
    const second = ask(llm, stream);
    await started(calls, 2);
    await llm.deleteCache('k');

    calls[0]!.answer('one');
    calls[1]!.answer('two');

    await expect(Promise.all([first, second])).resolves.toEqual(['one', 'two']);
    await settle();
    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
  });

  it('works through a slow resolveKey', async () => {
    const inner = new InMemoryCacheAdapter();
    let found!: () => void;
    let slow = false;
    const { llm, calls } = held({
      get: (key) => inner.get(key),
      set: (key, value, ttl) => inner.set(key, value, ttl),
      delete: (key) => inner.delete(key),
      resolveKey: async (key) => {
        if (slow) await new Promise<void>((resolve) => (found = resolve));
        return key;
      },
    });
    const old = ask(llm, stream);
    await started(calls, 1);
    slow = true;
    const deleted = llm.deleteCache('k');
    slow = false;
    // Finishes while the delete still looks the key up, so the delete removes it.
    calls[0]!.answer('old');
    await expect(old).resolves.toBe('old');
    found();
    await deleted;

    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
  });

  it('keeps the old answer out with an adapter that cannot delete', async () => {
    const inner = new InMemoryCacheAdapter();
    const { llm, calls } = held({
      get: (key) => inner.get(key),
      set: (key, value, ttl) => inner.set(key, value, ttl),
    });
    const old = ask(llm, stream);
    await started(calls, 1);
    await llm.deleteCache('k');
    const fresh = ask(llm, stream);
    await started(calls, 2);
    calls[1]!.answer('new');
    calls[0]!.answer('old');

    await expect(Promise.all([old, fresh])).resolves.toEqual(['old', 'new']);
    await settle();
    await expect(inner.get('k')).resolves.toMatchObject({ value: 'new' });
  });

  it('keeps a rerun that was running out of the cache', async () => {
    const inner = new InMemoryCacheAdapter();
    const { client, calls } = heldClient();
    const llm = new VernLLM({
      client,
      model: 'test',
      cache: inner,
      logger: 'silent',
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next) => {
            await next();
            return next.again!();
          },
        },
      ],
    });
    const result = ask(llm, stream);
    await started(calls, 1);
    calls[0]!.answer('first');
    await started(calls, 2);
    await llm.deleteCache('k');
    calls[1]!.answer('rerun');

    await expect(result).resolves.toBe('rerun');
    await settle();
    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
  });
});

describe.each([
  ['plain', false],
  ['streamed', true],
])('cachedCall, %s: an answer cut off at the token limit', (_name, stream) => {
  it('reaches every caller and is not cached', async () => {
    const inner = new InMemoryCacheAdapter();
    const { llm, calls } = held(inner);
    const both = Promise.all([ask(llm, stream), ask(llm, stream)]);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('half', 'length');

    await expect(both).resolves.toEqual(['half', 'half']);
    await settle();
    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
  });

  it('is not cached from a rerun either', async () => {
    const inner = new InMemoryCacheAdapter();
    const { client, calls } = heldClient();
    const llm = new VernLLM({
      client,
      model: 'test',
      cache: inner,
      logger: 'silent',
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next) => {
            await next();
            return next.again!();
          },
        },
      ],
    });
    const result = ask(llm, stream);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('whole');
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.answer('half', 'length');

    await expect(result).resolves.toBe('half');
    await settle();
    // The complete answer of the main chain stays.
    await expect(inner.get('k')).resolves.toMatchObject({ value: 'whole' });
  });
});

describe('cachedCall, a cut off tool result', () => {
  it('is not cached', async () => {
    const inner = new InMemoryCacheAdapter();
    const response = {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: '1', type: 'function' as const, function: { name: 'f', arguments: '{}' } },
            ],
          },
          finish_reason: 'length',
        },
      ],
    };
    const llm = new VernLLM({
      client: createMockClient([response]).client,
      model: 'test',
      cache: inner,
      logger: 'silent',
    });

    await llm.cachedCall({
      cacheKey: 'k',
      ttl: 60,
      call: {
        userContent: 'hi',
        tools: [{ name: 'f', description: 'f', parameters: { type: 'object' } }],
      },
    });
    await settle();

    await expect(inner.get('k')).resolves.toMatchObject({ hit: false });
  });
});

describe.each([
  ['plain', false],
  ['streamed', true],
])('cachedCall, %s: resolveKey', (_name, stream) => {
  it('runs once on a miss, a join, a hit and a rerun, and every step uses its key', async () => {
    const inner = new InMemoryCacheAdapter();
    const seen: string[] = [];
    const resolveKey = vi.fn(async (key: string) => `${key}!`);
    const { client, calls } = heldClient();
    let rerun = false;
    const llm = new VernLLM({
      client,
      model: 'test',
      logger: 'silent',
      cache: {
        get: (key) => (seen.push(key), inner.get(key)),
        set: (key, value, ttl) => (seen.push(key), inner.set(key, value, ttl)),
        resolveKey,
      },
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_request, next) => {
            const result = await next();
            return rerun ? next.again!() : result;
          },
        },
      ],
    });

    const miss = ask(llm, stream);
    const join = ask(llm, stream);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0]!.answer('one');
    await expect(Promise.all([miss, join])).resolves.toEqual(['one', 'one']);
    await expect(ask(llm, stream)).resolves.toBe('one');
    expect(resolveKey).toHaveBeenCalledTimes(3);

    rerun = true;
    const again = ask(llm, stream);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.answer('two');
    await expect(again).resolves.toBe('two');

    expect(resolveKey).toHaveBeenCalledTimes(4);
    expect(new Set(seen)).toEqual(new Set(['k!']));
  });
});

describe('cachedCall streaming deadlines', () => {
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function llmStreaming(
    beforeContentMs: number,
    afterContentMs: number,
    ...middleware: VernLLMMiddleware[]
  ) {
    const client = {
      chat: {
        completions: {
          create: vi.fn(),
          async *createStream(_request: unknown, { signal }: { signal: AbortSignal }) {
            yield { type: 'ping' };
            await later(beforeContentMs);
            if (signal.aborted) throw new Error('aborted');
            yield { type: 'text-delta', delta: 'a' };
            await later(afterContentMs);
            yield { type: 'text-delta', delta: 'b' };
          },
        },
      },
    } as unknown as LLMClient;

    return new VernLLM({
      client,
      model: 'm',
      logger: 'silent',
      cache: new InMemoryCacheAdapter(),
      middleware,
    });
  }

  const start = (llm: VernLLM, deadlineMs?: number) =>
    llm.cachedCall({
      cacheKey: 'k',
      ttl: 100,
      call: { userContent: 'hi', jsonMode: false, stream: true, deadlineMs },
    });

  for (const impatient of ['leader', 'follower'] as const) {
    it(`ends only the ${impatient} whose deadline passes while the shared stream pings`, async () => {
      const llm = llmStreaming(80, 0);
      const leader = await start(llm, impatient === 'leader' ? 20 : undefined);
      const follower = await start(llm, impatient === 'follower' ? 20 : undefined);
      const [ended, kept] =
        impatient === 'leader' ? [leader, follower] : ([follower, leader] as const);

      await expect(ended.finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
      await expect(drain(ended.chunks)).rejects.toMatchObject({ code: 'deadline_exceeded' });
      await expect(kept.finalResult).resolves.toBe('ab');
      expect(await drain(kept.chunks)).not.toHaveLength(0);
    });
  }

  it('bounds a follower that joined before the shared stream opened', async () => {
    const llm = llmStreaming(80, 0);
    const [leader, follower] = await Promise.all([start(llm), start(llm, 20)]);

    await expect(follower.finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await expect(leader.finalResult).resolves.toBe('ab');
  });

  it('bounds a leader whose wrap copies the meta', async () => {
    const llm = llmStreaming(80, 0, {
      name: 'tag',
      wrap: async (_request, next) => {
        const result = await next();
        return { ...result, meta: { ...result.meta! } };
      },
    });

    await expect((await start(llm, 20)).finalResult).rejects.toMatchObject({
      code: 'deadline_exceeded',
    });
  });

  it('bounds a follower that joined early behind a wrap that keeps only the value', async () => {
    const llm = llmStreaming(80, 0, {
      name: 'value-only',
      wrap: async (_request, next) => ({ value: (await next()).value }),
    });
    const [leader, follower] = await Promise.all([start(llm), start(llm, 20)]);

    await expect(follower.finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await expect(leader.finalResult).resolves.toBe('ab');
  });

  it('keeps what a stream has besides chunks and finalResult', async () => {
    const llm = llmStreaming(1, 0, {
      name: 'sources',
      wrap: async (_request, next) => {
        const result = await next();
        Object.assign(result.value as object, { sources: ['s'] });
        return result;
      },
    });

    const results = await Promise.all([start(llm, 5_000), start(llm, 5_000)]);
    results.push(await start(llm, 5_000));

    for (const result of results) {
      expect(result).toHaveProperty('sources', ['s']);
    }

    // The joiner and the hit read a generator, which can be iterated and thrown into itself.
    for (const { chunks } of results.slice(1)) {
      const iterator = chunks[Symbol.asyncIterator]() as AsyncGenerator;
      expect(iterator[Symbol.asyncIterator]()).toBe(iterator);

      await iterator.next();
      await expect(iterator.throw(new Error('stop'))).rejects.toThrow('stop');
    }
  });

  it('reads chunks a wrap supplies, with no return and a plain next, whole or left early', async () => {
    const llm = llmStreaming(1, 0, {
      name: 'own-chunks',
      wrap: async (_request, next) => {
        const result = await next();
        const chunks = {
          [Symbol.asyncIterator]() {
            let read = 0;
            return {
              next: () =>
                read++ < 2
                  ? { done: false, value: { type: 'text-delta', delta: 'own' } }
                  : { done: true, value: undefined },
            };
          },
        };
        return { ...result, value: { ...(result.value as object), chunks } };
      },
    });

    const { chunks } = await start(llm, 5_000);
    expect(await drain(chunks)).toHaveLength(2);

    let early = 0;
    for await (const _chunk of chunks) {
      early++;
      break;
    }
    expect(early).toBe(1);
  });

  it('stops every caller deadline once the shared stream has content', async () => {
    const llm = llmStreaming(0, 60);
    const leader = await start(llm, 30);
    const follower = await start(llm, 30);

    await expect(leader.finalResult).resolves.toBe('ab');
    await expect(follower.finalResult).resolves.toBe('ab');
  });

  it('replays a hit for a caller with a deadline', async () => {
    const llm = llmStreaming(0, 0);
    await (
      await start(llm)
    ).finalResult;

    await expect((await start(llm, 500)).finalResult).resolves.toBe('ab');
  });

  it('leaves a reader that stops early free to leave a stream still waiting for content', async () => {
    const llm = llmStreaming(40, 0);
    const { chunks, finalResult } = await start(llm, 500);
    const iterator = chunks[Symbol.asyncIterator]();
    await iterator.return!();

    await expect(finalResult).rejects.toMatchObject({ type: 'aborted' });
  });
});

describe('cachedCall deadlines end at the first content', () => {
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const slowAfter: VernLLMMiddleware = {
    name: 'slow-after',
    dispatch: async (_request, next) => {
      await next();
      await later(60);
    },
  };
  function llmWith(middleware: VernLLMMiddleware[], beforeContentMs: number) {
    const client = {
      chat: {
        completions: {
          create: vi.fn(),
          async *createStream() {
            yield { type: 'ping' };
            await later(beforeContentMs);
            yield { type: 'text-delta', delta: 'a' };
            await later(60);
            yield { type: 'text-delta', delta: 'b' };
          },
        },
      },
    } as unknown as LLMClient;

    return new VernLLM({
      client,
      model: 'm',
      logger: 'silent',
      middleware,
      cache: new InMemoryCacheAdapter(),
    });
  }

  const start = (llm: VernLLM, deadlineMs?: number) =>
    llm.cachedCall({
      cacheKey: 'k',
      ttl: 100,
      call: { userContent: 'hi', jsonMode: false, stream: true, deadlineMs },
    });

  for (const who of ['leader', 'follower'] as const) {
    it(`lets a ${who} read on while a slow dispatch hook is still working`, async () => {
      const llm = llmWith([slowAfter], 0);
      const results = await Promise.all([
        start(llm, who === 'leader' ? 30 : undefined),
        start(llm, who === 'follower' ? 30 : undefined),
      ]);

      for (const { chunks, finalResult } of results) {
        await expect(finalResult).resolves.toBe('ab');
        expect(await drain(chunks)).not.toHaveLength(0);
      }
    });
  }

  it('lets a joiner wait for the shared stream only, not for other chains of the leader', async () => {
    let opened = 0;
    const client = {
      chat: {
        completions: {
          create: vi.fn(),
          async *createStream() {
            if (++opened === 1) {
              yield { type: 'ping' };
              await later(10);
              yield { type: 'text-delta', delta: 'a' };
              await later(80);
              yield { type: 'text-delta', delta: 'b' };
              return;
            }
            for (let i = 0; i < 12; i++) {
              yield { type: 'ping' };
              await later(10);
            }
            yield { type: 'text-delta', delta: 'z' };
          },
        },
      },
    } as unknown as LLMClient;
    const llm = new VernLLM({
      client,
      model: 'm',
      logger: 'silent',
      cache: new InMemoryCacheAdapter(),
      middleware: [
        {
          name: 'second-chain',
          reruns: true,
          wrap: async (_request, next, ctx) => {
            const first = await next();
            if (ctx.context?.lead) {
              next.again!().catch(() => {});
              await later(100);
            }
            return first;
          },
        },
      ],
    });
    const go = (context: Record<string, boolean>, deadlineMs: number) =>
      llm.cachedCall({
        cacheKey: 'k',
        ttl: 100,
        call: { userContent: 'hi', jsonMode: false, stream: true, deadlineMs, context },
      });

    const leading = go({ lead: true }, 1_000);
    await later(2);
    const joined = await go({}, 40);

    await expect(joined.finalResult).resolves.toBe('ab');
    await (
      await leading
    ).finalResult;
  });

  it('drops the timer of a joined caller that leaves before any content', async () => {
    vi.useFakeTimers();
    try {
      const llm = llmWith([], 1_000);
      const controller = new AbortController();
      const leader = await start(llm);
      const follower = await llm.cachedCall({
        cacheKey: 'k',
        ttl: 100,
        signal: controller.signal,
        call: { userContent: 'hi', jsonMode: false, stream: true, deadlineMs: 60_000 },
      });
      const whileWaiting = vi.getTimerCount();
      controller.abort();
      await expect(follower.finalResult).rejects.toMatchObject({ type: 'aborted' });
      await vi.advanceTimersByTimeAsync(0);

      // The shared stream's own wait is still pending, the follower's deadline is not.
      expect(vi.getTimerCount()).toBe(whileWaiting - 1);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(leader.finalResult).resolves.toBe('ab');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cachedCall callers that share one call', () => {
  const params = (stream = false) => ({
    cacheKey: 'k',
    ttl: 60,
    call: { userContent: 'hi', jsonMode: true, stream },
  });
  const build = (cache?: CacheAdapter) => {
    const create = vi.fn(async () => jsonResponse({ a: [1] }));
    const createStream = vi.fn(async function* () {
      yield { type: 'text-delta' as const, delta: '{"a":[1]}' };
    });
    const llm = new VernLLM({
      client: { chat: { completions: { create, createStream } } },
      model: 'm',
      logger: 'silent',
      ...(cache && { cache }),
    });
    return { llm, calls: () => create.mock.calls.length + createStream.mock.calls.length };
  };
  type Answer = { a: number[] };
  const answerOf = async (llm: VernLLM, stream: boolean) => {
    const result = (await llm.cachedCall(params(stream))) as unknown;
    if (!stream) return result as Answer;
    const { chunks, finalResult } = result as StreamCallResult<Answer>;
    await drain(chunks);
    return finalResult;
  };

  describe.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('trigger streams %s, joiner streams %s', (triggerStreams, joinerStreams) => {
    it('gives each joiner its own answer', async () => {
      const { llm, calls } = build();

      const trigger = answerOf(llm, triggerStreams).then((value) => {
        value.a.push(2);
        return value;
      });
      const joiners = [1, 2].map(() =>
        answerOf(llm, joinerStreams).then((value) => {
          expect(value).toEqual({ a: [1] });
          value.a.push(3);
          return value;
        }),
      );

      await expect(Promise.all([trigger, ...joiners])).resolves.toEqual([
        { a: [1, 2] },
        { a: [1, 3] },
        { a: [1, 3] },
      ]);
      expect(calls()).toBe(1);
    });
  });

  it('runs one call for 50 callers', async () => {
    const { llm, calls } = build();

    const answers = await Promise.all(Array.from({ length: 50 }, () => answerOf(llm, false)));

    expect(new Set(answers).size).toBe(50);
    expect(calls()).toBe(1);
  });

  it('never hands a late joiner the object the first caller has changed', async () => {
    // Releases the second read a varying number of microtasks after the provider answers.
    for (let hops = 0; hops < 60; hops++) {
      let reads = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const create = vi.fn(async () => {
        if (create.mock.calls.length === 1) {
          void (async () => {
            for (let i = 0; i < hops; i++) await null;
            release();
          })();
        }
        return jsonResponse({ a: [1] });
      });
      const llm = new VernLLM({
        client: { chat: { completions: { create } } },
        model: 'm',
        logger: 'silent',
        cache: {
          get: async () => {
            if (reads++ > 0) await held;
            return { hit: false, value: null };
          },
          set: async () => {},
        },
      });

      const first = answerOf(llm, false).then((value) => value.a.push(2));
      const late = answerOf(llm, false);

      await first;
      await expect(late).resolves.toEqual({ a: [1] });
    }
  });

  const transformed = async (make: () => unknown) => {
    const { llm } = build();
    const schema = { safeParse: () => ({ success: true as const, data: make() }) };
    const ask = () =>
      llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { userContent: 'hi', schema } });
    return Promise.all([ask(), ask()]);
  };

  it('copies a Date, Map, Set and an array with a field of its own for a joiner', async () => {
    const [first, second] = await transformed(() => ({
      list: Object.assign([1], { total: 1 }),
      at: new Date(0),
      map: new Map([['a', { n: 1 }]]),
      set: new Set([1]),
    }));

    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  class List extends Array {}
  class Index extends Map {}
  class Tags extends Set {}
  class When extends Date {}

  it.each<[string, () => unknown]>([
    ['function', () => ({ run: () => 1 })],
    ['Array subclass', () => List.from([1])],
    ['Map subclass', () => new Index()],
    ['Set subclass', () => new Tags()],
    ['Date subclass', () => new When(0)],
    ['Buffer', () => ({ bytes: Buffer.from('a') })],
    ['object without a prototype', () => Object.create(null) as unknown],
    ['subclass inside a Map', () => new Map([['list', List.from([1])]])],
    ['hidden field', () => Object.defineProperty({ a: 1 }, 'hidden', { value: 2 })],
    ['hidden field on an array', () => Object.defineProperty([1], 'hidden', { value: 2 })],
    ['field added to a Date', () => Object.assign(new Date(0), { zone: 'UTC' })],
    ['field added to a Map', () => Object.assign(new Map(), { total: 1 })],
    ['field added to a Set', () => ({ tags: Object.assign(new Set(), { total: 1 }) })],
  ])('shares an answer with a %s, which cannot be copied', async (_name, make) => {
    const [first, second] = await transformed(make);

    expect(second).toBe(first);
  });

  it('still stores a subclass answer, and shares the instance between joiners', async () => {
    const { llm, calls } = build();
    const schema = { safeParse: () => ({ success: true as const, data: List.from([1]) }) };
    const ask = () =>
      llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { userContent: 'hi', schema } });

    const [first, second] = await Promise.all([ask(), ask()]);
    await ask();
    await ask();

    expect(second).toBe(first);
    expect(calls()).toBe(1);
  });

  it('shows a streamed leader and joiner the fallback and the final finish reason', async () => {
    const llm = new VernLLM({
      client: {
        chat: {
          completions: {
            create: async () => textResponse('unused'),
            // eslint-disable-next-line require-yield
            createStream: async function* () {
              await new Promise((resolve) => setTimeout(resolve, 10));
              throw Object.assign(new Error('boom'), { status: 500 });
            },
          },
        },
      },
      model: 'primary-model',
      maxRetries: 0,
      logger: 'silent',
      fallback: {
        model: 'fallback-model',
        client: {
          chat: {
            completions: {
              create: async () => textResponse('unused'),
              createStream: async function* () {
                yield { type: 'text-delta' as const, delta: 'a' };
                await new Promise((resolve) => setTimeout(resolve, 10));
                yield { type: 'finish' as const, reason: 'length' as const };
              },
            },
          },
        },
      },
    });
    const open = async () => {
      const meta: { current?: CallMeta } = {};
      const result = (await llm.cachedCall({
        cacheKey: 'k',
        ttl: 60,
        call: { userContent: 'hi', jsonMode: false, stream: true, meta },
      })) as StreamCallResult<string>;
      return { result, meta, early: meta.current };
    };

    // The joiner arrives once the shared stream is open, before it has finished.
    const leader = await open();
    const joiner = await open();
    expect(leader.early?.finishReason).toBeUndefined();
    await drain(leader.result.chunks);
    await Promise.all([leader.result.finalResult, joiner.result.finalResult]);

    // The leader's early reference is updated in place, and the joiner ends with that same object.
    expect(leader.early).toBe(leader.meta.current);
    expect(joiner.meta.current).toBe(leader.early);
    expect(leader.early).toMatchObject({ model: 'fallback-model', finishReason: 'length' });
  });
});

describe('cachedCall with a cache adapter that gives no result or no key', () => {
  const setup = (cache: CacheAdapter, held?: Promise<void>) => {
    const warn = vi.fn();
    const create = vi.fn(async () => {
      await held;
      return textResponse('fresh');
    });
    const createStream = vi.fn(async function* () {
      yield { type: 'text-delta' as const, delta: 'fresh' };
    });
    const llm = new VernLLM({
      client: { chat: { completions: { create, createStream } } },
      model: 'm',
      logger: { debug: vi.fn(), warn, error: vi.fn() },
      cache,
    });
    const ask = async (stream = false, signal?: AbortSignal) => {
      const result = (await llm.cachedCall({
        cacheKey: 'k',
        ttl: 60,
        signal,
        call: { userContent: 'hi', jsonMode: false, stream },
      })) as unknown;
      return stream ? (result as StreamCallResult<string>).finalResult : (result as string);
    };
    const calls = () => create.mock.calls.length + createStream.mock.calls.length;
    return { llm, ask, calls, warn };
  };

  it.each([
    [undefined, false],
    [null, false],
    [undefined, true],
  ])('treats a get that gives %s as a miss, streaming %s', async (result, stream) => {
    const { ask, warn } = setup({ get: async () => result as never, set: async () => {} });

    await expect(ask(stream)).resolves.toBe('fresh');
    expect(warn).toHaveBeenCalledWith('[VernLLM] cache get returned no result, treated as a miss');
  });

  const secret = () => new Error('token=sk-secret');
  const broken: Array<[string, () => Promise<string>]> = [
    [
      'throws synchronously',
      () => {
        throw secret();
      },
    ],
    ['rejects', () => Promise.reject(secret())],
    ['gives no string', async () => undefined as never],
  ];

  describe.each(broken)('when resolveKey %s', (_name, resolveKey) => {
    it.each([false, true])(
      'gives each caller its own call and reads and writes nothing, streaming %s',
      async (stream) => {
        const get = vi.fn(async () => ({ hit: true, value: 'stored under the raw key' }));
        const set = vi.fn(async () => {});
        const { ask, calls, warn } = setup({ get, set, resolveKey });

        await expect(Promise.all([ask(stream), ask(stream)])).resolves.toEqual(['fresh', 'fresh']);

        expect(calls()).toBe(2);
        expect(get).not.toHaveBeenCalled();
        expect(set).not.toHaveBeenCalled();
        expect(warn.mock.calls).toEqual([
          ['[VernLLM] cache resolveKey failed, treated as a miss'],
          ['[VernLLM] cache resolveKey failed, treated as a miss'],
        ]);
      },
    );

    it('rejects a caller that had already left, without logging', async () => {
      const { ask, calls, warn } = setup({
        get: async () => ({ hit: false, value: null }),
        set: async () => {},
        resolveKey,
      });

      await expect(ask(false, AbortSignal.abort())).rejects.toMatchObject({ type: 'aborted' });
      expect(calls()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it.each([
    [true, false],
    [false, true],
  ])('keeps a resolved and an unresolved call apart, first resolves %s', async (first, second) => {
    const answers = [first, second];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { ask, calls } = setup(
      {
        get: async () => ({ hit: false, value: null }),
        set: async () => {},
        resolveKey: async (key) => {
          if (answers.shift()) return key;
          throw new Error('down');
        },
      },
      held,
    );

    // The second arrives while the first is at the provider.
    const running = ask();
    await vi.waitFor(() => expect(calls()).toBe(1));
    const arriving = ask();
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await Promise.all([running, arriving]);

    expect(calls()).toBe(2);
  });

  it('keeps entries apart whose resolved keys differ only in what normalizing drops', async () => {
    const inner = new InMemoryCacheAdapter();
    const cache = new NormalizedCacheAdapter(
      Object.assign(inner, {
        resolveKey: async (key: string) => (key === 'padded' ? ' entry ' : 'entry'),
      }),
    );
    const create = vi.fn(async () => textResponse(`answer ${create.mock.calls.length}`));
    const llm = new VernLLM({
      client: { chat: { completions: { create } } },
      model: 'm',
      logger: 'silent',
      cache,
    });
    const ask = (cacheKey: string) =>
      llm.cachedCall({ cacheKey, ttl: 60, call: { userContent: 'hi', jsonMode: false } });

    await expect(ask('plain')).resolves.toBe('answer 1');
    await expect(ask('padded')).resolves.toBe('answer 2');
    await expect(ask(' plain ')).resolves.toBe('answer 1');
    await expect(ask('padded')).resolves.toBe('answer 2');

    await llm.deleteCache('padded');
    await expect(ask('plain')).resolves.toBe('answer 1');
    await expect(ask('padded')).resolves.toBe('answer 3');
  });

  it('writes nothing for a rerun either', async () => {
    const set = vi.fn(async () => {});
    const create = vi.fn(async () => textResponse('fresh'));
    const llm = new VernLLM({
      client: { chat: { completions: { create } } },
      model: 'm',
      logger: 'silent',
      cache: {
        get: async () => ({ hit: false, value: null }),
        set,
        resolveKey: () => Promise.reject(new Error('down')),
      },
      middleware: [
        {
          name: 'again',
          reruns: true,
          wrap: async (_ctx, next) => {
            await next();
            return next.again!();
          },
        },
      ],
    });

    await llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { userContent: 'hi' } });

    expect(create).toHaveBeenCalledTimes(2);
    expect(set).not.toHaveBeenCalled();
  });
});
