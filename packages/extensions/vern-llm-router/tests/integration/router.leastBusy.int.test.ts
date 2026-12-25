import { VernLLM, type VernLLMMiddleware, type WireStreamChunk } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { routerMiddleware, type RouterOptions } from '../../src/index.js';
import { eventProbe, targetChain } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const };

/**
 * Holds every call to `name` until `release()` is called. `entered` resolves once a call is
 * actually held, so a test can wait for that instead of sleeping.
 */
function gateTarget(chain: ReturnType<typeof targetChain>, name: 'primary' | 'b' | 'c') {
  const client = chain[name].client.chat.completions;
  const original = client.create;
  let release: () => void = () => undefined;
  let enter: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  let gate = new Promise<void>((resolve) => (release = resolve));
  client.create = (async (...args: Parameters<typeof original>) => {
    enter();
    await gate;
    return original(...args);
  }) as typeof original;
  return {
    entered,
    release: () => {
      release();
      gate = Promise.resolve();
    },
  };
}

function setup(router: RouterOptions) {
  const chain = targetChain();
  const probe = eventProbe('router.decision');
  const llm = new VernLLM({
    ...chain.options,
    middleware: [probe.middleware as never, routerMiddleware({ logger: 'silent', ...router })],
  });
  return { llm, chain, events: probe.events as Record<string, unknown>[] };
}

const head = (event: Record<string, unknown> | undefined): string | undefined =>
  (event?.order as string[] | undefined)?.[0];

describe('leastBusy', () => {
  it('sends the next call to the target with fewer attempts in flight', async () => {
    const { llm, chain, events } = setup({
      random: () => 0,
      routes: [{ name: 'lb', targets: ['primary', 'b'], strategy: 'least-busy' }],
    });
    const hold = gateTarget(chain, 'primary');

    const first = llm.call(call);
    await hold.entered;
    // primary has one attempt in flight now; the sampled pair is primary and b.
    await llm.call(call);

    // The second call avoided the busy primary and was answered by b.
    expect(chain.tried()).toEqual(['b']);
    expect(events).toHaveLength(1);
    hold.release();
    await first;

    expect(chain.tried().sort()).toEqual(['b', 'primary']);
    expect(events.map((event) => head(event)).sort()).toEqual(['b', 'primary']);
    expect(events[0]).toMatchObject({ strategy: 'least-busy' });
  });

  it('counts an attempt out again when it finishes, even when it fails', async () => {
    const chain = targetChain({ primary: [new Error('boom')] });
    const probe = eventProbe('router.decision');
    const llm = new VernLLM({
      ...chain.options,
      middleware: [
        probe.middleware as never,
        routerMiddleware({
          logger: 'silent',
          random: () => 0,
          routes: [{ name: 'lb', targets: ['primary', 'b'], strategy: 'least-busy' }],
        }),
      ],
    });

    await llm.call(call);
    await llm.call(call);

    const heads = (probe.events as { order: string[] }[]).map((event) => event.order[0]);
    // Both calls start with primary: a failed attempt left nothing in flight to avoid it.
    expect(heads).toEqual(['primary', 'primary']);
  });

  it('honours weights when sampling', async () => {
    const { llm, events } = setup({
      random: () => 0,
      routes: [
        {
          name: 'lb',
          strategy: { type: 'least-busy', weights: { primary: 0, b: 1, c: 1 } },
        },
      ],
    });

    await llm.call(call);

    expect(head(events[0])).not.toBe('primary');
  });
});

const request = {
  model: 'm',
  max_tokens: 10,
  messages: [{ role: 'user' as const, content: 'hi' }],
};
const streamCall = { ...call, stream: true as const };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const rateLimit = (): Error =>
  Object.assign(new Error('429'), { status: 429, headers: { 'retry-after': '30' } });

/** A stream held open after its first chunk, until the test ends or fails it. */
function heldStream(head: WireStreamChunk[] = [{ type: 'text-delta', delta: 'hi' }]) {
  let finish: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const gate = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  gate.catch(() => undefined);
  async function* open() {
    yield* head;
    await gate;
  }
  return { open, finish: () => finish(), fail: (error: Error) => fail(error) };
}

