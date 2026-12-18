import { LLMError, VernLLM } from 'vern-llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usageMiddleware, type UsageStore } from '../../src/index.js';
import {
  captureLogger,
  createMockClient,
  createMockStreamingClient,
  daysAgo,
  spyStore,
  textResponse,
} from '../helpers.js';

const prices = { 'gpt-6-sol': { input: 2, output: 10 } };
const spent = { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 };
const call = { userContent: 'hi', jsonMode: false as const, context: { tenantId: 'acme' } };

function setup(
  store: UsageStore,
  onStoreError?: 'allow' | 'deny',
  response = textResponse('ok', spent),
) {
  const { logger, errors } = captureLogger();
  const { client, calls } = createMockClient([response]);
  const llm = new VernLLM({
    client,
    model: 'gpt-6-sol',
    maxRetries: 0,
    logger: 'silent',
    defaultMaxTokens: 50,
    middleware: [
      usageMiddleware({
        prices,
        pricesAsOf: daysAgo(1),
        attribute: ['tenantId'],
        budgets: [{ key: 'tenantId', limitTokens: 1_000, per: 'day' }],
        store,
        onStoreError,
        logger,
      }),
    ],
  });
  return { llm, calls, errors };
}

const failing = (method: keyof UsageStore): UsageStore => {
  const base = spyStore().store;
  return {
    ...base,
    [method]: () => {
      throw new Error(`${method} is down`);
    },
  } as UsageStore;
};

describe('store failures', () => {
  it('sends the call unmetered and logs it when the store fails and onStoreError is allow', async () => {
    const { llm, calls, errors } = setup(failing('reserve'));

    await expect(llm.call(call)).resolves.toBe('ok');

    expect(calls).toHaveLength(1);
    expect(errors()).toEqual(['[VernLLM] usage: reserve failed']);
  });

  it('rejects like an exceeded budget, with the cause, when onStoreError is deny', async () => {
    const { llm, calls } = setup(failing('reserve'), 'deny');

    const error = await llm.call(call).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LLMError);
    expect(error).toMatchObject({ type: 'quota_exceeded', code: 'budget_exceeded' });
    expect((error as LLMError).cause).toMatchObject({ message: 'reserve is down' });
    expect(calls).toHaveLength(0);
  });

  it.each(['commit', 'release'] as const)('never breaks a call when %s throws', async (method) => {
    // `commit` settles a call that reported usage, `release` frees one that reported none.
    const response = method === 'commit' ? textResponse('ok', spent) : textResponse('ok');
    const { llm, errors } = setup(failing(method), undefined, response);

    await expect(llm.call(call)).resolves.toBe('ok');

    expect(errors()).toEqual([`[VernLLM] usage: ${method} failed`]);
  });

  it('never breaks a stream when commit throws', async () => {
    const { logger, errors } = captureLogger();
    const llm = new VernLLM({
      client: createMockStreamingClient([
        { type: 'text-delta', delta: 'hi' },
        { type: 'usage', usage: spent },
      ]).client,
      model: 'gpt-6-sol',
      maxRetries: 0,
      logger: 'silent',
      defaultMaxTokens: 50,
      middleware: [
        usageMiddleware({
          prices,
          pricesAsOf: daysAgo(1),
          attribute: ['tenantId'],
          budgets: [{ key: 'tenantId', limitTokens: 1_000, per: 'day' }],
          store: failing('commit'),
          logger,
        }),
      ],
    });

    const stream = await llm.call({ ...call, stream: true as const });
    for await (const chunk of stream.chunks) void chunk;

    await expect(stream.finalResult).resolves.toBe('hi');
    expect(errors()).toEqual(['[VernLLM] usage: commit failed']);
  });

  it('never breaks a call when an asynchronous commit rejects', async () => {
    const rejecting: UsageStore = {
      ...spyStore().store,
      commit: async () => {
        throw new Error('commit down');
      },
    };
    const { llm, errors } = setup(rejecting);

    await expect(llm.call(call)).resolves.toBe('ok');

    expect(errors()).toEqual(['[VernLLM] usage: commit failed']);
  });

  it('never breaks a call when an asynchronous release rejects', async () => {
    const rejecting: UsageStore = {
      ...spyStore().store,
      release: async () => {
        throw new Error('release down');
      },
    };
    // No usage in the response, so the hold is released instead of committed.
    const { llm, errors } = setup(rejecting, undefined, textResponse('ok'));

    await expect(llm.call(call)).resolves.toBe('ok');

    expect(errors()).toEqual(['[VernLLM] usage: release failed']);
  });

  it('accepts a store that answers asynchronously', async () => {
    const spy = spyStore();
    const slow: UsageStore = {
      reserve: async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return spy.store.reserve(...args);
      },
      commit: spy.store.commit,
      release: spy.store.release,
      read: spy.store.read,
    };
    const { llm } = setup(slow);

    await expect(llm.call(call)).resolves.toBe('ok');
    expect(spy.open()).toBe(0);
  });
});

