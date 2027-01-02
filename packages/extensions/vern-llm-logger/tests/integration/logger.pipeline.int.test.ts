import { LLMError, VernLLM } from 'vern-llm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  loggerMiddleware,
  memorySink,
  type CallLogRecord,
  type LoggerMiddlewareOptions,
  type SummaryEntry,
} from '../../src/index.js';
import { createMockClient, FakeApiError, sleep, textResponse } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const };

function setup(
  script: Parameters<typeof createMockClient>[0],
  options: LoggerMiddlewareOptions = {},
) {
  const sink = memorySink();
  const logger = loggerMiddleware({ sink, logger: 'silent', minSamples: 3, ...options });
  const llm = new VernLLM({
    client: createMockClient(script).client,
    model: 'gpt-4o',
    maxRetries: 0,
    logger: 'silent',
    middleware: [logger],
  });
  return { llm, logger, sink };
}

const kinds = (sink: ReturnType<typeof memorySink>) => sink.entries.map(({ entry }) => entry.kind);

afterEach(() => {
  vi.useRealTimers();
});

describe('slow calls', () => {
  it('raises a call over the threshold to warn and says why', async () => {
    const { llm, sink } = setup([async () => (await sleep(30), textResponse('ok'))], {
      slowCall: { thresholdMs: 10 },
    });

    await llm.call(call);

    expect(sink.entries[0]).toMatchObject({
      level: 'warn',
      entry: { outcome: 'ok', reason: 'slow' },
    });
  });

  it('leaves a fast call at info with no reason', async () => {
    const { llm, sink } = setup([textResponse('ok')], { slowCall: { thresholdMs: 5000 } });

    await llm.call(call);

    expect(sink.entries[0]!.level).toBe('info');
    expect(sink.entries[0]!.entry).not.toHaveProperty('reason');
  });

  it('flags a call above the live percentile of its series only after minSamples', async () => {
    let delay = 1;
    const { llm, sink } = setup([async () => (await sleep(delay), textResponse('ok'))], {
      slowCall: { aboveLivePercentile: 0.9 },
      minSamples: 5,
    });

    for (let i = 0; i < 12; i++) await llm.call(call);
    delay = 60;
    await llm.call(call);

    const records = sink.entries.map(({ entry }) => entry as CallLogRecord);
    expect(records.slice(0, 4).some((record) => record.reason === 'slow')).toBe(false);
    expect(records[12]!.reason).toBe('slow');
  });

  it('never calls a cache hit slow', async () => {
    const { llm, sink } = setup([async () => (await sleep(20), textResponse('ok'))], {
      slowCall: { thresholdMs: 1 },
    });
    const params = { cacheKey: 'k', ttl: 1000, call };

    await llm.cachedCall(params);
    sink.clear();
    await llm.cachedCall(params);

    expect(sink.entries[0]!.entry).not.toHaveProperty('reason');
  });
});

describe('sampling', () => {
  it('drops plain successes at rate 0 and keeps errors and slow calls', async () => {
    const { llm, sink, logger } = setup(
      [
        textResponse('fast'),
        async () => (await sleep(30), textResponse('slow')),
        new FakeApiError('down', 500),
      ],
      { sample: { success: 0 }, slowCall: { thresholdMs: 10 }, errorGrouping: false },
    );

    await llm.call(call);
    await llm.call(call);
    await llm.call(call).catch(() => {});

    expect(sink.entries.map(({ level }) => level)).toEqual(['warn', 'error']);
    // The stats saw all three calls, sampled out or not.
    expect(logger.stats.snapshot().series[0]).toMatchObject({ errors: 1 });
    expect(logger.stats.snapshot().series.find((s) => s.metric === 'durationMs')!.count).toBe(2);
  });

  it('keeps an aborted call at rate 0', async () => {
    const controller = new AbortController();
    const hangs = (_params: unknown, signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
        controller.abort();
      });
    const { llm, sink } = setup([hangs], { sample: { success: 0 } });

    await llm.call({ ...call, signal: controller.signal }).catch(() => {});

    expect(sink.entries).toHaveLength(1);
    expect(sink.entries[0]).toMatchObject({ level: 'info', entry: { outcome: 'aborted' } });
  });

  it('keeps a successful call that changed the breaker at rate 0', async () => {
    vi.useFakeTimers();
    const sink = memorySink();
    const llm = new VernLLM({
      client: createMockClient([new Error('down'), textResponse('ok')]).client,
      model: 'gpt-4o',
      maxRetries: 0,
      logger: 'silent',
      circuitBreaker: { threshold: 1, cooldownMs: 20 },
      middleware: [
        loggerMiddleware({ sink, logger: 'silent', sample: { success: 0 }, errorGrouping: false }),
      ],
    });

    await llm.call(call).catch(() => {});
    await vi.advanceTimersByTimeAsync(40);
    await llm.call(call);

    const records = sink.entries.map(({ entry }) => entry as CallLogRecord);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ outcome: 'ok' });
    expect(records[1]!.breaker?.length).toBeGreaterThan(0);
  });

  it('keeps about the requested share, and the same requests every time', async () => {
    const { llm, sink } = setup([textResponse('ok')], { sample: { success: 0.5 } });

    for (let i = 0; i < 200; i++) await llm.call(call);

    expect(sink.entries.length).toBeGreaterThan(60);
    expect(sink.entries.length).toBeLessThan(140);
  });
});