/** A router on `primary` then `b`, whose `probe` route reads what the router counts. */
function streaming(
  streams: (() => AsyncGenerator<WireStreamChunk>)[],
  extra: {
    maxRetries?: number;
    middleware?: VernLLMMiddleware[];
    b?: () => AsyncGenerator<WireStreamChunk>;
    /** The target the probe ranks first, so it shows as moved back while cooling. */
    first?: string;
  } = {},
) {
  const chain = targetChain();
  let opened = 0;
  chain.primary.client.chat.completions.createStream = () =>
    (streams[Math.min(opened++, streams.length - 1)] as () => AsyncGenerator<WireStreamChunk>)();
  chain.b.client.chat.completions.createStream = () => (extra.b ?? heldStream().open)();
  const inFlight: Record<string, number> = {};
  const router = routerMiddleware({
    logger: 'silent',
    health: () => llm,
    routes: [
      {
        name: 'probe',
        when: { context: { probe: true } },
        strategy: {
          type: 'rank',
          weights: { custom: 1 },
          explore: 0,
          tolerance: 0,
          custom: (target) => {
            inFlight[target.name] = target.signals.inFlight;
            return target.name === (extra.first ?? 'primary') ? 1 : 2;
          },
        },
      },
    ],
  });
  const llm: VernLLM = new VernLLM({
    ...chain.options,
    maxRetries: extra.maxRetries ?? 0,
    baseDelayMs: 1,
    fallback: [chain.options.fallback ?? []].flat().slice(0, 1),
    middleware: [router, ...(extra.middleware ?? [])],
  });
  const read = () => {
    const decision = router.preview({ request, context: { probe: true } });
    return { ...inFlight, limited: decision.demoted.map((entry) => entry.target) };
  };
  const limited = () =>
    router
      .preview({ request, context: { probe: true } })
      .demoted.filter((entry) => entry.reason === 'limited')
      .map((entry) => entry.target);
  return { llm, read, limited };
}

/** Starts the call again on `b` once `ready` resolves, while the first chain runs, and keeps it. */
const rerunOnBAfter = (ready: () => Promise<unknown>): VernLLMMiddleware => ({
  reruns: true,
  position: 10,
  wrap: async (_request, next) => {
    const main = next();
    void main.catch(() => undefined);
    await ready();
    const second = await next.again!({ targets: ['b'] });
    await tick();
    return second;
  },
});

const rerunOnB = rerunOnBAfter(tick);

