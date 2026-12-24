import { VernLLM } from 'vern-llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryUsageStore, usageMiddleware, type UsageStore } from '../../src/index.js';
import {
  captureLogger,
  createMockClient,
  createMockStreamingClient,
  daysAgo,
  textResponse,
} from '../helpers.js';

// 1,000 + 1,000 tokens at $1 per 1M.
const tokens = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
const SPEND = 0.002;
const call = { userContent: 'q', jsonMode: false as const, context: { t: 'a' } };

const STORE_TIMEOUT_MS = 30;

// Midday, so no call and the budget read after it fall on different UTC days.
beforeEach(() => void vi.useFakeTimers({ now: new Date('2026-01-15T12:00:00Z') }));
afterEach(() => void vi.useRealTimers());

/** What `pending` settles to once `ms` pass. */
async function after<T>(ms: number, pending: Promise<T>): Promise<T> {
  // Observed at once, since it can reject while the clock moves.
  pending.catch(() => {});
  await vi.advanceTimersByTimeAsync(ms);
  return pending;
}

/** What `pending` settles to once the wait for the store has ended. */
const timedOut = <T>(pending: Promise<T>) => after(STORE_TIMEOUT_MS, pending);

type Method = 'reserve' | 'commit' | 'release' | 'read';

/** A memory store whose `stalled` methods answer only once told to, or fail with `error`. */
function stallingStore(...stalled: Method[]) {
  const inner = memoryUsageStore();
  const open = new Set<string>();
  const waiting: ((error?: Error) => void)[] = [];
  const later = <T>(method: Method, run: () => T): T | Promise<T> =>
    stalled.includes(method)
      ? new Promise<T>((resolve, reject) =>
          waiting.push((error) => (error ? reject(error) : resolve(run()))),
        )
      : run();

  const store: UsageStore = {
    reserve: (scopes, amount, ttlMs) =>
      later('reserve', () => {
        const outcome = inner.reserve(scopes, amount, ttlMs) as { ok: boolean; id?: string };
        if (outcome.ok) open.add(outcome.id!);
        return outcome as never;
      }),
    commit: (id, actual) =>
      later('commit', () => {
        open.delete(id);
        return inner.commit(id, actual) as boolean;
      }),
    release: (id) =>
      later('release', () => {
        open.delete(id);
        void inner.release(id);
      }),
    read: (scope) => later('read', () => inner.read(scope) as never),
  };

  /** Lets every stalled call land, or fail with `error`, and waits for what follows. */
  const answer = async (error?: Error) => {
    stalled.length = 0;
    waiting.splice(0).forEach((finish) => finish(error));
    await vi.advanceTimersByTimeAsync(0);
  };

  return { store, answer, open: () => open.size };
}

function setup(
  store: UsageStore,
  options: object = {},
  client = createMockClient([textResponse('a', tokens)]),
) {
  const log = captureLogger();
  const usage = usageMiddleware({
    prices: { m: { input: 1, output: 1 } },
    pricesAsOf: daysAgo(1),
    logger: log.logger,
    attribute: ['t'],
    budgets: [{ key: 't', limitUsd: 1, per: 'day' }],
    storeTimeoutMs: STORE_TIMEOUT_MS,
    store,
    ...options,
  });
  const llm = new VernLLM({
    client: client.client,
    model: 'm',
    maxRetries: 0,
    logger: 'silent',
    middleware: [usage],
  });
  const budget = async () => (await usage.remaining({ t: 'a' }))[0]!;
  return { llm, usage, log, budget, client };
}

/** Longer than a test waits, so only the signal or the deadline can end the wait. */
const SLOW = { storeTimeoutMs: 60_000 };