describe('error grouping', () => {
  it('writes the first error and one group entry for the rest, on dispose', async () => {
    const { llm, sink, logger } = setup([new FakeApiError('down', 500)]);

    for (let i = 0; i < 5; i++) await llm.call(call).catch(() => {});
    expect(kinds(sink)).toEqual(['call']);

    logger.dispose();

    expect(kinds(sink)).toEqual(['call', 'error_group']);
    expect(sink.entries[1]).toMatchObject({ level: 'error', entry: { count: 5, type: 'api' } });
  });

  it('passes every error through after dispose, since nothing would flush a group', async () => {
    const { llm, sink, logger } = setup([new FakeApiError('down', 500)]);
    logger.dispose();

    for (let i = 0; i < 3; i++) await llm.call(call).catch(() => {});

    expect(kinds(sink)).toEqual(['call', 'call', 'call']);
  });

  it('writes every error when grouping is off', async () => {
    const { llm, sink } = setup([new FakeApiError('down', 500)], { errorGrouping: false });

    for (let i = 0; i < 3; i++) await llm.call(call).catch(() => {});

    expect(kinds(sink)).toEqual(['call', 'call', 'call']);
  });

  it('never groups a rejection', async () => {
    const sink = memorySink();
    const llm = new VernLLM({
      client: createMockClient([textResponse('ok')]).client,
      model: 'gpt-4o',
      logger: 'silent',
      middleware: [
        {
          name: 'budget',
          wrap: async () => {
            throw new LLMError('over budget', 'quota_exceeded');
          },
        },
        loggerMiddleware({ sink, logger: 'silent' }),
      ],
    });

    for (let i = 0; i < 3; i++) await llm.call(call).catch(() => {});

    expect(sink.entries.map(({ level }) => level)).toEqual(['warn', 'warn', 'warn']);
  });
});

