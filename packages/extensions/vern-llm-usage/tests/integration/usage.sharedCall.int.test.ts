import { createStateKey, VernLLM, type VernLLMMiddleware, type WireStreamChunk } from 'vern-llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usageMiddleware } from '../../src/index.js';
import {
  costProbe,
  createMockClient,
  createMockStreamingClient,
  daysAgo,
  spyStore,
  textResponse,
} from '../helpers.js';

// 1,000 + 1,000 tokens at $1 per 1M.
const tokens = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
const SPEND = 0.002;

const call = { userContent: 'q', jsonMode: false as const, context: { t: 'a' } };
const params = (extra: object = {}) => ({ cacheKey: 'k', ttl: 1000, call, ...extra });

/** A provider that answers when told to, and rejects when its request is aborted. */
function heldClient(
  answer: () => ReturnType<typeof textResponse> = () => textResponse('a', tokens),
) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const mock = createMockClient([
    async (_params, signal) => {
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        ),
      ]);
      return answer();
    },
  ]);
  return { ...mock, open: () => open() };
}

function setup(
  client: ConstructorParameters<typeof VernLLM>[0]['client'],
  extra: VernLLMMiddleware[] = [],
) {
  const spy = spyStore();
  const probe = costProbe();
  const usage = usageMiddleware({
    prices: { m: { input: 1, output: 1 } },
    pricesAsOf: daysAgo(1),
    logger: 'silent',
    attribute: ['t'],
    budgets: [{ key: 't', limitUsd: 1, per: 'day' }],
    store: spy.store,
  });
  const llm = new VernLLM({
    client,
    model: 'm',
    maxRetries: 0,
    logger: 'silent',
    middleware: [probe.middleware, usage, ...extra],
  });
  const budget = async (t = 'a') => (await usage.remaining({ t }))[0]!;
  return { llm, usage, spy, budget, fields: probe.fields };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const aborted = { type: 'aborted' };

// The daily budget must not change windows mid test. Timers stay real, for the deadlines.
beforeEach(
  () => void vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-15T12:00:00Z') }),
);
afterEach(() => void vi.useRealTimers());

describe('a cachedCall caller that leaves a shared call', () => {
  it('charges the first caller, not the joiner that stays, when it aborts', async () => {
    const mock = heldClient();
    const { llm, usage, spy, budget } = setup(mock.client);
    const leaver = new AbortController();

    const leader = llm.cachedCall(params({ signal: leaver.signal }));
    // Only once the leader has started the shared request.
    await tick();
    const joiner = llm.cachedCall(params({ call: { ...call, context: { t: 'b' } } }));
    await tick();
    leaver.abort();
    await expect(leader).rejects.toMatchObject(aborted);

    // The hold stays while the provider call runs for the joiner.
    expect((await budget()).reserved).toBeGreaterThan(0);

    mock.open();
    await expect(joiner).resolves.toBe('a');
    await tick();

    expect(mock.calls).toHaveLength(1);
    expect(usage.totals({ t: 'a' })).toMatchObject({
      estimatedCostUsd: SPEND,
      calls: 1,
      joins: 0,
    });
    expect(usage.totals({ t: 'b' })).toMatchObject({ estimatedCostUsd: 0, calls: 1, joins: 1 });
    expect(await budget('a')).toMatchObject({ spent: SPEND, reserved: 0 });
    expect(await budget('b')).toMatchObject({ spent: 0, reserved: 0 });
    expect(spy.log().filter((entry) => entry === 'commit')).toHaveLength(1);
    expect(spy.open()).toBe(0);
  });

  it('charges the shared call when the first caller passes its deadline', async () => {
    const mock = heldClient();
    const { llm, budget, spy } = setup(mock.client);

    const leader = llm.cachedCall(params({ call: { ...call, deadlineMs: 10 } }));
    // Only once the leader has started the shared request.
    await tick();
    const joiner = llm.cachedCall(params());
    await expect(leader).rejects.toMatchObject({ code: 'deadline_exceeded' });
    mock.open();
    await joiner;
    await tick();

    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
    expect(spy.open()).toBe(0);
  });

  it('keeps the first hold as spend, once, when every caller aborts a sent request', async () => {
    const mock = heldClient();
    const { llm, usage, spy, budget } = setup(mock.client);
    const first = new AbortController();
    const second = new AbortController();

    const leader = llm.cachedCall(params({ signal: first.signal }));
    leader.catch(() => {});
    // Only once the leader has started the shared request.
    await tick();
    const joiner = llm.cachedCall(params({ signal: second.signal }));
    await tick();
    const hold = spy.reserved()[0]!.amount.nanoUsd / 1e9;
    first.abort();
    await expect(leader).rejects.toMatchObject(aborted);
    second.abort();
    await expect(joiner).rejects.toMatchObject(aborted);
    await tick();

    expect(usage.totals({ t: 'a' })).toMatchObject({ estimatedCostUsd: 0, calls: 2 });
    expect(usage.totals().unknownSpendCalls).toBe(1);
    expect(await budget()).toMatchObject({ spent: hold, reserved: 0 });
    expect(spy.open()).toBe(0);
  });

  it('frees the hold when every caller leaves before the request is sent', async () => {
    let release!: () => void;
    const queued = new Promise<void>((resolve) => (release = resolve));
    const mock = heldClient();
    const slowTransform: VernLLMMiddleware = {
      name: 'slow',
      transform: async () => (await queued, {}),
    };
    const { llm, budget, spy } = setup(mock.client, [slowTransform]);
    const first = new AbortController();

    const leader = llm.cachedCall(params({ signal: first.signal }));
    await tick();
    first.abort();
    await expect(leader).rejects.toMatchObject(aborted);
    release();
    await vi.waitFor(() => expect(spy.open()).toBe(0));

    expect(mock.calls).toHaveLength(0);
    expect(await budget()).toMatchObject({ spent: 0, reserved: 0 });
  });

  it('charges a call that fails after the first caller left', async () => {
    // Usage with no content: billed, then rejected.
    const mock = heldClient(() => textResponse('', tokens));
    const { llm, budget, usage, spy } = setup(mock.client);
    const leaver = new AbortController();

    const leader = llm.cachedCall(params({ signal: leaver.signal }));
    // Only once the leader has started the shared request.
    await tick();
    const joiner = llm.cachedCall(params());
    await tick();
    leaver.abort();
    await expect(leader).rejects.toMatchObject(aborted);
    mock.open();
    await expect(joiner).rejects.toMatchObject({ code: 'empty_response' });
    await tick();

    expect(usage.totals().wastedUsd).toBe(SPEND);
    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
    expect(spy.open()).toBe(0);
  });

  it('charges the shared call a rerun beat, after the rerun answered this caller', async () => {
    let openShared!: () => void;
    const held = new Promise<void>((resolve) => (openShared = resolve));
    const mock = createMockClient([
      async () => (await held, textResponse('slow', tokens)),
      textResponse('fast', tokens),
    ]);
    // Hedges like the hedge extension: starts a second chain and returns it.
    const key = createStateKey<boolean>('hedged');
    const hedge: VernLLMMiddleware = {
      name: 'hedge',
      reruns: true,
      wrap: async (_request, next, ctx) => {
        if (ctx.state.get(key)) return next();
        ctx.state.set(key, true);
        const main = next();
        main.catch(() => {});
        await tick();
        return next.again!();
      },
    };
    const { llm, budget, fields, spy } = setup(mock.client, [hedge]);

    // Holds the shared call open for another caller, without a hedge of its own.
    const leader = llm.cachedCall(params());
    // Only once the leader has started the shared request.
    await tick();
    const joiner = llm.cachedCall(params({ call: { ...call, state: [[key, true]] } }));
    await expect(leader).resolves.toBe('fast');
    expect(fields[0]).toMatchObject({ estimatedCostUsd: SPEND });
    openShared();
    await expect(joiner).resolves.toBe('slow');
    await tick();

    expect(await budget()).toMatchObject({ spent: 2 * SPEND, reserved: 0 });
    expect(spy.open()).toBe(0);
  });
});

/** A stream that sends a delta, then waits to be told to finish. */
function heldStream() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const mock = createMockStreamingClient((signal) =>
    (async function* (): AsyncIterable<WireStreamChunk> {
      yield { type: 'text-delta', delta: 'he' };
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
        ),
      ]);
      yield { type: 'text-delta', delta: 'llo' };
      yield { type: 'usage', usage: tokens };
    })(),
  );
  return { ...mock, open: () => open() };
}