it('reports a VernLLM call whose spend the store could not add, without failing the call', async () => {
  const spy = spyStore();
  const { llm, errors } = setup({ ...spy.store, commit: () => false });

  await expect(llm.call(call)).resolves.toBeDefined();

  expect(errors()).toEqual(['[VernLLM] usage: commit failed']);
});

describe('store failures outside VernLLM', () => {
  // One fixed day, so a daily budget's reserve and settle can never straddle midnight.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const targets = [{ name: 'primary', model: 'gpt-6-sol' }];
  const standalone = (store: UsageStore, onStoreError?: 'allow' | 'deny') => {
    const { logger, errors } = captureLogger();
    const usage = usageMiddleware({
      prices,
      pricesAsOf: daysAgo(1),
      attribute: ['tenantId'],
      budgets: [{ key: 'tenantId', limitTokens: 1_000, per: 'day' }],
      store,
      onStoreError,
      logger,
    });
    return { usage, errors };
  };

  it('lets the call go unmetered under allow, and still counts it in the totals', async () => {
    const { usage, errors } = standalone(failing('reserve'));

    const hold = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    await usage.settle(hold, { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 });

    expect(hold.scopes).toEqual([]);
    expect(usage.totals({ tenantId: 'acme' }).calls).toBe(1);
    expect(errors()).toEqual(['[VernLLM] usage: reserve failed']);
  });

  it('rejects like an exceeded budget, with the cause, under deny', async () => {
    const { usage } = standalone(failing('reserve'), 'deny');

    const error = await usage
      .reserve({ targets, context: { tenantId: 'acme' } })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LLMError);
    expect(error).toMatchObject({ code: 'budget_exceeded', cause: new Error('reserve is down') });
  });

  it('never throws from settle or release when the store does, and says it did not store', async () => {
    const commit = standalone(failing('commit'));
    const release = standalone(failing('release'));
    const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };

    await expect(
      commit.usage.settle(
        await commit.usage.reserve({ targets, context: { tenantId: 'acme' } }),
        report,
      ),
    ).resolves.toEqual({
      fields: expect.objectContaining({ estimatedCostUsd: 0.00052 }),
      stored: false,
    });
    await expect(
      release.usage.release(
        await release.usage.reserve({ targets, context: { tenantId: 'acme' } }),
      ),
    ).resolves.toEqual({ fields: expect.objectContaining({ estimatedCostUsd: 0 }), stored: false });
    expect(commit.errors()).toEqual(['[VernLLM] usage: commit failed']);
    expect(release.errors()).toEqual(['[VernLLM] usage: release failed']);
  });

  it('reports a store that no longer had the hold, and does not retry what cannot apply', async () => {
    const spy = spyStore();
    let commits = 0;
    // Says the hold is gone, as a store does once an expired hold was forgotten.
    const forgetful: UsageStore = {
      ...spy.store,
      commit: () => {
        commits++;
        return false;
      },
    };
    const { usage, errors } = standalone(forgetful);
    const hold = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };

    expect(await usage.settle(hold, report)).toMatchObject({ stored: false });
    expect(await usage.settle(hold)).toEqual({ fields: {}, stored: false });

    expect(commits).toBe(1);
    expect(errors()).toEqual(['[VernLLM] usage: commit failed']);
  });

  /** A store whose commit answers on a later turn of the event loop, failing its first `down`. */
  // Fails the first `down` commits before they reach the store, then loses the reply of `lost` more.
  const networked = (down: number, lost = 0) => {
    const spy = spyStore();
    const commits: unknown[] = [];
    const store: UsageStore = {
      ...spy.store,
      commit: (id, amount) =>
        new Promise((resolve, reject) =>
          setTimeout(() => {
            commits.push(amount);
            if (down-- > 0) return reject(new Error('commit is down'));
            const applied = spy.store.commit(id, amount);
            if (lost-- > 0) reject(new Error('reply lost'));
            else resolve(applied);
          }, 5),
        ),
    };
    return { spy, store, commits };
  };
  const spentOf = async (spy: ReturnType<typeof spyStore>) =>
    (await spy.store.read(spy.reserved()[0]!.scopes[0]!)).spent;

  it('shares one retry between overlapping calls, so the spend is stored once and stays stored', async () => {
    const { spy, store, commits } = networked(1);
    const { usage } = standalone(store);
    const hold = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };
    expect(await usage.settle(hold, report)).toMatchObject({ stored: false });

    const retried = await Promise.all([usage.settle(hold), usage.release(hold)]);

    expect(retried).toEqual([
      { fields: {}, stored: true },
      { fields: {}, stored: true },
    ]);
    expect(await usage.settle(hold)).toEqual({ fields: {}, stored: true });
    expect(commits).toHaveLength(2);
    expect(await spentOf(spy)).toEqual({ nanoUsd: 520_000, tokens: 100 });
  });

  it('confirms a retry whose first write landed but lost its reply, with the default store', async () => {
    const { spy, store, commits } = networked(0, 1);
    const { usage } = standalone(store);
    const hold = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };
    expect(await usage.settle(hold, report)).toMatchObject({ stored: false });

    expect(await usage.settle(hold)).toEqual({ fields: {}, stored: true });

    expect(commits).toHaveLength(2);
    expect(await spentOf(spy)).toEqual({ nanoUsd: 520_000, tokens: 100 });
  });

  it('answers a call that overlaps the first write with that write, not a guess', async () => {
    const { spy, store, commits } = networked(0);
    const { usage } = standalone(store);
    const hold = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };

    const [first, second] = await Promise.all([usage.settle(hold, report), usage.settle(hold)]);

    expect(first).toMatchObject({ fields: { estimatedCostUsd: 0.00052 }, stored: true });
    expect(second).toEqual({ fields: {}, stored: true });
    expect(commits).toHaveLength(1);
    expect(await spentOf(spy)).toEqual({ nanoUsd: 520_000, tokens: 100 });
  });

  it('retries only the store write when the hold is ended again, with the first amount', async () => {
    const spy = spyStore();
    let down = 2;
    const commits: unknown[] = [];
    // Fails its first two commits, then recovers.
    const flaky: UsageStore = {
      ...spy.store,
      commit: (id, amount) => {
        commits.push(amount);
        if (down-- > 0) throw new Error('commit is down');
        return spy.store.commit(id, amount);
      },
    };
    const { usage } = standalone(flaky);
    const hold = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };

    expect(await usage.settle(hold, report)).toMatchObject({ stored: false });
    // Still down: another retry, and its new arguments are ignored.
    expect(await usage.settle(hold, { ...report, promptTokens: 9_000 })).toEqual({
      fields: {},
      stored: false,
    });
    expect(await usage.release(hold)).toEqual({ fields: {}, stored: true });
    expect(await usage.settle(hold, report)).toEqual({ fields: {}, stored: true });

    expect(commits).toEqual([commits[0], commits[0], commits[0]]);
    expect((await spy.store.read(spy.reserved()[0]!.scopes[0]!)).spent).toEqual({
      nanoUsd: 520_000,
      tokens: 100,
    });
    expect(usage.totals({ tenantId: 'acme' })).toMatchObject({
      calls: 1,
      estimatedCostUsd: 0.00052,
    });
  });
});
