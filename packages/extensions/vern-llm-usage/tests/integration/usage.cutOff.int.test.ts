import {
  createStateKey,
  LLMError,
  VernLLM,
  type AttemptContext,
  type VernLLMMiddleware,
  type WireStreamChunk,
} from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import { usageMiddleware } from '../../src/index.js';
import {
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
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

type Options = ConstructorParameters<typeof VernLLM>[0];

function setup(options: Omit<Options, 'model'>) {
  const spy = spyStore();
  const usage = usageMiddleware({
    prices: { m: { input: 1, output: 1 } },
    pricesAsOf: daysAgo(1),
    logger: 'silent',
    attribute: ['t'],
    budgets: [{ key: 't', limitUsd: 1, per: 'day' }],
    store: spy.store,
  });
  const llm = new VernLLM({
    model: 'm',
    maxRetries: 0,
    baseDelayMs: 0,
    // Holds more than one answer spends, so keeping the hold shows.
    defaultMaxTokens: 5000,
    logger: 'silent',
    ...options,
    middleware: [usage, ...(options.middleware ?? [])],
  });
  const budget = async () => (await usage.remaining({ t: 'a' }))[0]!;
  /** What the one call held, in USD. */
  const hold = () => spy.reserved()[0]!.amount.nanoUsd / 1e9;
  return { llm, usage, spy, budget, hold };
}

/** A provider that never answers, and rejects when its request is aborted. */
const silent = (_params: unknown, signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
  );
/** One that never answers and ignores the signal. */
const deaf = () => new Promise<never>(() => {});
const failed = Object.assign(new Error('boom'), { status: 500 });

/** A stream that sends a delta and then nothing. */
const stalled = async function* (): AsyncIterable<WireStreamChunk> {
  yield { type: 'text-delta', delta: 'he' };
  await new Promise(() => {});
};
/** A stream the provider refuses to open. */
// eslint-disable-next-line require-yield
const refused = async function* (): AsyncIterable<WireStreamChunk> {
  throw failed;
};
const answered = async function* (): AsyncIterable<WireStreamChunk> {
  yield { type: 'text-delta', delta: 'hi' };
  yield { type: 'usage', usage: tokens };
};
type Streamed = { chunks: AsyncIterable<unknown>; finalResult: Promise<unknown> };
const read = async ({ chunks, finalResult }: Streamed) => {
  finalResult.catch(() => {});
  for await (const _chunk of chunks);
};

describe('a call cut off after its request was sent', () => {
  it.each([
    ['its deadline passes', { deadlineMs: 10 }, undefined, { code: 'deadline_exceeded' }],
    ['its request times out', {}, 10, { code: 'request_timeout' }],
  ])('keeps the hold as spend when %s', async (_label, extra, timeoutMs, error) => {
    const mock = createMockClient([silent]);
    const { llm, usage, budget, hold, spy } = setup({
      client: mock.client,
      ...(timeoutMs && { timeoutMs }),
    });

    await expect(llm.call({ ...call, ...extra })).rejects.toMatchObject(error);

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
    expect(usage.totals()).toMatchObject({ estimatedCostUsd: 0, unknownSpendCalls: 1 });
    expect(spy.open()).toBe(0);
  });

  it('keeps the hold when the caller aborts a client that ignores the signal', async () => {
    const mock = createMockClient([deaf]);
    const { llm, budget, hold } = setup({ client: mock.client, timeoutMs: 30 });
    const controller = new AbortController();

    const pending = llm.call({ ...call, signal: controller.signal });
    await tick();
    controller.abort();
    await expect(pending).rejects.toBeDefined();

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it('counts at least the hold when a retry answers after a request timed out', async () => {
    const mock = createMockClient([silent, textResponse('a', tokens)]);
    const { llm, budget, hold } = setup({ client: mock.client, maxRetries: 1, timeoutMs: 10 });

    await expect(llm.call(call)).resolves.toBe('a');

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it('keeps the hold when the primary times out and the fallback fails', async () => {
    const primary = createMockClient([silent]);
    const backup = createMockClient([failed]);
    const { llm, budget, hold } = setup({
      client: primary.client,
      timeoutMs: 10,
      fallback: [{ client: backup.client, model: 'm' }],
    });

    await expect(llm.call(call)).rejects.toBeDefined();

    expect(backup.calls).toHaveLength(1);
    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it('keeps the hold for a hedging loser still running when the winner answers', async () => {
    const mock = createMockClient([deaf, textResponse('fast', tokens)]);
    const hedge: VernLLMMiddleware = {
      name: 'hedge',
      reruns: true,
      wrap: async (_request, next) => {
        next().catch(() => {});
        await tick();
        return next.again!();
      },
    };
    const { llm, budget, hold } = setup({ client: mock.client, middleware: [hedge] });

    await expect(llm.call(call)).resolves.toBe('fast');

    expect(mock.calls).toHaveLength(2);
    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });
});

describe('requests a middleware outside usage reruns at once', () => {
  /** Starts a second chain in the same tick, and answers with whichever does. */
  const hedge: VernLLMMiddleware = {
    name: 'hedge',
    reruns: true,
    position: 'outermost',
    wrap: async (_request, next) => Promise.any([next(), next.again!()]),
  };

  it('keeps each hold when both time out', async () => {
    const mock = createMockClient([silent]);
    const { llm, budget, hold, spy } = setup({
      client: mock.client,
      timeoutMs: 10,
      middleware: [hedge],
    });

    await expect(llm.call(call)).rejects.toBeDefined();
    await tick(30);

    expect(mock.calls).toHaveLength(2);
    expect(await budget()).toMatchObject({ spent: 2 * hold(), reserved: 0 });
    expect(spy.open()).toBe(0);
  });

  it.each([false, true])('charges each its own answer (stream: %s)', async (stream) => {
    const mock = createMockClient([textResponse('a', tokens)]);
    const streaming = createMockStreamingClient(() => answered());
    const all: VernLLMMiddleware = {
      ...hedge,
      wrap: async (_request, next) => {
        const results = await Promise.all([next(), next.again!()]);
        if (stream) await Promise.all(results.map((result) => read(result.value as Streamed)));
        return results[0]!;
      },
    };
    const { llm, budget, spy } = setup({
      client: stream ? streaming.client : mock.client,
      middleware: [all],
    });

    await llm.call({ ...call, stream } as never);

    await vi.waitFor(() => expect(spy.open()).toBe(0));
    expect(await budget()).toMatchObject({ spent: 2 * SPEND, reserved: 0 });
  });

  it('counts a hedge started inside a later rerun towards that rerun', async () => {
    const failed500 = () => Promise.reject(Object.assign(new Error('boom'), { status: 500 }));
    const mock = createMockClient([failed500, failed500, failed500, textResponse('a', tokens)]);
    const fallback: VernLLMMiddleware = {
      name: 'fallback',
      reruns: true,
      position: 'outermost',
      wrap: async (_request, next) => next().catch(() => next.again!()),
    };
    const inner: VernLLMMiddleware = {
      ...hedge,
      position: undefined,
      wrap: async (_request, next) => {
        const first = next();
        first.catch(() => {});
        await tick(5);
        return next.again!();
      },
    };
    const { llm, budget, spy } = setup({ client: mock.client, middleware: [fallback, inner] });

    await llm.call(call);

    await vi.waitFor(() => expect(spy.open()).toBe(0));
    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
  });
});

describe('a chain started inside usage while a middleware outside it reruns', () => {
  /** Runs two branches and answers with the first, once the second ended if `settleFirst`. */
  const outer = (settleFirst: boolean): VernLLMMiddleware => ({
    name: 'outer',
    reruns: true,
    position: 'outermost',
    wrap: async (_request, next) => {
      const first = next();
      const second = next.again!();
      second
        .then((result) => (isStream(result.value) ? read(result.value) : undefined))
        .catch(() => {});
      if (settleFirst) await second.catch(() => {});
      return first;
    },
  });
  /** Retries the first branch in a chain of its own, and starts the second one late. */
  const inner: VernLLMMiddleware = {
    name: 'inner',
    reruns: true,
    wrap: async (_request, next, ctx) => {
      if (ctx.chain) {
        await tick(10);
        return next();
      }
      return next().catch(async () => {
        await tick(30);
        return next.again!();
      });
    },
  };
  const isStream = (value: unknown): value is Streamed =>
    typeof value === 'object' && value !== null && 'finalResult' in value;

  const run = async (
    stream: boolean,
    abort: boolean,
    settleFirst: boolean,
    steps: {
      plain: Parameters<typeof createMockClient>[0];
      streamed: (() => AsyncIterable<WireStreamChunk>)[];
    },
  ) => {
    const mock = createMockClient(steps.plain);
    let opened = 0;
    const streaming = createMockStreamingClient(() =>
      steps.streamed[Math.min(opened++, steps.streamed.length - 1)]!(),
    );
    const made = setup({
      client: stream ? streaming.client : mock.client,
      middleware: [outer(settleFirst), inner],
    });
    const controller = new AbortController();
    if (abort) setTimeout(() => controller.abort(), 80);

    await made.llm
      .call({ ...call, stream, signal: controller.signal } as never)
      .then((result) => (stream ? read(result as never as Streamed) : undefined))
      .catch(() => {});
    await vi.waitFor(() => expect(made.spy.open()).toBe(0));
    return made;
  };

  it.each([false, true])(
    'keeps the hold of the branch still running when aborted (stream: %s)',
    async (stream) => {
      const { budget, hold } = await run(stream, true, true, {
        plain: [failed, failed, silent],
        streamed: [refused, refused, stalled],
      });

      expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
    },
  );

  it.each([false, true])(
    'charges the answer to the branch still running (stream: %s)',
    async (stream) => {
      const { budget } = await run(stream, false, true, {
        plain: [failed, failed, textResponse('a', tokens)],
        streamed: [refused, refused, answered],
      });

      expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
    },
  );

  it.each([false, true])(
    'keeps both holds when both branches are running (stream: %s)',
    async (stream) => {
      const { budget, hold } = await run(stream, true, false, {
        plain: [failed, silent],
        streamed: [refused, stalled],
      });

      expect(await budget()).toMatchObject({ spent: 2 * hold(), reserved: 0 });
    },
  );

  it('charges a stream read to the end to the branch that returned it', async () => {
    const { budget, hold } = await run(true, true, false, {
      plain: [failed],
      streamed: [refused, stalled, answered],
    });

    expect(await budget()).toMatchObject({ spent: hold() + SPEND, reserved: 0 });
  });

  it('never reports to a branch whose budget was refused', async () => {
    const mock = createMockClient([failed, textResponse('a', tokens)]);
    const { llm, budget, spy } = setup({
      client: mock.client,
      // Each hold is $0.6 of the $1 budget, so the second branch is refused.
      defaultMaxTokens: 600_000,
      middleware: [outer(true), inner],
    });

    await llm.call(call);

    await vi.waitFor(() => expect(spy.open()).toBe(0));
    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
  });
});

describe('a call that ends before any request could be billed', () => {
  const nothing = { spent: 0, reserved: 0 };

  it('frees the hold when aborted in the limiter queue', async () => {
    const mock = createMockClient([silent]);
    const { llm, budget, spy, hold } = setup({
      client: mock.client,
      rateLimit: { maxConcurrent: 1 },
    });
    const first = new AbortController();
    const second = new AbortController();

    const running = llm.call({ ...call, signal: first.signal });
    await tick();
    const queued = llm.call({ ...call, signal: second.signal });
    await tick();
    second.abort();
    await expect(queued).rejects.toMatchObject({ type: 'aborted' });
    expect(await budget()).toMatchObject({ spent: 0, reserved: hold() });

    first.abort();
    await expect(running).rejects.toMatchObject({ type: 'aborted' });
    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
    expect(mock.calls).toHaveLength(1);
    expect(spy.open()).toBe(0);
  });

  it('frees the hold when the breaker is open', async () => {
    const mock = createMockClient([failed]);
    const { llm, budget } = setup({
      client: mock.client,
      circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    });

    await expect(llm.call(call)).rejects.toMatchObject({ status: 500 });
    await expect(llm.call(call)).rejects.toMatchObject({ type: 'circuit_open' });

    expect(await budget()).toMatchObject(nothing);
  });

  it.each(['outermost', 'innermost'] as const)(
    'frees the hold when the %s dispatch hook refuses the request',
    async (position) => {
      const mock = createMockClient([silent]);
      const refuse: VernLLMMiddleware = {
        name: 'refuse',
        position,
        dispatch: async () => {
          throw new Error('no');
        },
      };
      const { llm, budget } = setup({ client: mock.client, middleware: [refuse] });

      await expect(llm.call(call)).rejects.toMatchObject({ code: 'middleware_threw' });

      expect(mock.calls).toHaveLength(0);
      expect(await budget()).toMatchObject(nothing);
    },
  );

  it('frees the hold when aborted by a hook before the request goes out', async () => {
    const controller = new AbortController();
    // Refuses an aborted signal without sending, as a provider SDK does.
    const mock = createMockClient([
      async (_params, signal) => {
        signal.throwIfAborted();
        return textResponse('a', tokens);
      },
    ]);
    const abort: VernLLMMiddleware = {
      name: 'abort',
      position: 'outermost',
      dispatch: async (_request, next) => {
        controller.abort();
        await next();
      },
    };
    const { llm, budget } = setup({ client: mock.client, middleware: [abort] });

    await expect(llm.call({ ...call, signal: controller.signal })).rejects.toMatchObject({
      type: 'aborted',
    });

    expect(await budget()).toMatchObject(nothing);
  });

  it.each([false, true])(
    'frees the hold when aborted between retries (stream: %s)',
    async (stream) => {
      const mock = createMockClient([failed]);
      const streaming = createMockStreamingClient(() => {
        throw failed;
      });
      const controller = new AbortController();
      const { llm, budget, usage } = setup({
        client: stream ? streaming.client : mock.client,
        maxRetries: 1,
        baseDelayMs: 10_000,
      });

      const pending = llm.call({ ...call, stream, signal: controller.signal } as never);
      await tick();
      controller.abort();
      await expect(pending).rejects.toMatchObject({ type: 'aborted' });

      expect(await budget()).toMatchObject(nothing);
      expect(usage.totals().unknownSpendCalls).toBe(0);
    },
  );
});

describe('a stream cut off after it opened', () => {
  it('keeps the hold when it goes idle', async () => {
    const mock = createMockStreamingClient(() => stalled());
    const { llm, budget, hold } = setup({ client: mock.client, chunkIdleTimeoutMs: 10 });

    const result = (await llm.call({ ...call, stream: true })) as never as Streamed;
    await expect(read(result)).rejects.toMatchObject({ type: 'timeout' });

    await vi.waitFor(async () =>
      expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 }),
    );
  });

  const rerun = createStateKey<boolean>('rerun');
  it.each([
    ['counts only the answer when the rerun opened the one stream', false],
    ['keeps the hold when a second stream opened and was dropped', true],
  ])('%s', async (_label, firstOpens) => {
    let requests = 0;
    const mock = createMockStreamingClient(() => {
      if (++requests > 1) return answered();
      return firstOpens
        ? stalled()
        : // Never sends anything, not even a first chunk.
          // eslint-disable-next-line require-yield
          (async function* () {
            await new Promise(() => {});
          })();
    });
    const hedge: VernLLMMiddleware = {
      name: 'hedge',
      reruns: true,
      wrap: async (_request, next, ctx) => {
        if (ctx.state.get(rerun)) return next();
        next().catch(() => {});
        await tick();
        return next.again!();
      },
    };
    const { llm, budget, hold } = setup({ client: mock.client, middleware: [hedge] });

    await read((await llm.call({ ...call, stream: true })) as never as Streamed);

    const spent = firstOpens ? hold() : hold();
    await vi.waitFor(async () => expect((await budget()).reserved).toBe(0));
    expect((await budget()).spent).toBe(firstOpens ? spent : spent);
  });
});

describe('streams a middleware inside usage starts but does not return', () => {
  const usageChunk: WireStreamChunk = { type: 'usage', usage: tokens };

  /** Starts a second chain, waits for both streams to end, and answers with the main one. */
  const both: VernLLMMiddleware = {
    name: 'both',
    reruns: true,
    wrap: async (_request, next, ctx) => {
      // Only the main chain reruns, so a branch started outside usage streams once.
      if (ctx.chain) return next();
      const results = await Promise.all([next(), next.again!()]);
      await Promise.allSettled(results.map((result) => (result.value as Streamed).finalResult));
      return results[0]!;
    },
  };

  /** Runs one call whose second stream is `second`, and whose first is answered. */
  const run = async (
    second: () => AsyncIterable<WireStreamChunk>,
    options: Partial<Options> = {},
  ) => {
    let requests = 0;
    const mock = createMockStreamingClient(() => (++requests === 2 ? second() : answered()));
    const made = setup({ client: mock.client, middleware: [both], ...options });
    await read((await made.llm.call({ ...call, stream: true })) as never as Streamed);
    await vi.waitFor(() => expect(made.spy.open()).toBe(0));
    return made;
  };

  it('charges both reported costs, not the hold, when both ran to the end', async () => {
    const { budget, hold, usage } = await run(answered);

    expect(hold()).toBeGreaterThan(2 * SPEND);
    expect(await budget()).toMatchObject({ spent: 2 * SPEND, reserved: 0 });
    expect(usage.totals()).toMatchObject({ unknownSpendCalls: 0 });
  });

  it('takes a reported cost as final when the provider then failed the stream', async () => {
    const { budget, usage } = await run(async function* () {
      yield { type: 'text-delta', delta: 'hi' };
      yield usageChunk;
      throw failed;
    });

    expect(await budget()).toMatchObject({ spent: 2 * SPEND, reserved: 0 });
    expect(usage.totals()).toMatchObject({ unknownSpendCalls: 0 });
  });

  it('keeps the hold when the dropped stream reported usage and then went idle', async () => {
    const { budget, hold, usage } = await run(
      async function* () {
        yield { type: 'text-delta', delta: 'he' };
        yield usageChunk;
        await new Promise(() => {});
      },
      { chunkIdleTimeoutMs: 10 },
    );

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
    expect(usage.totals()).toMatchObject({ unknownSpendCalls: 1 });
  });

  it('keeps the hold when the dropped stream ended without usage', async () => {
    const { budget, hold } = await run(async function* () {
      yield { type: 'text-delta', delta: 'hi' };
    });

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it('does not let a failed attempt report for the stream that its retry opened', async () => {
    let requests = 0;
    const mock = createMockStreamingClient(() => {
      requests++;
      // The second chain fails before any content, with usage, then goes idle on its retry.
      if (requests === 2) {
        return (async function* () {
          yield usageChunk;
          throw failed;
        })();
      }
      return requests === 3 ? stalled() : answered();
    });
    const { llm, budget, hold, spy } = setup({
      client: mock.client,
      maxRetries: 1,
      chunkIdleTimeoutMs: 10,
      middleware: [both],
    });

    await read((await llm.call({ ...call, stream: true })) as never as Streamed);

    await vi.waitFor(() => expect(spy.open()).toBe(0));
    expect(requests).toBe(3);
    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it('knows the cost in every branch that may have started the stream', async () => {
    /** Two branches outside usage, the second held back until the first one's streams ran. */
    const outer: VernLLMMiddleware = {
      name: 'outer',
      reruns: true,
      position: 'outermost',
      wrap: async (_request, next) => {
        const [first, second] = await Promise.all([next(), next.again!()]);
        await read(second.value as Streamed);
        return first;
      },
    };
    const delay: VernLLMMiddleware = {
      name: 'delay',
      wrap: async (_request, next, ctx) => {
        if (ctx.chain) await tick(30);
        return next();
      },
    };
    const mock = createMockStreamingClient(() => answered());
    const { llm, budget, spy } = setup({
      client: mock.client,
      middleware: [outer, both, delay],
    });

    await read((await llm.call({ ...call, stream: true })) as never as Streamed);

    await vi.waitFor(() => expect(spy.open()).toBe(0));
    expect(await budget()).toMatchObject({ spent: 3 * SPEND, reserved: 0 });
  });
});

describe('a request still on its way to the client', () => {
  const nothing = { spent: 0, reserved: 0 };

  /** Waits before `next()`, as a rate limit of your own does. */
  const queue = (ms: number): VernLLMMiddleware => ({
    name: 'queue',
    dispatch: async (_request, next) => {
      await tick(ms);
      await next();
    },
  });

  const never = () => {
    const create = createMockClient([silent]);
    const streaming = createMockStreamingClient(() => stalled());
    return { create, streaming };
  };

  it.each([
    ['aborted', false],
    ['aborted', true],
    ['out of time', false],
    ['out of time', true],
  ])('frees the hold when %s before it left (stream: %s)', async (how, stream) => {
    const mocks = never();
    const { llm, budget, usage } = setup({
      client: stream ? mocks.streaming.client : mocks.create.client,
      middleware: [queue(30)],
    });
    const controller = new AbortController();
    if (how === 'aborted') setTimeout(() => controller.abort(), 5);
    const limit = how === 'aborted' ? { signal: controller.signal } : { deadlineMs: 5 };

    await expect(llm.call({ ...call, ...limit, stream } as never)).rejects.toMatchObject({
      type: 'aborted',
    });

    expect(await budget()).toMatchObject(nothing);
    expect(usage.totals().unknownSpendCalls).toBe(0);
  });

  it('keeps the hold without `requestSent`, since the request may have left', async () => {
    const usage = usageMiddleware({
      prices: { m: { input: 1, output: 1 } },
      pricesAsOf: daysAgo(1),
      logger: 'silent',
    });
    // As a core without the field builds the context.
    const older: VernLLMMiddleware = {
      ...usage,
      dispatch: (request, next, ctx) =>
        usage.dispatch!(request, next, { ...ctx, requestSent: undefined } as AttemptContext),
    };
    const llm = new VernLLM({
      client: createMockClient([silent]).client,
      model: 'm',
      maxRetries: 0,
      logger: 'silent',
      middleware: [older, queue(30)],
    });

    await expect(llm.call({ ...call, deadlineMs: 5 })).rejects.toMatchObject({ type: 'aborted' });

    expect(usage.totals().unknownSpendCalls).toBe(1);
  });

  it('keeps the hold for one still waiting, and not cancelled, when the call ends', async () => {
    const { llm, budget, hold } = setup({
      client: createMockClient([textResponse('a', tokens)]).client,
      middleware: [
        {
          name: 'early',
          wrap: async (_request, next) => {
            next().catch(() => {});
            // Long enough for the attempt to reach `dispatch`.
            await tick();
            return { value: 'canned' };
          },
        },
        queue(30),
      ],
    });

    await expect(llm.call(call)).resolves.toBe('canned');

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it.each([
    [
      'the transform throws',
      {
        transform: () => {
          throw new Error('no');
        },
      },
    ],
    [
      'a hook times out before `next()`',
      {
        dispatch: async () => {
          throw new LLMError('slow', 'timeout');
        },
      },
    ],
  ])('frees the hold when %s', async (_label, hooks) => {
    const mock = createMockClient([silent]);
    const { llm, budget } = setup({ client: mock.client, middleware: [{ name: 'x', ...hooks }] });

    await expect(llm.call(call)).rejects.toBeDefined();

    expect(mock.calls).toHaveLength(0);
    expect(await budget()).toMatchObject(nothing);
  });

  it('keeps the hold when a hook throws after `next()` sent it', async () => {
    const { llm, budget, hold } = setup({
      client: createMockClient([silent]).client,
      middleware: [
        {
          name: 'late',
          dispatch: async (_request, next) => {
            await next().catch(() => {});
            throw new Error('no');
          },
        },
      ],
    });

    await expect(llm.call({ ...call, deadlineMs: 10 })).rejects.toBeDefined();

    expect(await budget()).toMatchObject({ spent: hold(), reserved: 0 });
  });

  it('judges each attempt of a retry on its own', async () => {
    let attempts = 0;
    const mock = createMockClient([failed, silent]);
    const { llm, budget } = setup({
      client: mock.client,
      maxRetries: 1,
      middleware: [
        {
          name: 'second-waits',
          dispatch: async (_request, next) => {
            if (++attempts === 2) await tick(40);
            await next();
          },
        },
      ],
    });

    await expect(llm.call({ ...call, deadlineMs: 20 })).rejects.toBeDefined();

    expect(mock.calls).toHaveLength(1);
    expect(await budget()).toMatchObject(nothing);
  });

  it('charges only the answer when a hedging loser never left', async () => {
    let attempts = 0;
    const { llm, budget } = setup({
      client: createMockClient([textResponse('a', tokens)]).client,
      middleware: [
        {
          name: 'hedge',
          reruns: true,
          wrap: async (_request, next) => {
            const loser = next();
            loser.catch(() => {});
            await tick();
            return next.again!();
          },
        },
        {
          name: 'first-waits',
          dispatch: async (_request, next) => {
            if (++attempts === 1) await tick(40);
            await next();
          },
        },
      ],
    });

    await llm.call(call);

    expect(await budget()).toMatchObject({ spent: SPEND, reserved: 0 });
  });
});
