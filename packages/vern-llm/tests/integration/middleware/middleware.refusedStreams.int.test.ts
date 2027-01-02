import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { LLMError } from '../../../src/types/errors.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { createMockClient, drain } from '../../helpers.js';
import { CALL, heldResponse, streamClient } from './middleware.int.helpers.js';

import type {
  LLMClient,
  StreamChunk,
  VernLLMMiddleware,
  VernLLMOptions,
  WireStreamChunk,
} from '../../../src/types/index.js';

const STREAM = { ...CALL, stream: true as const };
const HELD = { text: 'a', hold: true };

const refused = () => new LLMError('no', 'validation', { code: 'content_blocked' });

/** Refuses whatever `next()` answers. */
const refuse: VernLLMMiddleware = {
  name: 'refuse',
  wrap: async (_request, next) => {
    await next();
    throw refused();
  },
};

/** Fails while `next()` is still pending, once `sent` says the request is on its way. */
const giveUpOnceSent = (sent: () => boolean): VernLLMMiddleware => ({
  name: 'give-up',
  wrap: async (_request, next) => {
    void next();
    await vi.waitFor(() => expect(sent()).toBe(true));
    throw new Error('gave up');
  },
});

function build(client: LLMClient, middleware: VernLLMMiddleware[], options = {}) {
  return new VernLLM({
    client,
    model: 'm',
    name: 'primary',
    logger: 'silent',
    maxRetries: 0,
    rateLimit: { maxConcurrent: 2 },
    middleware,
    ...(options as Partial<VernLLMOptions>),
  });
}

/** Waits for the dropped stream to have let go of everything. */
const released = (llm: VernLLM) =>
  vi.waitFor(() => expect(llm.getRateLimitState()?.concurrentInFlight).toBe(0));

/** Sends a ping, then nothing until aborted, so `call()` returns before any content. */
function pingingClient() {
  const signals: AbortSignal[] = [];
  const client: LLMClient = {
    chat: {
      completions: {
        create: () => Promise.reject(new Error('not scripted')),
        async *createStream(_params, { signal }) {
          signals.push(signal);
          yield { type: 'ping' } as WireStreamChunk;
          await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        },
      },
    },
  };

  return { client, signals };
}

