import { describe, it, expect, vi } from 'vitest';

import { CacheOrchestrator } from '../../../../src/internal/cache/cacheOrchestrator.js';
import { createPendingWrites } from '../../../../src/internal/cache/utils/pendingWrites.utils.js';
import { InMemoryCacheAdapter, type CacheAdapter } from '../../../../src/types/index.js';

import type { Logger } from '../../../../src/logger.js';
import type { StreamChunk } from '../../../../src/types/stream.js';

function silentLogger(): Logger {
  return { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function drain(chunks: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of chunks) out.push(c);
  return out;
}

describe('CacheOrchestrator.runCached, joinInFlight/registerTrigger', () => {
  it('registerTrigger: a fresh miss runs fn() once and caches the result', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const fn = vi.fn(async () => 'result');

    const result = await orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    expect(result).toBe('result');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await cache.get('k')).toEqual({ hit: true, value: 'result' });
  });

  it('joinInFlight: a concurrent miss for the same key joins the trigger instead of calling fn again', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    let resolveFn!: (v: string) => void;
    const gate = new Promise<string>((resolve) => {
      resolveFn = resolve;
    });
    const fn = vi.fn(() => gate);

    const trigger = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });
    await Promise.resolve();
    const joiner = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    resolveFn('shared');

    await expect(Promise.all([trigger, joiner])).resolves.toEqual(['shared', 'shared']);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('joinInFlight reserves usage tagged coalesced: true for the joining caller, false for the trigger', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    let resolveFn!: (v: string) => void;
    const gate = new Promise<string>((resolve) => {
      resolveFn = resolve;
    });
    const fn = vi.fn(() => gate);
    const reserved: boolean[] = [];
    const reserveUsage = vi.fn(async (info: { coalesced: boolean }) => {
      reserved.push(info.coalesced);
    });

    const trigger = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn, reserveUsage });
    await Promise.resolve();
    const joiner = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn, reserveUsage });

    resolveFn('shared');
    await Promise.all([trigger, joiner]);

    expect(reserved.sort()).toEqual([false, true]);
  });

  it('a joiner does not call fn or duplicate the cache write once the trigger settles', async () => {
    const setSpy = vi.fn();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: setSpy,
    };
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    let resolveFn!: (v: string) => void;
    const gate = new Promise<string>((resolve) => {
      resolveFn = resolve;
    });
    const fn = vi.fn(() => gate);

    const trigger = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });
    await Promise.resolve();
    const joiner = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    resolveFn('shared');
    await Promise.all([trigger, joiner]);

    expect(setSpy).toHaveBeenCalledTimes(1);
  });

  it('a fresh miss after the in-flight entry has settled triggers fn() again (registry cleaned up)', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const fn = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');

    await orchestrator.runCached({ cacheKey: 'k', ttl: 0, fn });
    const result = await orchestrator.runCached({ cacheKey: 'k', ttl: 0, fn });

    expect(result).toBe('second');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('a cache hit short-circuits before ever consulting the in-flight registry', async () => {
    const cache = new InMemoryCacheAdapter();
    await cache.set('k', 'cached-value', 60);
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const fn = vi.fn(async () => 'fresh');

    const result = await orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    expect(result).toBe('cached-value');
    expect(fn).not.toHaveBeenCalled();
  });

  it('treats a failed cache read as a miss, logging a warning instead of throwing', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => {
        throw new Error('read boom');
      }),
      set: vi.fn(),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);
    const fn = vi.fn(async () => 'fresh');

    const result = await orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    expect(result).toBe('fresh');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache read failed: read boom'),
    );
  });

  it('joinInFlight logs a refund error, instead of throwing, when the trigger rejects and refundUsage itself throws', async () => {
    const logger = silentLogger();
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, logger);

    let rejectFn!: (error: Error) => void;
    const gate = new Promise<string>((_resolve, reject) => {
      rejectFn = reject;
    });
    const fn = vi.fn(() => gate);
    const reserveUsage = vi.fn(async () => {});
    const refundUsage = vi.fn(async () => {
      throw new Error('refund boom');
    });

    const trigger = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn, reserveUsage });
    await Promise.resolve();
    const joiner = orchestrator.runCached({
      cacheKey: 'k',
      ttl: 60,
      fn,
      reserveUsage,
      refundUsage,
    });

    rejectFn(new Error('trigger failed'));

    await expect(trigger).rejects.toThrow('trigger failed');
    await expect(joiner).rejects.toThrow('trigger failed');
    expect(logger.error).toHaveBeenCalledWith('[VernLLM] refundUsage failed', {
      message: 'refund boom',
      stack: expect.any(String),
    });
  });

  it('logs a warning instead of throwing when caching a fresh non-streaming result fails', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(async () => {
        throw new Error('write boom');
      }),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);
    const fn = vi.fn(async () => 'fresh');

    const result = await orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    expect(result).toBe('fresh');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache write failed: write boom'),
    );
  });

  it('logs "unknown" when caching a fresh non-streaming result fails with a non-Error value', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(async () => {
        throw 'not an Error instance';
      }),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);
    const fn = vi.fn(async () => 'fresh');

    await orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache write failed: unknown'),
    );
  });

  it.each([
    ['missing', undefined],
    ['NaN', Number.NaN],
  ])(
    'warns and never hands a %s ttl to the adapter, so no adapter can keep it forever',
    async (_, ttl) => {
      const logger = silentLogger();
      const set = vi.fn(async () => {});
      const cache = { get: async () => ({ hit: false, value: null }), set };
      const orchestrator = new CacheOrchestrator(cache, logger);

      const result = await orchestrator.runCached({
        cacheKey: 'k',
        ttl: ttl as number,
        fn: async () => 'fresh',
      });

      expect(result).toBe('fresh');
      expect(set).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        `[VernLLM] cachedCall ttl must be a number of seconds, got ${String(ttl)}. Nothing is cached.`,
      );
    },
  );

  it('does not warn for a zero ttl, a deliberate way to skip caching', async () => {
    const logger = silentLogger();
    const orchestrator = new CacheOrchestrator(new InMemoryCacheAdapter(), logger);

    await orchestrator.runCached({ cacheKey: 'k', ttl: 0, fn: async () => 'fresh' });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('registerTrigger logs a refund error, instead of throwing, when fn() itself rejects and refundUsage throws', async () => {
    const logger = silentLogger();
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, logger);
    const reserveUsage = vi.fn(async () => {});
    const refundUsage = vi.fn(async () => {
      throw new Error('refund boom');
    });
    const fn = vi.fn(async () => {
      throw new Error('fn failed');
    });

    await expect(
      orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn, reserveUsage, refundUsage }),
    ).rejects.toThrow('fn failed');

    expect(logger.error).toHaveBeenCalledWith('[VernLLM] refundUsage failed', {
      message: 'refund boom',
      stack: expect.any(String),
    });
  });

  it('logRefundError logs "unknown" when refundUsage itself throws a non-Error value', async () => {
    const logger = silentLogger();
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, logger);
    const reserveUsage = vi.fn(async () => {});
    const refundUsage = vi.fn(async () => {
      throw 'not an Error instance';
    });
    const fn = vi.fn(async () => {
      throw new Error('fn failed');
    });

    await expect(
      orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn, reserveUsage, refundUsage }),
    ).rejects.toThrow('fn failed');

    expect(logger.error).toHaveBeenCalledWith('[VernLLM] refundUsage failed', {
      message: 'unknown',
    });
  });
});