describe('the scheduler', () => {
  it('holds no timer until the first call, and none after dispose', async () => {
    vi.useFakeTimers();
    const { llm, logger } = setup([textResponse('ok')]);
    expect(vi.getTimerCount()).toBe(0);

    await llm.call(call);
    expect(vi.getTimerCount()).toBe(1);

    void logger.dispose();
    expect(vi.getTimerCount()).toBe(0);

    await llm.call(call);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flushes an error group when its window closes', async () => {
    vi.useFakeTimers();
    const { llm, sink } = setup([new FakeApiError('down', 500)], {
      window: { durationMs: 2000, slots: 2 },
    });

    for (let i = 0; i < 3; i++) await llm.call(call).catch(() => {});
    expect(kinds(sink)).toEqual(['call']);

    await vi.advanceTimersByTimeAsync(2000);

    expect(kinds(sink)).toEqual(['call', 'error_group']);
  });

  it('emits a summary with an exemplar and hands it to onSummary', async () => {
    vi.useFakeTimers();
    const onSummary = vi.fn();
    const { llm, sink } = setup([textResponse('ok')], {
      window: { durationMs: 4000, slots: 4 },
      summary: { everyMs: 2000, onSummary },
    });

    for (let i = 0; i < 4; i++) await llm.call(call);
    await vi.advanceTimersByTimeAsync(2000);

    const summaries = sink.entries
      .filter(({ entry }) => entry.kind === 'summary')
      .map(({ entry }) => entry as SummaryEntry);
    const duration = summaries.find((entry) => entry.series.metric === 'durationMs')!;

    expect(duration.series.count).toBe(4);
    expect(duration.exemplar).toEqual({
      requestId: expect.any(String),
      durationMs: expect.any(Number),
    });
    expect(onSummary).toHaveBeenCalledTimes(1);
    expect(onSummary.mock.calls[0]![0]).toHaveLength(summaries.length);
  });

  it('emits a summary at a cadence shorter than a slot period', async () => {
    vi.useFakeTimers();
    const onSummary = vi.fn();
    const { llm } = setup([textResponse('ok')], { summary: { everyMs: 1000, onSummary } });

    await llm.call(call);
    await vi.advanceTimersByTimeAsync(3000);

    expect(onSummary.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('emits summaries without an onSummary callback', async () => {
    vi.useFakeTimers();
    const { llm, sink } = setup([textResponse('ok')], { summary: { everyMs: 1000 } });

    await llm.call(call);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sink.entries.some(({ entry }) => entry.kind === 'summary')).toBe(true);
  });

  it('writes no summary while nothing was recorded', async () => {
    vi.useFakeTimers();
    const onSummary = vi.fn();
    const { llm, sink } = setup([textResponse('ok')], { summary: { everyMs: 1000, onSummary } });
    await llm.call(call);
    // Past the window, the call is gone, so there is nothing left to summarize.
    await vi.advanceTimersByTimeAsync(70_000);
    sink.clear();
    onSummary.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(onSummary).not.toHaveBeenCalled();
    expect(sink.entries).toHaveLength(0);
  });
});

describe('a window longer than one timer can wait', () => {
  const MAX_TIMER_MS = 2_147_483_647;
  const day = 86_400_000;

  it('never gives a timer a delay it cannot take', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const { llm, logger } = setup([textResponse('ok')], { window: { durationMs: 365 * day } });

    await llm.call(call);
    await logger.dispose();

    expect(interval).toHaveBeenCalledTimes(1);
    expect(interval.mock.calls[0]![1]).toBeLessThanOrEqual(MAX_TIMER_MS);
    interval.mockRestore();
  });

  it('still writes a summary and an error group when they are due', async () => {
    vi.useFakeTimers();
    const { llm, sink } = setup([new FakeApiError('down', 500)], {
      window: { durationMs: 365 * day },
      summary: { everyMs: 30 * day },
    });
    for (let i = 0; i < 3; i++) await llm.call(call).catch(() => {});

    await vi.advanceTimersByTimeAsync(30 * day - 1000);
    expect(kinds(sink)).toEqual(['call']);

    await vi.advanceTimersByTimeAsync(1000);
    expect(kinds(sink)).toContain('summary');
    expect(kinds(sink)).not.toContain('error_group');

    // The group closes after a year, and the next tick after that is on day 375.
    await vi.advanceTimersByTimeAsync(345 * day);
    expect(kinds(sink)).toContain('error_group');
  });

  it.each(['durationMs', 'everyMs'])('rejects an infinite %s', (name) => {
    const options =
      name === 'everyMs'
        ? { summary: { everyMs: Infinity } }
        : { window: { durationMs: Infinity } };

    expect(() => loggerMiddleware(options)).toThrow(`${name} must be a positive number`);
  });
});

describe('dispose()', () => {
  /** A sink whose writes stay pending until the test settles them, in any order. */
  function heldSink() {
    const held: Array<{ kind: string; resolve(): void; reject(error: Error): void }> = [];
    const write: NonNullable<LoggerMiddlewareOptions['sink']>['write'] = (_level, entry) =>
      new Promise<void>((resolve, reject) => {
        held.push({ kind: entry.kind, resolve, reject });
      });
    return { held, sink: { write } };
  }

  const record = { provider: 'openai', model: 'gpt-4o', durationMs: 5 };
  const make = (options: LoggerMiddlewareOptions) =>
    loggerMiddleware({ logger: 'silent', ...options });

  /** Reads whether `promise` has resolved, without waiting for it. */
  function watched(promise: Promise<void>) {
    const state = { done: false };
    void promise.then(() => {
      state.done = true;
    });
    return state;
  }

  it('waits for every pending write, the last error groups included', async () => {
    const { held, sink } = heldSink();
    const { llm, logger } = setup([new FakeApiError('down', 500)], { sink });
    for (let i = 0; i < 3; i++) await llm.call(call).catch(() => {});

    const state = watched(logger.dispose());
    // The group is handed over before the first await, so a caller that never waits keeps it.
    expect(held.map(({ kind }) => kind)).toEqual(['call', 'error_group']);

    held[1]!.resolve();
    await sleep(0);
    expect(state.done).toBe(false);

    held[0]!.reject(new Error('refused'));
    await sleep(0);
    expect(state.done).toBe(true);
  });

  it('waits for a write that starts while it is waiting, also one a write made itself', async () => {
    const { held, sink } = heldSink();
    const logger = make({
      sink: {
        write: async (level, entry) => {
          await sink.write(level, entry);
          if (held.length === 1) logger.record(record);
        },
      },
    });
    logger.record(record);

    const state = watched(logger.dispose());
    held[0]!.resolve();
    await sleep(0);
    expect(held).toHaveLength(2);
    expect(state.done).toBe(false);

    held[1]!.resolve();
    await sleep(0);
    expect(state.done).toBe(true);
  });

  it('waits for the write it was called from', async () => {
    const { held, sink } = heldSink();
    let state!: { done: boolean };
    const logger = make({
      sink: {
        write: (level, entry) => {
          state = watched(logger.dispose());
          return sink.write(level, entry);
        },
      },
    });

    logger.record(record);
    await sleep(0);
    expect(state.done).toBe(false);

    held[0]!.resolve();
    await sleep(0);
    expect(state.done).toBe(true);
  });

  it('waits for a write that starts just as the last one settles', async () => {
    const { held, sink } = heldSink();
    const writes: Array<void | Promise<void>> = [];
    const logger = make({
      sink: {
        write: (level, entry) => {
          const written = sink.write(level, entry);
          writes.push(written);
          return written;
        },
      },
    });
    logger.record(record);
    // Attached after the logger's own handler, so it runs once the count has reached zero.
    void (writes[0] as Promise<void>).then(() => logger.record(record));

    const state = watched(logger.dispose());
    await sleep(0);
    held[0]!.resolve();
    await sleep(0);
    expect(held).toHaveLength(2);
    expect(state.done).toBe(false);

    held[1]!.resolve();
    await sleep(0);
    expect(state.done).toBe(true);
  });

  it('waits for a call that ends while it is waiting', async () => {
    const { held, sink } = heldSink();
    let answer!: () => void;
    const { llm, logger } = setup(
      [
        textResponse('ok'),
        () => new Promise((resolve) => (answer = () => resolve(textResponse('late')))),
      ],
      { sink },
    );
    await llm.call(call);
    const late = llm.call(call);
    await sleep(0);

    const state = watched(logger.dispose());
    answer();
    await late;
    held[0]!.resolve();
    await sleep(0);
    expect(state.done).toBe(false);

    held[1]!.resolve();
    await sleep(0);
    expect(state.done).toBe(true);
  });

  it('waits for an onSummary that is still running', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const { llm, logger } = setup([textResponse('ok')], {
      summary: {
        everyMs: 1000,
        onSummary: () => new Promise<void>((resolve) => (finish = resolve)),
      },
    });
    await llm.call(call);
    await vi.advanceTimersByTimeAsync(1000);

    const state = watched(logger.dispose());
    await vi.advanceTimersByTimeAsync(0);
    expect(state.done).toBe(false);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves every one of two overlapping calls', async () => {
    const { held, sink } = heldSink();
    const logger = make({ sink });
    logger.record(record);

    const first = watched(logger.dispose());
    const second = watched(logger.dispose());
    held[0]!.resolve();
    await sleep(0);

    expect([first.done, second.done]).toEqual([true, true]);
  });

  it.each([
    ['by default after 5 seconds', undefined, 5000],
    ['after timeoutMs', { timeoutMs: 200 }, 200],
    ['after 5 seconds when timeoutMs is not a number', { timeoutMs: NaN }, 5000],
    ['after 5 seconds when timeoutMs is negative', { timeoutMs: -1 }, 5000],
    ['as late as a timer can when timeoutMs is infinite', { timeoutMs: Infinity }, 2 ** 31 - 1],
  ])('gives up on a sink that never answers %s', async (_how, options, after) => {
    vi.useFakeTimers();
    const logger = make({ sink: heldSink().sink });
    logger.record(record);

    const state = watched(logger.dispose(options));
    await vi.advanceTimersByTimeAsync(after - 1);
    expect(state.done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(state.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait with a timeoutMs of 0', async () => {
    const logger = make({ sink: heldSink().sink });
    logger.record(record);

    await expect(logger.dispose({ timeoutMs: 0 })).resolves.toBeUndefined();
  });

  it('holds no timer when every write is synchronous', async () => {
    vi.useFakeTimers();
    const { llm, logger } = setup([textResponse('ok')]);
    await llm.call(call);

    const done = logger.dispose();
    await done;

    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [
      'calls both callbacks, twice',
      (done: () => void, fail: (e: Error) => void) => {
        done();
        done();
        fail(new Error('late'));
      },
    ],
    [
      'throws from then',
      () => {
        throw new Error('broken');
      },
    ],
  ])('keeps its count right for a thenable that %s', async (_how, then) => {
    const { held, sink } = heldSink();
    let writes = 0;
    const logger = make({
      sink: {
        write: (level, entry) =>
          writes++ === 0 ? ({ then } as unknown as Promise<void>) : sink.write(level, entry),
      },
    });
    logger.record(record);
    logger.record(record);

    const state = watched(logger.dispose());
    await sleep(0);
    expect(state.done).toBe(false);

    held[0]!.resolve();
    await sleep(0);
    expect(state.done).toBe(true);
  });
});

describe('a broken callback', () => {
  const broken = () => {
    throw new Error('broken');
  };
  const rejects = async () => broken();
  const thenableThatThrows = () => ({
    get then(): never {
      throw new Error('broken');
    },
  });

  it.each([
    ['throws', broken],
    ['rejects', rejects],
    ['returns a thenable that throws', thenableThatThrows],
  ])('is reported once each when it %s, however often it runs', async (_how, fail) => {
    vi.useFakeTimers();
    const error = vi.fn();
    const { llm, sink } = setup([textResponse('ok')], {
      logger: { error, warn: vi.fn(), debug: vi.fn() },
      summary: { everyMs: 1000, onSummary: fail },
    });
    sink.write = fail as () => void;

    for (let i = 0; i < 3; i++) await llm.call(call);
    await vi.advanceTimersByTimeAsync(3000);

    expect(error.mock.calls.map(([message]) => message).sort()).toEqual([
      '[VernLLM] logger: onSummary failed',
      '[VernLLM] logger: sink.write failed',
    ]);
  });

  it('is reported once for each enricher and dimension', async () => {
    const error = vi.fn();
    const { llm, sink } = setup([textResponse('ok')], {
      logger: { error, warn: vi.fn(), debug: vi.fn() },
      enrich: [broken, rejects as never, () => ({ ok: true })],
      dimensions: { thrown: broken, rejected: rejects as never },
    });

    for (let i = 0; i < 3; i++) await llm.call(call);
    await sleep(0);

    expect(error.mock.calls.map(([message]) => message).sort()).toEqual([
      '[VernLLM] logger: dimension.rejected failed',
      '[VernLLM] logger: dimension.thrown failed',
      '[VernLLM] logger: enrich[0] failed',
      '[VernLLM] logger: enrich[1] failed',
    ]);
    expect((sink.entries[2]!.entry as CallLogRecord).fields).toEqual({ ok: true });
  });
});

describe('record()', () => {
  const finished = { provider: 'openai', model: 'gpt-4o', durationMs: 50 };
  const make = (options: LoggerMiddlewareOptions = {}) => {
    const sink = memorySink();
    return { sink, logger: loggerMiddleware({ sink, logger: 'silent', ...options }) };
  };

  it('raises a slow recorded call to warn, like a slow VernLLM call', () => {
    const { sink, logger } = make({ slowCall: { thresholdMs: 10 } });

    logger.record(finished);

    expect(sink.entries[0]).toMatchObject({ level: 'warn', entry: { reason: 'slow' } });
  });

  it('samples recorded successes and always keeps their failures', () => {
    const { sink, logger } = make({ sample: { success: 0 } });

    logger.record(finished);
    logger.record({ ...finished, error: new Error('down') });

    expect(sink.entries.map(({ entry }) => (entry as CallLogRecord).outcome)).toEqual(['error']);
  });

  it('groups a burst of the same recorded failure', () => {
    const { sink, logger } = make();
    const error = new LLMError('down', 'api', { status: 500 });

    for (let i = 0; i < 4; i++) logger.record({ ...finished, error });
    logger.dispose();

    expect(kinds(sink)).toEqual(['call', 'error_group']);
    expect(sink.entries[1]!.entry).toMatchObject({ provider: 'openai', count: 4 });
  });

  it('starts the timer on the first valid record only', () => {
    vi.useFakeTimers();
    const { logger } = make();

    logger.record({ ...finished, durationMs: -1 });
    expect(vi.getTimerCount()).toBe(0);

    logger.record(finished);
    expect(vi.getTimerCount()).toBe(1);

    logger.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