describe('a stream the call is failed around', () => {
  it.each([
    ['with content', () => streamClient([HELD])],
    ['still waiting for content', pingingClient],
  ])('is cancelled, with its slot and reservation given back once (%s)', async (_name, make) => {
    const { client, signals } = make();
    const llm = build(client, [refuse]);
    const reserveUsage = vi.fn();
    const refundUsage = vi.fn();

    await expect(llm.call({ ...STREAM, reserveUsage, refundUsage })).rejects.toMatchObject({
      code: 'content_blocked',
    });
    await released(llm);

    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(reserveUsage).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(refundUsage).toHaveBeenCalledOnce());
  });

  it('is cancelled before it opens, with no deadline or timeout to end it', async () => {
    const { client, signals } = streamClient([{ ...HELD, gate: new Promise(() => {}) }]);
    const llm = build(client, [giveUpOnceSent(() => signals.length > 0)], { timeoutMs: Infinity });
    const refundUsage = vi.fn();

    await expect(
      llm.call({ ...STREAM, reserveUsage: async () => {}, refundUsage }),
    ).rejects.toMatchObject({ code: 'middleware_threw' });
    await released(llm);

    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    await vi.waitFor(() => expect(refundUsage).toHaveBeenCalledOnce());
  });

  it('cancels a plain call that is still waiting too', async () => {
    const held = heldResponse('late');
    const { client, create } = createMockClient([held.entry]);
    const llm = build(client, [giveUpOnceSent(() => create.mock.calls.length > 0)], {
      timeoutMs: Infinity,
      maxRetries: 2,
    });

    await expect(llm.call(CALL)).rejects.toMatchObject({ code: 'middleware_threw' });
    await released(llm);

    expect(held.aborted()).toBe(true);
    expect(create).toHaveBeenCalledOnce();
  });

  it('sends nothing when the wrap throws before the request went out', async () => {
    const { client, signals } = streamClient([HELD]);
    const giveUp: VernLLMMiddleware = {
      name: 'give-up',
      wrap: async (_request, next) => {
        void next();
        throw new Error('gave up');
      },
    };
    let enable!: () => void;
    const slow: VernLLMMiddleware = {
      name: 'slow',
      enabled: () => new Promise((resolve) => (enable = () => resolve(true))),
      wrap: async (_request, next) => next(),
    };
    const llm = build(client, [giveUp, slow]);

    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'middleware_threw' });
    enable();
    // Long enough for a request to go out.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(signals).toHaveLength(0);
    await released(llm);
  });

  it('keeps running for a reader when an outer wrap gives up on a wrap that is not done', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const client = streamClient([{ text: 'audit' }]);
    let read: Promise<unknown> | undefined;
    const audit: VernLLMMiddleware = {
      name: 'audit',
      wrap: async (_request, next) => {
        const result = await next();
        const { chunks } = result.value as { chunks: AsyncIterable<StreamChunk> };
        const reader = chunks[Symbol.asyncIterator]();
        const first = await reader.next();
        read = gate.then(() => reader.next()).then((rest) => [first.value, rest.done]);
        await new Promise(() => {});
        return result;
      },
    };
    const llm = build(client.client, [giveUpOnceSent(() => read !== undefined), audit]);

    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'middleware_threw' });
    open();

    await expect(read).resolves.toEqual([{ type: 'text-delta', delta: 'audit' }, true]);
    expect(client.signals[0]!.aborted).toBe(false);
  });

  it('does not count against the breaker or the retry budget, and gives back a half open trial', async () => {
    const { client } = streamClient([HELD]);
    const llm = build(client, [refuse], {
      maxRetries: 2,
      circuitBreaker: { threshold: 1, cooldownMs: 1 },
      retryBudget: { windowMs: 60_000, minCalls: 1, retryRatio: 0.5 },
    });
    llm.openCircuit();
    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'content_blocked' });
    await released(llm);

    expect(llm.getCircuitState()).toBe('half-open');
    expect(llm.getRetryBudgetState()?.retryRatio).toBe(0);
    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'content_blocked' });
  });

  it('keeps what a stream already finished, with no refund', async () => {
    const { client, signals } = streamClient([{ text: 'whole' }]);
    const late: VernLLMMiddleware = {
      name: 'late',
      wrap: async (_request, next) => {
        const result = await next();
        await (result.value as { finalResult: Promise<unknown> }).finalResult;
        throw refused();
      },
    };
    const llm = build(client, [late]);
    const refundUsage = vi.fn();

    await expect(
      llm.call({ ...STREAM, reserveUsage: async () => {}, refundUsage }),
    ).rejects.toMatchObject({ code: 'content_blocked' });
    await released(llm);

    expect(signals[0]!.aborted).toBe(false);
    expect(refundUsage).not.toHaveBeenCalled();
  });

  it('keeps running for a reader the wrap already started', async () => {
    const { client, signals } = streamClient([{ text: 'audit' }]);
    let read: Promise<unknown> | undefined;
    const audit: VernLLMMiddleware = {
      name: 'audit',
      wrap: async (_request, next) => {
        const { chunks } = (await next()).value as { chunks: AsyncIterable<StreamChunk> };
        read = drain(chunks);
        throw refused();
      },
    };
    const llm = build(client, [audit]);

    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'content_blocked' });

    await expect(read).resolves.toEqual([{ type: 'text-delta', delta: 'audit' }]);
    expect(signals[0]!.aborted).toBe(false);
  });

  it.each([
    ['its own chunks around it', (value: { chunks: object }) => ({ ...value })],
    ['a plain value instead', () => 'canned'],
  ])('is left to a wrap that returns %s', async (_name, replace) => {
    const { client, signals } = streamClient([HELD]);
    const replacing: VernLLMMiddleware = {
      name: 'replacing',
      wrap: async (_request, next) => {
        const result = await next();
        return { ...result, value: replace(result.value as { chunks: object }) };
      },
    };
    const controller = new AbortController();

    await build(client, [replacing]).call({ ...STREAM, signal: controller.signal });

    expect(signals[0]!.aborted).toBe(false);
    controller.abort();
  });

  it('can be ended by a wrap that answers with something else', async () => {
    const { client, signals } = streamClient([HELD]);
    const replacing: VernLLMMiddleware = {
      name: 'replacing',
      wrap: async (_request, next) => {
        const result = await next();
        const { chunks } = result.value as { chunks: AsyncIterable<StreamChunk> };
        await chunks[Symbol.asyncIterator]().return?.();
        return { ...result, value: 'canned' };
      },
    };
    const llm = build(client, [replacing]);

    await expect(llm.call(STREAM)).resolves.toBe('canned');

    await released(llm);
    expect(signals[0]!.aborted).toBe(true);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('cleanup'))],
    [
      'throws',
      () => {
        throw new Error('cleanup');
      },
    ],
  ])('stays refused when the chunks it was given fail to close: return %s', async (_name, fail) => {
    const { client } = streamClient([HELD]);
    const broken: VernLLMMiddleware = {
      name: 'broken',
      wrap: async (_request, next) => {
        const value = (await next()).value as { chunks: AsyncIterable<StreamChunk> };
        value.chunks = {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: true as const, value: undefined }),
            return: fail,
          }),
        };
        throw refused();
      },
    };
    const llm = build(client, [broken]);

    await expect(llm.cachedCall({ cacheKey: 'k', ttl: 60, call: STREAM })).rejects.toMatchObject({
      code: 'content_blocked',
    });
    // Long enough for an unhandled rejection to be reported.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('leaves an outer wrap free to run the chain again', async () => {
    const { client, signals } = streamClient([HELD, { text: 'second' }]);
    const retry: VernLLMMiddleware = {
      name: 'retry',
      reruns: true,
      wrap: async (_request, next) => next().catch(() => next.again!()),
    };
    let calls = 0;
    const refuseFirst: VernLLMMiddleware = {
      name: 'refuse-first',
      wrap: async (_request, next) => {
        const result = await next();
        if (calls++ === 0) throw refused();
        return result;
      },
    };
    const llm = build(client, [retry, refuseFirst]);

    const { finalResult } = await llm.call(STREAM);

    await expect(finalResult).resolves.toBe('second');
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    await released(llm);
  });

  it('is cancelled on a fallback target too', async () => {
    const { client, signals } = streamClient([HELD]);
    const failing: LLMClient = {
      chat: { completions: { create: client.chat.completions.create } },
    };
    failing.chat.completions.createStream = () => {
      throw Object.assign(new Error('down'), { status: 503 });
    };
    const llm = build(failing, [refuse], {
      fallback: { client, model: 'b', name: 'b', rateLimit: { maxConcurrent: 1 } },
    });

    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'content_blocked' });

    await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
    await vi.waitFor(() => expect(llm.getRateLimitState({ index: 1 })?.concurrentInFlight).toBe(0));
  });

  it('is cancelled for every chain of a hedge that is refused', async () => {
    const { client, signals } = streamClient([HELD, HELD]);
    const hedge: VernLLMMiddleware = {
      name: 'hedge',
      reruns: true,
      wrap: async (_request, next) => Promise.any([next(), next.again!()]),
    };
    const llm = build(client, [refuse, hedge]);

    await expect(llm.call(STREAM)).rejects.toMatchObject({ code: 'content_blocked' });

    await released(llm);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('leaves nothing behind over many calls', async () => {
    const { client, signals } = streamClient([HELD]);
    const llm = build(client, [refuse]);
    const controller = new AbortController();

    for (let call = 0; call < 50; call++) {
      await expect(llm.call({ ...STREAM, signal: controller.signal })).rejects.toMatchObject({
        code: 'content_blocked',
      });
    }
    await released(llm);

    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('a cachedCall stream the call is failed around', () => {
  const cached = (llm: VernLLM, usage = {}) =>
    llm.cachedCall({ cacheKey: 'k', ttl: 60, call: STREAM, ...usage });

  /** Refuses the call that asks for it, and passes the others on. */
  const refuseMarked: VernLLMMiddleware = {
    name: 'refuse-marked',
    wrap: async (_request, next, ctx) => {
      const result = await next();
      if (ctx.context?.refuse) throw refused();
      return result;
    },
  };

  it('is cancelled when its only caller is refused', async () => {
    const { client, signals } = streamClient([HELD]);
    const llm = build(client, [refuse]);
    const refundUsage = vi.fn();

    await expect(cached(llm, { reserveUsage: async () => {}, refundUsage })).rejects.toMatchObject({
      code: 'content_blocked',
    });

    await released(llm);
    expect(signals[0]!.aborted).toBe(true);
    await vi.waitFor(() => expect(refundUsage).toHaveBeenCalledOnce());
  });

  it.each(['the caller that started it', 'a caller that joined it'])(
    'keeps a plain call running for the others when %s gives up while waiting',
    async (who) => {
      const held = heldResponse('shared');
      const { client, create } = createMockClient([held.entry]);
      const giveUpMarked: VernLLMMiddleware = {
        name: 'give-up-marked',
        wrap: async (_request, next, ctx) => {
          const result = next();
          await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
          if (ctx.context?.giveUp) throw new Error('gave up');
          return result;
        },
      };
      const llm = build(client, [giveUpMarked]);
      const leaderGivesUp = who === 'the caller that started it';
      const start = (giveUp: boolean) =>
        llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { ...CALL, context: { giveUp } } });

      const leader = start(leaderGivesUp);
      const joiner = start(!leaderGivesUp);
      const [bad, good] = leaderGivesUp ? [leader, joiner] : [joiner, leader];
      good.catch(() => {});
      await expect(bad).rejects.toMatchObject({ code: 'middleware_threw' });
      held.release();

      await expect(good).resolves.toBe('shared');
      expect(held.aborted()).toBe(false);
    },
  );

  it('is cancelled before it opens when its only caller gives up', async () => {
    const { client, signals } = streamClient([{ ...HELD, gate: new Promise(() => {}) }]);
    const llm = build(client, [giveUpOnceSent(() => signals.length > 0)], { timeoutMs: Infinity });

    await expect(cached(llm)).rejects.toMatchObject({ code: 'middleware_threw' });

    await released(llm);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it.each(['the caller that started it', 'a caller that joined it'])(
    'keeps running for the others when %s is refused',
    async (who) => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const { client, signals } = streamClient([{ text: 'shared', gate }]);
      const llm = build(client, [refuseMarked]);
      const refuseLeader = who === 'the caller that started it';
      const start = (refuse: boolean) =>
        llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { ...STREAM, context: { refuse } } });

      const leader = start(refuseLeader);
      const joiner = start(!refuseLeader);
      leader.catch(() => {});
      joiner.catch(() => {});
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      open();

      const [bad, good] = refuseLeader ? [leader, joiner] : [joiner, leader];
      await expect(bad).rejects.toMatchObject({ code: 'content_blocked' });
      await expect((await good).finalResult).resolves.toBe('shared');
      expect(signals[0]!.aborted).toBe(false);
    },
  );
});