describe('CacheOrchestrator.runCachedStream, registerStreamTrigger', () => {
  function chunksOf(items: StreamChunk[]): AsyncIterable<StreamChunk> {
    return {
      async *[Symbol.asyncIterator]() {
        for (const item of items) yield item;
      },
    };
  }

  it('miss: opens the stream once, relays its live chunks, and caches the settled finalResult', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const openStream = vi.fn(async () => ({
      chunks: chunksOf([{ type: 'text-delta', delta: 'hi' }]),
      finalResult: Promise.resolve('hi'),
    }));

    const { chunks, finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );

    expect(await drain(chunks)).toEqual([{ type: 'text-delta', delta: 'hi' }]);
    await expect(finalResult).resolves.toBe('hi');
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(await cache.get('k')).toEqual({ hit: true, value: 'hi' });
  });

  it('registers the in-flight entry synchronously, before openStream resolves, so a concurrent miss joins it', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    let resolveOpen!: (v: {
      chunks: AsyncIterable<StreamChunk>;
      finalResult: Promise<string>;
    }) => void;
    const openGate = new Promise<{
      chunks: AsyncIterable<StreamChunk>;
      finalResult: Promise<string>;
    }>((resolve) => {
      resolveOpen = resolve;
    });
    const openStream = vi.fn(() => openGate);

    const triggerPromise = orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );
    // openStream hasn't resolved yet, but the in-flight entry should already be tracked.
    const joinerPromise = orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream: vi.fn() },
      false,
    );

    resolveOpen({
      chunks: chunksOf([{ type: 'text-delta', delta: 'live' }]),
      finalResult: Promise.resolve('live'),
    });

    const [trigger, joiner] = await Promise.all([triggerPromise, joinerPromise]);

    await expect(trigger.finalResult).resolves.toBe('live');
    await expect(joiner.finalResult).resolves.toBe('live');
    // The joiner's own openStream (a distinct mock) should never have run.
    expect(openStream).toHaveBeenCalledTimes(1);
  });

  it("a joiner gets a one-shot replay built once the trigger settles, not the trigger's live chunks object", async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    let resolveOpen!: (v: {
      chunks: AsyncIterable<StreamChunk>;
      finalResult: Promise<string>;
    }) => void;
    const openGate = new Promise<{
      chunks: AsyncIterable<StreamChunk>;
      finalResult: Promise<string>;
    }>((resolve) => {
      resolveOpen = resolve;
    });
    const openStream = vi.fn(() => openGate);

    const triggerPromise = orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );
    const joinerPromise = orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream: vi.fn() },
      false,
    );

    resolveOpen({
      chunks: chunksOf([{ type: 'text-delta', delta: 'once' }]),
      finalResult: Promise.resolve('once'),
    });

    const [, joiner] = await Promise.all([triggerPromise, joinerPromise]);

    expect(await drain(joiner.chunks)).toEqual([{ type: 'text-delta', delta: 'once' }]);
  });

  it('a stream failure rejects the in-flight entry too, so a subsequent call triggers a fresh stream', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const failure = new Error('stream open failed');
    const openStream = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({
        chunks: chunksOf([{ type: 'text-delta', delta: 'recovered' }]),
        finalResult: Promise.resolve('recovered'),
      });

    await expect(
      orchestrator.runCachedStream({ cacheKey: 'k', ttl: 60, openStream }, false),
    ).rejects.toThrow('stream open failed');

    const { finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );

    await expect(finalResult).resolves.toBe('recovered');
    expect(openStream).toHaveBeenCalledTimes(2);
  });

  it('does not cache the result when the stream itself fails after opening successfully', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const failure = new Error('mid-stream failure');
    const openStream = vi.fn(async () => ({
      chunks: chunksOf([]),
      finalResult: Promise.reject(failure),
    }));

    const { finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );

    await expect(finalResult).rejects.toThrow('mid-stream failure');
    expect(await cache.get('k')).toEqual({ hit: false, value: null });
  });

  it('hit: returns a one-shot replay built from the cached value without ever calling openStream', async () => {
    const cache = new InMemoryCacheAdapter();
    await cache.set('k', 'cached', 60);
    const orchestrator = new CacheOrchestrator(cache, silentLogger());
    const openStream = vi.fn();

    const { chunks, finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );

    expect(await drain(chunks)).toEqual([{ type: 'text-delta', delta: 'cached' }]);
    await expect(finalResult).resolves.toBe('cached');
    expect(openStream).not.toHaveBeenCalled();
  });

  it('logs a warning instead of throwing when caching a successfully-streamed result fails', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(async () => {
        throw new Error('write boom');
      }),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);
    const openStream = vi.fn(async () => ({
      chunks: chunksOf([{ type: 'text-delta', delta: 'hi' }]),
      finalResult: Promise.resolve('hi'),
    }));

    const { finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );

    await expect(finalResult).resolves.toBe('hi');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache write failed: write boom'),
    );
  });

  it('logs "unknown" when caching a successfully-streamed result fails with a non-Error value', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(async () => {
        throw 'not an Error instance';
      }),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);
    const openStream = vi.fn(async () => ({
      chunks: chunksOf([{ type: 'text-delta', delta: 'hi' }]),
      finalResult: Promise.resolve('hi'),
    }));

    const { finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream },
      false,
    );

    await expect(finalResult).resolves.toBe('hi');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache write failed: unknown'),
    );
  });

  it('logs a refund error, instead of throwing, when the stream fails mid-flight and refundUsage itself throws', async () => {
    const logger = silentLogger();
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, logger);
    const reserveUsage = vi.fn(async () => {});
    const refundUsage = vi.fn(async () => {
      throw new Error('refund boom');
    });
    const openStream = vi.fn(async () => ({
      chunks: chunksOf([]),
      finalResult: Promise.reject(new Error('mid-stream failure')),
    }));

    const { finalResult } = await orchestrator.runCachedStream(
      { cacheKey: 'k', ttl: 60, openStream, reserveUsage, refundUsage },
      false,
    );

    await expect(finalResult).rejects.toThrow('mid-stream failure');
    expect(logger.error).toHaveBeenCalledWith('[VernLLM] refundUsage failed after stream error', {
      message: 'refund boom',
      stack: expect.any(String),
    });
  });
});