describe('leastBusy with streams', () => {
  it('counts a stream until it finishes, read or not', async () => {
    const stream = heldStream();
    const { llm, read } = streaming([stream.open]);

    const result = await llm.call(streamCall);
    await tick();
    expect(read()).toMatchObject({ primary: 1, b: 0 });

    stream.finish();
    await result.finalResult;
    expect(read()).toMatchObject({ primary: 0 });
  });

  it('counts a stream out when it fails after its first content', async () => {
    const stream = heldStream();
    const { llm, read } = streaming([stream.open]);

    const result = await llm.call(streamCall);
    await tick();
    stream.fail(new Error('cut'));
    await expect(result.finalResult).rejects.toThrow();

    expect(read()).toMatchObject({ primary: 0 });
  });

  it.each(['the reader leaves', 'the caller aborts'])(
    'counts a stream out when %s',
    async (how) => {
      const { llm, read } = streaming([heldStream().open]);
      const controller = new AbortController();

      const result = await llm.call({ ...streamCall, signal: controller.signal });
      await tick();
      expect(read()).toMatchObject({ primary: 1 });
      if (how === 'the caller aborts') controller.abort();
      else for await (const chunk of result.chunks) if (chunk) break;
      await expect(result.finalResult).rejects.toThrow();

      expect(read()).toMatchObject({ primary: 0 });
    },
  );

  it('does not keep counting a stream that ended empty and was retried', async () => {
    async function* empty(): AsyncGenerator<WireStreamChunk> {}
    const stream = heldStream();
    const { llm, read } = streaming([empty, stream.open], { maxRetries: 1 });

    const result = await llm.call(streamCall);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(read()).toMatchObject({ primary: 1 });

    stream.finish();
    await result.finalResult;
    expect(read()).toMatchObject({ primary: 0 });
  });

  it('counts out the stream of a dropped rerun chain', async () => {
    const stream = heldStream();
    const { llm, read } = streaming([stream.open], { middleware: [rerunOnB] });

    const result = await llm.call(streamCall);
    await tick();

    expect(read()).toMatchObject({ primary: 0, b: 1 });
    void result.finalResult.catch(() => undefined);
  });

  it.each([true, false])(
    'counts a cached stream until the shared request ends, after its caller left (content: %s)',
    async (content) => {
      const stream = heldStream(content ? undefined : [{ type: 'ping' }]);
      const { llm, read } = streaming([stream.open]);
      const controller = new AbortController();
      // One target, so a failure before any content has no fallback to open.
      const cached = {
        cacheKey: `k-${content}`,
        ttl: 1000,
        call: { ...streamCall, targets: ['primary'] },
      };

      const trigger = await llm.cachedCall({ ...cached, signal: controller.signal });
      const joiner = await llm.cachedCall(cached);
      await tick();
      controller.abort();
      await expect(trigger.finalResult).rejects.toThrow();
      expect(read()).toMatchObject({ primary: 1 });

      stream.fail(rateLimit());
      await expect(joiner.finalResult).rejects.toThrow();
      await tick();
      expect(read()).toMatchObject({ primary: 0 });
    },
  );

  it.each(['finishes', 'fails'])(
    'counts a rerun out when its stream %s, while a joiner keeps the shared request open',
    async (how) => {
      const shared = heldStream();
      const rerun = heldStream();
      let joined: () => void = () => undefined;
      const hasJoined = new Promise<void>((resolve) => (joined = resolve));
      // Only the caller that asks for it reruns, so the joiner just waits on the shared request.
      const middleware: VernLLMMiddleware = {
        ...rerunOnBAfter(() => hasJoined),
        enabled: (ctx) => ctx.context?.['rerun'] === true,
      };
      const { llm, read } = streaming([shared.open], { middleware: [middleware], b: rerun.open });
      const cached = { cacheKey: `rerun-${how}`, ttl: 1000, call: streamCall };

      const trigger = llm.cachedCall({
        ...cached,
        call: { ...streamCall, context: { rerun: true } },
      });
      await tick();
      const joiner = await llm.cachedCall(cached);
      joined();
      const result = await trigger;
      expect(read()).toMatchObject({ primary: 1, b: 1 });

      if (how === 'finishes') {
        rerun.finish();
        await result.finalResult;
      } else {
        rerun.fail(new Error('cut'));
        await expect(result.finalResult).rejects.toThrow();
      }
      await tick();
      expect(read()).toMatchObject({ primary: 1, b: 0 });

      shared.finish();
      await joiner.finalResult;
      await tick();
      expect(read()).toMatchObject({ primary: 0, b: 0 });
    },
  );

  it('cools a target whose cached stream was rate limited after its caller left', async () => {
    const stream = heldStream();
    const { llm, limited } = streaming([stream.open]);
    const controller = new AbortController();
    const cached = { cacheKey: 'limited', ttl: 1000, call: streamCall };

    const trigger = await llm.cachedCall({ ...cached, signal: controller.signal });
    const joiner = await llm.cachedCall(cached);
    await tick();
    controller.abort();
    await expect(trigger.finalResult).rejects.toThrow();
    stream.fail(rateLimit());
    await expect(joiner.finalResult).rejects.toThrow();
    await tick();

    expect(limited()).toEqual(['primary']);
  });

  it('cools a target rate limited after its first content', async () => {
    const stream = heldStream();
    const { llm, limited } = streaming([stream.open]);

    const result = await llm.call(streamCall);
    await tick();
    expect(limited()).toEqual([]);
    stream.fail(rateLimit());
    await expect(result.finalResult).rejects.toThrow();

    expect(limited()).toEqual(['primary']);
  });

  it("cools the rerun chain's target when its stream is rate limited", async () => {
    const stream = heldStream();
    const { llm, limited } = streaming([heldStream().open], {
      middleware: [rerunOnB],
      b: stream.open,
      first: 'b',
    });

    const result = await llm.call(streamCall);
    await tick();
    stream.fail(rateLimit());
    await expect(result.finalResult).rejects.toThrow();

    expect(limited()).toEqual(['b']);
  });
});