/** Like `AbortSignal.timeout`, which ignores the fake clock. */
function abortedAfter(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

describe('a store that stalls on reserve', () => {
  it.each([
    ['deadlineMs', () => ({ deadlineMs: 10 }), { code: 'deadline_exceeded' }],
    ['signal', () => ({ signal: abortedAfter(10) }), { type: 'aborted' }],
  ])(
    'does not outlast the %s, and frees the hold that lands late',
    async (_label, extra, error) => {
      const stall = stallingStore('reserve');
      const { llm, client } = setup(stall.store, { ...SLOW, onStoreError: 'deny' });

      await expect(after(10, llm.call({ ...call, ...extra() }))).rejects.toMatchObject(error);
      expect(client.calls).toHaveLength(0);

      await stall.answer();
      expect(stall.open()).toBe(0);
    },
  );

  it('sends the call unmetered after storeTimeoutMs, and frees the late hold', async () => {
    const stall = stallingStore('reserve');
    const { llm, budget, log } = setup(stall.store);

    await expect(timedOut(llm.call(call))).resolves.toBe('a');
    await stall.answer();

    expect(stall.open()).toBe(0);
    expect(await budget()).toMatchObject({ spent: 0, reserved: 0 });
    expect(log.errors()).toEqual(['[VernLLM] usage: reserve failed']);
  });

  it('rejects the call after storeTimeoutMs when onStoreError is deny', async () => {
    const stall = stallingStore('reserve');
    const { llm, client } = setup(stall.store, { onStoreError: 'deny' });

    await expect(timedOut(llm.call(call))).rejects.toMatchObject({
      code: 'budget_exceeded',
      cause: { message: 'usage store did not answer within 30ms' },
    });
    expect(client.calls).toHaveLength(0);
  });

  it('logs a reserve that fails late', async () => {
    const stall = stallingStore('reserve');
    const { llm, log } = setup(stall.store);

    await timedOut(llm.call(call));
    await stall.answer(new Error('late'));

    expect(log.errors()).toHaveLength(2);
  });

  it('frees nothing when the late answer is a refusal', async () => {
    const stall = stallingStore('reserve');
    const { llm, log } = setup(stall.store, {
      budgets: [{ key: 't', limitUsd: 1e-9, per: 'day' }],
    });

    await timedOut(llm.call(call));
    await stall.answer();

    expect(log.errors()).toHaveLength(1);
  });
});

describe('a store that stalls after the answer arrived', () => {
  it('returns the answer after storeTimeoutMs and records the spend later', async () => {
    const stall = stallingStore('commit');
    const { llm, budget, usage, log } = setup(stall.store);

    await expect(timedOut(llm.call(call))).resolves.toBe('a');
    expect(usage.totals().estimatedCostUsd).toBe(SPEND);
    expect((await budget()).spent).toBe(0);

    await stall.answer();
    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
    expect(log.errors()).toEqual(['[VernLLM] usage: commit failed']);
  });

  it('returns the answer once deadlineMs passes', async () => {
    const stall = stallingStore('commit');
    const { llm } = setup(stall.store, SLOW);

    await expect(after(20, llm.call({ ...call, deadlineMs: 20 }))).resolves.toBe('a');
  });

  it('logs a commit that fails late', async () => {
    const stall = stallingStore('commit');
    const { llm, log } = setup(stall.store);

    await timedOut(llm.call(call));
    await stall.answer(new Error('late'));

    expect(log.errors()).toHaveLength(2);
  });

  it('does not hold a failed call for a stalled release', async () => {
    const stall = stallingStore('release');
    const { llm, log } = setup(stall.store, {}, createMockClient([new Error('down')]));

    await expect(timedOut(llm.call(call))).rejects.toThrow('LLM request failed');
    await stall.answer();

    expect(stall.open()).toBe(0);
    expect(log.errors()).toEqual(['[VernLLM] usage: release failed']);
  });

  it('does not hold the answer for a stalled warning read', async () => {
    const stall = stallingStore('read');
    const { llm, log, budget } = setup(stall.store, { warnAt: 0.5 });

    await expect(timedOut(llm.call(call))).resolves.toBe('a');

    // The commit landed, so only the check is reported.
    await stall.answer();
    expect((await budget()).spent).toBe(SPEND);
    expect(log.errors()).toEqual(['[VernLLM] usage: warning failed']);
  });

  it('records a stream whose commit lands late', async () => {
    const stall = stallingStore('commit');
    const { client } = createMockStreamingClient([
      { type: 'text-delta', delta: 'a' },
      { type: 'usage', usage: tokens },
    ]);
    const { llm, budget } = setup(stall.store, {}, { client, calls: [] });

    const { finalResult } = await llm.call({ ...call, stream: true });
    await expect(finalResult).resolves.toBe('a');
    await vi.waitFor(async () => {
      await stall.answer();
      expect((await budget()).spent).toBe(SPEND);
    });
  });
});

describe('flush', () => {
  it('waits for the commit a returned call left behind', async () => {
    const stall = stallingStore('commit');
    const { llm, usage, budget } = setup(stall.store);
    await timedOut(llm.call(call));

    let flushed = false;
    const flushing = usage.flush().then(() => (flushed = true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(flushed).toBe(false);

    await stall.answer();
    await flushing;
    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
  });

  it('resolves when the write it waits for fails, and at once with nothing pending', async () => {
    const stall = stallingStore('commit');
    const { llm, usage, log } = setup(stall.store);
    await expect(usage.flush()).resolves.toBeUndefined();
    await timedOut(llm.call(call));

    const flushing = usage.flush();
    await stall.answer(new Error('late'));

    await expect(flushing).resolves.toBeUndefined();
    expect(log.errors()).toHaveLength(2);
    await expect(usage.flush()).resolves.toBeUndefined();
  });
});

describe('a standalone hold on a stalled store', () => {
  const targets = [{ name: 'openai', model: 'm' }];
  const report = { model: 'm', promptTokens: 1000, completionTokens: 1000 };

  it('reports settle as not stored, and a retry finds it landed', async () => {
    const stall = stallingStore('commit');
    const { usage } = setup(stall.store);
    const hold = await usage.reserve({ targets, context: { t: 'a' } });

    await expect(timedOut(usage.settle(hold, report))).resolves.toMatchObject({ stored: false });
    await stall.answer();
    await expect(usage.settle(hold, report)).resolves.toMatchObject({ stored: true });
  });

  it('joins the commit still in flight instead of starting another', async () => {
    const stall = stallingStore('commit');
    const commit = vi.spyOn(stall.store, 'commit');
    const { usage, budget } = setup(stall.store);
    const hold = await usage.reserve({ targets, context: { t: 'a' } });

    for (let i = 0; i < 3; i++) {
      await expect(timedOut(usage.settle(hold, report))).resolves.toMatchObject({ stored: false });
    }
    expect(commit).toHaveBeenCalledTimes(1);

    await stall.answer();
    await expect(usage.settle(hold, report)).resolves.toMatchObject({ stored: true });
    expect(commit).toHaveBeenCalledTimes(1);
    expect((await budget()).spent).toBeCloseTo(SPEND);
  });

  it('writes again only once the commit in flight has failed', async () => {
    const stall = stallingStore('commit');
    const commit = vi.spyOn(stall.store, 'commit');
    const { usage } = setup(stall.store);
    const hold = await usage.reserve({ targets, context: { t: 'a' } });
    await timedOut(usage.settle(hold, report));

    await stall.answer(new Error('store down'));
    await expect(usage.settle(hold, report)).resolves.toMatchObject({ stored: true });

    expect(commit).toHaveBeenCalledTimes(2);
  });

  it('rejects a stalled reserve when onStoreError is deny', async () => {
    const stall = stallingStore('reserve');
    const { usage } = setup(stall.store, { onStoreError: 'deny' });

    await expect(timedOut(usage.reserve({ targets, context: { t: 'a' } }))).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
  });
});