describe('CacheOrchestrator.resolveCacheKey / deleteCache', () => {
  it('returns the key unchanged when the adapter has no resolveKey', async () => {
    const cache = new InMemoryCacheAdapter();
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    expect(await orchestrator.resolveCacheKey('some key')).toBe('some key');
  });

  it('delegates to the adapter resolveKey when present', async () => {
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(),
      resolveKey: vi.fn(async (key: string) => key.toLowerCase()),
    };
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    expect(await orchestrator.resolveCacheKey('HELLO')).toBe('hello');
  });

  it('is a no-op when the adapter has no delete', async () => {
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(),
    };
    const orchestrator = new CacheOrchestrator(cache, silentLogger());

    await expect(orchestrator.deleteCache('k')).resolves.toBeUndefined();
  });

  it('logs a warning instead of throwing when the adapter delete fails', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(),
      delete: vi.fn(async () => {
        throw new Error('delete failed');
      }),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);

    await expect(orchestrator.deleteCache('k')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('logs "unknown" when the adapter delete fails with a non-Error value', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => ({ hit: false, value: null })),
      set: vi.fn(),
      delete: vi.fn(async () => {
        throw 'not an Error instance';
      }),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);

    await orchestrator.deleteCache('k');

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache delete failed: unknown'),
    );
  });

  it('logs "unknown" when a cache read fails with a non-Error value', async () => {
    const logger = silentLogger();
    const cache: CacheAdapter = {
      get: vi.fn(async () => {
        throw 'not an Error instance';
      }),
      set: vi.fn(),
    };
    const orchestrator = new CacheOrchestrator(cache, logger);
    const fn = vi.fn(async () => 'fresh');

    await orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('[VernLLM] cache read failed: unknown'),
    );
  });
});