const streamed = (extra: object = {}) => params({ call: { ...call, stream: true }, ...extra });

describe('a cachedCall stream caller that leaves', () => {
  it.each([
    ['breaks out of chunks', 'break'],
    ['aborts', 'abort'],
  ])('charges the real spend once when the first caller %s', async (_label, how) => {
    const mock = heldStream();
    const { llm, usage, budget, spy } = setup(mock.client);
    const leaver = new AbortController();

    const leader = await llm.cachedCall(streamed({ signal: leaver.signal }) as never);
    const joiner = await llm.cachedCall(streamed() as never);
    const leaderResult = (leader as { finalResult: Promise<unknown> }).finalResult;
    leaderResult.catch(() => {});

    const read = async () => {
      for await (const _chunk of (leader as { chunks: AsyncIterable<unknown> }).chunks) {
        if (how === 'break') break;
        leaver.abort();
      }
    };
    await read().catch(() => {});
    await expect(leaderResult).rejects.toMatchObject(aborted);
    expect((await budget()).reserved).toBeGreaterThan(0);

    mock.open();
    await expect((joiner as { finalResult: Promise<unknown> }).finalResult).resolves.toBe('hello');
    await tick();

    expect(usage.totals()).toMatchObject({ estimatedCostUsd: SPEND, unknownSpendCalls: 0 });
    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
    expect(spy.open()).toBe(0);
  });

  it('frees the hold of a stream joiner that aborts, since it sent nothing', async () => {
    const mock = heldStream();
    const { llm, usage, budget, spy } = setup(mock.client);
    const leaver = new AbortController();

    const leader = (await llm.cachedCall(streamed() as never)) as {
      finalResult: Promise<unknown>;
    };
    const joiner = (await llm.cachedCall(
      streamed({
        call: { ...call, stream: true, context: { t: 'b' } },
        signal: leaver.signal,
      }) as never,
    )) as { finalResult: Promise<unknown> };
    leaver.abort();
    await expect(joiner.finalResult).rejects.toMatchObject(aborted);
    mock.open();
    await leader.finalResult;
    await tick();

    expect(await budget('a')).toMatchObject({ spent: SPEND, reserved: 0 });
    expect(await budget('b')).toMatchObject({ spent: 0, reserved: 0 });
    expect(usage.totals().unknownSpendCalls).toBe(0);
    expect(spy.open()).toBe(0);
  });

  it('keeps the first hold as spend when every caller of its stream leaves', async () => {
    const mock = heldStream();
    const { llm, usage, budget, spy } = setup(mock.client);
    const first = new AbortController();
    const second = new AbortController();

    const leader = (await llm.cachedCall(streamed({ signal: first.signal }) as never)) as {
      finalResult: Promise<unknown>;
    };
    leader.finalResult.catch(() => {});
    const hold = (await budget()).reserved;
    const joiner = llm.cachedCall(params({ signal: second.signal }));
    await tick();
    first.abort();
    await tick();
    second.abort();
    await expect(joiner).rejects.toMatchObject(aborted);
    await vi.waitFor(() => expect(spy.open()).toBe(0));

    expect(await budget()).toMatchObject({ spent: hold, reserved: 0 });
    expect(usage.totals().unknownSpendCalls).toBe(1);
  });
});