describe('CacheOrchestrator, a follower promoted to start the call', () => {
  it.each([false, true])(
    'passes the lead on when it cannot run the call, stream: %s',
    async (stream) => {
      const orchestrator = new CacheOrchestrator(new InMemoryCacheAdapter(), silentLogger());
      let refuse!: (error: Error) => void;
      const work = vi.fn(async () => 'answer');
      const params = {
        cacheKey: 'k',
        ttl: 60,
        fn: work,
        openStream: async () => ({
          chunks: (async function* () {})(),
          finalResult: work(),
        }),
      };
      const run = async (extra: object) => {
        if (!stream) return orchestrator.runCached({ ...params, ...extra });
        return (await orchestrator.runCachedStream({ ...params, ...extra }, false)).finalResult;
      };

      const first = run({
        reserveUsage: () => new Promise<void>((_resolve, reject) => (refuse = reject)),
      });
      first.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      const unable = run({
        assertCanRun: () => {
          throw new Error('cannot serve');
        },
      });
      unable.catch(() => {});
      const able = run({});
      refuse(new Error('over budget'));

      await expect(first).rejects.toMatchObject({ type: 'quota_exceeded' });
      await expect(unable).rejects.toThrow('cannot serve');
      await expect(able).resolves.toBe('answer');
      expect(work).toHaveBeenCalledTimes(1);
    },
  );
});

describe('CacheOrchestrator, a leader that leaves once the answer is in', () => {
  it('keeps its spend', async () => {
    const orchestrator = new CacheOrchestrator(new InMemoryCacheAdapter(), silentLogger());
    const leaver = new AbortController();
    const refundUsage = vi.fn(async () => {});

    const call = orchestrator.runCached({
      cacheKey: 'k',
      ttl: 60,
      fn: async () => 'answer',
      signal: leaver.signal,
      reserveUsage: async () => {},
      refundUsage,
      onStart: (shared) => void shared()!.then(() => leaver.abort()),
    });

    await expect(call).rejects.toMatchObject({ type: 'aborted' });
    expect(refundUsage).not.toHaveBeenCalled();
  });
});

describe('CacheOrchestrator, the next caller leaving as the lead passes to it', () => {
  it('settles the shared call, so nothing is left behind', async () => {
    const orchestrator = new CacheOrchestrator(new InMemoryCacheAdapter(), silentLogger());
    const inFlight = (orchestrator as unknown as { inFlight: { get(key: string): unknown } })
      .inFlight;
    const first = new AbortController();
    const second = new AbortController();
    const fn = vi.fn(async () => 'answer');
    let admit!: () => void;

    const leader = orchestrator.runCached({
      cacheKey: 'k',
      ttl: 60,
      fn,
      signal: first.signal,
      reserveUsage: () => new Promise<void>((resolve) => (admit = resolve)),
      // Runs right after the lead is handed over.
      refundUsage: async () => second.abort(),
    });
    leader.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    const next = orchestrator.runCached({ cacheKey: 'k', ttl: 60, fn, signal: second.signal });
    next.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    first.abort();
    admit();

    await expect(leader).rejects.toMatchObject({ type: 'aborted' });
    await expect(next).rejects.toMatchObject({ type: 'aborted' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inFlight.get('k')).toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('CacheOrchestrator, a shared stream that fails to open', () => {
  it('refunds the leader before its call rejects, although others waited', async () => {
    const orchestrator = new CacheOrchestrator(new InMemoryCacheAdapter(), silentLogger());
    let fail!: (error: Error) => void;
    let refunded = false;
    const params = {
      cacheKey: 'k',
      ttl: 60,
      openStream: () =>
        new Promise<{ chunks: AsyncIterable<StreamChunk>; finalResult: Promise<string> }>(
          (_resolve, reject) => (fail = reject),
        ),
    };

    const leader = orchestrator.runCachedStream(
      {
        ...params,
        reserveUsage: async () => {},
        refundUsage: async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          refunded = true;
        },
      },
      false,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const follower = await orchestrator.runCachedStream(params, false);
    follower.finalResult.catch(() => {});
    fail(new Error('no stream'));

    await expect(leader).rejects.toThrow('no stream');
    expect(refunded).toBe(true);
    await expect(follower.finalResult).rejects.toThrow('no stream');
  });
});

describe('CacheOrchestrator, claims on a key', () => {
  type Writes = ReturnType<typeof createPendingWrites>;

  it('forgets a key once its last claim closes, and never a newer claim', () => {
    const writes = createPendingWrites({
      set: async () => {},
      remove: async () => true,
      onError: () => {},
    });
    const set = vi.spyOn(Map.prototype, 'set');
    const first = writes.claim('claimed-key');
    // The map `claim` just stored the key in.
    const calls = set.mock.contexts[
      set.mock.calls.findIndex(([key]) => key === 'claimed-key')
    ] as Map<string, unknown>;
    set.mockRestore();
    const second = writes.claim('claimed-key');

    first.close();
    expect(calls.has('claimed-key')).toBe(true);
    second.close();
    expect(calls.has('claimed-key')).toBe(false);

    const newer = writes.claim('claimed-key');
    first.close();
    writes.retireCalls('claimed-key');
    expect(newer.retired).toBe(true);
  });

  it.each<[string, () => Promise<never>, () => Promise<void>]>([
    [
      'the reservation fails',
      async () => Promise.reject(new Error('unused')),
      async () => {
        throw new Error('over budget');
      },
    ],
    [
      'the stream fails to open',
      async () => Promise.reject(new Error('no stream')),
      async () => {},
    ],
  ])('closes the claim of a streamed rerun when %s', async (_label, openStream, reserveUsage) => {
    const orchestrator = new CacheOrchestrator(new InMemoryCacheAdapter(), silentLogger());
    const writes = (orchestrator as unknown as { writes: Writes }).writes;
    const claim = writes.claim;
    const closed = vi.fn();
    writes.claim = (key) => {
      const entry = claim(key);
      const close = entry.close;
      entry.close = () => {
        closed();
        close();
      };
      return entry;
    };

    await expect(
      orchestrator.runFreshStream({
        cacheKey: 'k',
        ttl: 60,
        signal: new AbortController().signal,
        openStream,
        reserveUsage,
      }),
    ).rejects.toThrow();

    expect(closed).toHaveBeenCalledTimes(1);
  });
});
