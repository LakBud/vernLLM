import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { FallbackExhaustedError } from '../../../src/types/fallback.js';
import {
  defaultFallbackOn,
  type CallMeta,
  type FallbackOn,
  type LLMClient,
  type LLMError,
  type CallResult,
  type VernLLMMiddleware,
  type VernLLMOptions,
  type WireStreamChunk,
} from '../../../src/types/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import {
  createMockClient,
  drain,
  FakeApiError,
  jsonResponse,
  textResponse,
} from '../../helpers.js';
import { CALL, targetChain } from '../middleware/middleware.int.helpers.js';

describe('VernLLM workflow integration', () => {
  it('retries, parses JSON, validates schema, and reports usage', async () => {
    const onUsage = vi.fn();

    const { client, create } = createMockClient([
      new FakeApiError('temporary failure', 500),
      jsonResponse(
        { answer: 'hello' },
        {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      ),
    ]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 1,
      baseDelayMs: 1,
      onUsage,
    });

    const result = await llm.call({
      systemPrompt: 'Answer JSON',
      userContent: 'hello',
      schema: z.object({
        answer: z.string(),
      }),
    });

    expect(result).toEqual({
      answer: 'hello',
    });

    expect(create).toHaveBeenCalledTimes(2);

    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        model: 'test-model',
      }),
    );
  });

  it('reports the cost the provider billed as costUsd, and leaves it out when none was sent', async () => {
    const onUsage = vi.fn();
    const { client } = createMockClient([
      {
        choices: [{ message: { content: 'billed' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.0042 },
      },
      {
        choices: [{ message: { content: 'plain' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    ]);
    const llm = new VernLLM({ client, model: 'test-model', maxRetries: 0, onUsage });

    await llm.call({ userContent: 'hello', jsonMode: false });
    await llm.call({ userContent: 'hello', jsonMode: false });

    expect(onUsage.mock.calls[0]![0]).toMatchObject({ costUsd: 0.0042 });
    expect('costUsd' in onUsage.mock.calls[1]![0]).toBe(false);
  });

  it('deadlineMs cuts a real retry loop short instead of letting it continue into a second attempt', async () => {
    const { client, create } = createMockClient([
      new FakeApiError('temporary failure', 500),
      jsonResponse({ answer: 'hello' }),
    ]);

    // Backoff uses full jitter, a random delay between 0 and the cap, so a
    // large baseDelayMs alone doesn't guarantee a long wait: a draw under
    // the deadline lets the retry run first. Pinning the draw at half the
    // cap (5s here) keeps the second attempt far past the short deadline,
    // so rejecting with deadline_exceeded shows the deadline stopped the
    // loop mid backoff rather than racing it.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);

    try {
      const llm = new VernLLM({
        client,
        model: 'test-model',
        maxRetries: 3,
        baseDelayMs: 60_000,
      });

      await expect(
        llm.call({
          systemPrompt: 'Answer JSON',
          userContent: 'hello',
          deadlineMs: 20,
        }),
      ).rejects.toMatchObject({ type: 'aborted', code: 'deadline_exceeded' });

      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      random.mockRestore();
    }
  });
});

describe('VernLLM retry clamping and truncated output', () => {
  it.each([-1, Number.NaN])(
    'still calls the provider once when maxRetries is %s, and warns',
    async (maxRetries) => {
      const { client, create } = createMockClient([jsonResponse({ answer: 'hello' })]);
      const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

      const llm = new VernLLM({ client, model: 'test-model', maxRetries, logger });

      await expect(llm.call({ jsonMode: true, userContent: 'hello' })).resolves.toEqual({
        answer: 'hello',
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        `[VernLLM] primary: maxRetries must be a non-negative whole number, got ${String(maxRetries)}. Using 0.`,
      );
    },
  );

  it('retries JSON that was cut off at max_tokens and returns the complete retry', async () => {
    const { client, create } = createMockClient([
      { choices: [{ message: { content: '{"answer": "hel' }, finish_reason: 'length' }] },
      jsonResponse({ answer: 'hello' }),
    ]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 1,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    });

    await expect(llm.call({ jsonMode: true, userContent: 'hello' })).resolves.toEqual({
      answer: 'hello',
    });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('surfaces response_truncated without opening the circuit once retries run out', async () => {
    const truncated = {
      choices: [{ message: { content: '{"answer": "hel' }, finish_reason: 'length' }],
    };
    const { client } = createMockClient([truncated, truncated]);

    const llm = new VernLLM({
      client,
      model: 'test-model',
      maxRetries: 1,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1, cooldownMs: 10_000 },
    });

    await expect(llm.call({ jsonMode: true, userContent: 'hello' })).rejects.toMatchObject({
      type: 'parse',
      code: 'response_truncated',
    });
    expect(llm.getCircuitStates()[0]?.state).toBe('closed');
  });

  it('does not retry invalid JSON from a response that finished normally', async () => {
    const { client, create } = createMockClient([
      { choices: [{ message: { content: '{"answer": oops}' }, finish_reason: 'stop' }] },
    ]);

    const llm = new VernLLM({ client, model: 'test-model', maxRetries: 2, baseDelayMs: 1 });

    await expect(llm.call({ jsonMode: true, userContent: 'hello' })).rejects.toMatchObject({
      type: 'parse',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('VernLLM target order workflow', () => {
  it('tries the targets in the order the call names, reporting the position that answered', async () => {
    const order: string[] = [];
    const chain = targetChain(
      [
        () => {
          order.push('primary');
          return textResponse('from primary');
        },
      ],
      [
        () => {
          order.push('b');
          throw new FakeApiError('b down', 500);
        },
      ],
      [
        () => {
          order.push('c');
          throw new FakeApiError('c down', 500);
        },
      ],
    );
    const meta: { current?: CallMeta } = {};

    const llm = new VernLLM(chain.options);

    await expect(llm.call({ ...CALL, targets: ['c', 'b', 'primary'], meta })).resolves.toBe(
      'from primary',
    );

    expect(order).toEqual(['c', 'b', 'primary']);
    expect(meta.current).toEqual({
      provider: 'primary',
      model: 'primary-model',
      fallbackIndex: -1,
      usedFallback: false,
      attempts: 1,
      position: 2,
    });
  });

  it('runs every target as declared when the call names none', async () => {
    const chain = targetChain(
      [new FakeApiError('primary down', 500)],
      [textResponse('from b')],
      [textResponse('from c')],
    );
    const meta: { current?: CallMeta } = {};

    const llm = new VernLLM(chain.options);

    await expect(llm.call({ ...CALL, meta })).resolves.toBe('from b');
    expect(meta.current).toMatchObject({ provider: 'b', fallbackIndex: 0, position: 1 });
  });

  it('decides isLastTarget by position in the order, not by declared index', async () => {
    const fallbackOn = vi.fn().mockReturnValue('next');
    const chain = targetChain(
      [textResponse('unused')],
      [new FakeApiError('b down', 500)],
      [new FakeApiError('c down', 500)],
    );

    const llm = new VernLLM({ ...chain.options, fallbackOn });

    // `c` is the last declared target but the first tried, and `b` is the last tried.
    await expect(llm.call({ ...CALL, targets: ['c', 'b'] })).rejects.toBeInstanceOf(
      FallbackExhaustedError,
    );

    expect(fallbackOn.mock.calls.map(([, context]) => context.isLastTarget)).toEqual([false, true]);
    expect(chain.primary.create).not.toHaveBeenCalled();
  });

  it('tells fallbackOn the failed target and the next one, by declared index, in the order tried', async () => {
    const fallbackOn = vi.fn().mockReturnValue('next');
    const chain = targetChain(
      [textResponse('unused')],
      [textResponse('from b')],
      [new FakeApiError('c down', 500)],
    );

    const llm = new VernLLM({ ...chain.options, fallbackOn });

    await expect(llm.call({ ...CALL, targets: ['c', 'b'] })).resolves.toBe('from b');

    expect(fallbackOn).toHaveBeenCalledTimes(1);
    expect(fallbackOn.mock.calls[0]![1]).toEqual({
      isLastTarget: false,
      failed: { name: 'c', index: 2, model: 'c-model', adapter: { name: 'custom' } },
      next: { name: 'b', index: 1, model: 'b-model', adapter: { name: 'custom' } },
    });
  });

  it('leaves next out on the last target of the order, and still names the failed one', async () => {
    const fallbackOn = vi.fn().mockReturnValue('next');
    const chain = targetChain(
      [new FakeApiError('primary down', 500)],
      [textResponse('unused')],
      [textResponse('unused')],
    );

    const llm = new VernLLM({ ...chain.options, fallbackOn });

    await expect(llm.call({ ...CALL, targets: ['primary'] })).rejects.toMatchObject({
      type: 'api',
    });

    const context = fallbackOn.mock.calls[0]![1];
    expect(context).toMatchObject({ isLastTarget: true, failed: { name: 'primary', index: 0 } });
    expect(context).not.toHaveProperty('next');
  });

  it('lets fallbackOn stop on a model change, the case the target details exist for', async () => {
    const chain = targetChain(
      [new FakeApiError('primary down', 500)],
      [textResponse('unused')],
      [textResponse('unused')],
    );
    const fallbackOn: FallbackOn = (error, { failed, next }) =>
      next && next.model !== failed.model
        ? 'stop'
        : defaultFallbackOn(error, { isLastTarget: !next });

    const llm = new VernLLM({ ...chain.options, fallbackOn });

    await expect(llm.call(CALL)).rejects.toMatchObject({ type: 'api' });
    expect(chain.b.create).not.toHaveBeenCalled();
  });

  it('shows the per call model on the failed primary only', async () => {
    const fallbackOn = vi.fn().mockReturnValue('next');
    const chain = targetChain(
      [new FakeApiError('primary down', 500)],
      [textResponse('from b')],
      [textResponse('unused')],
    );

    const llm = new VernLLM({ ...chain.options, fallbackOn });

    await llm.call({ ...CALL, model: 'override-model' });

    const { failed, next } = fallbackOn.mock.calls[0]![1];
    expect(failed.model).toBe('override-model');
    expect(next.model).toBe('b-model');
  });

  it('throws the lone failure, not FallbackExhaustedError, for a call narrowed to one failing target', async () => {
    const chain = targetChain(
      [textResponse('unused')],
      [new FakeApiError('b down', 500)],
      [textResponse('unused')],
    );

    const llm = new VernLLM(chain.options);

    const error = await llm.call({ ...CALL, targets: ['b'] }).catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(FallbackExhaustedError);
    expect(error).toMatchObject({ type: 'api', status: 500 });
    expect(chain.primary.create).not.toHaveBeenCalled();
    expect(chain.c.create).not.toHaveBeenCalled();
  });

  it('checks the breaker of a call narrowed to one target before reserving usage', async () => {
    const chain = targetChain(
      [textResponse('unused')],
      [textResponse('unused')],
      [textResponse('unused')],
    );
    const reserveUsage = vi.fn();
    const refundUsage = vi.fn();

    const llm = new VernLLM({
      ...chain.options,
      fallback: [
        { client: chain.b.client, model: 'b-model', name: 'b', circuitBreaker: { threshold: 1 } },
        { client: chain.c.client, model: 'c-model', name: 'c' },
      ],
    });
    llm.openCircuit({ index: 1 });

    await expect(
      llm.call({ ...CALL, targets: ['b'], reserveUsage, refundUsage }),
    ).rejects.toMatchObject({ type: 'circuit_open' });

    // With a longer order the check would sit inside the chain, after the reservation.
    expect(reserveUsage).not.toHaveBeenCalled();
    expect(refundUsage).not.toHaveBeenCalled();
    expect(chain.primary.create).not.toHaveBeenCalled();
    expect(chain.b.create).not.toHaveBeenCalled();
  });

  it('applies the per call model to the primary wherever it sits in the order, and to no other target', async () => {
    const chain = targetChain(
      [textResponse('from primary')],
      [new FakeApiError('b down', 500)],
      [textResponse('from c')],
    );

    const llm = new VernLLM(chain.options);

    await llm.call({ ...CALL, model: 'override-model', targets: ['b', 'primary'] });
    await llm.call({ ...CALL, model: 'override-model', targets: ['c'] });

    expect(chain.b.calls[0]?.model).toBe('b-model');
    expect(chain.primary.calls[0]?.model).toBe('override-model');
    // A sole fallback target runs its own model, since the override names a primary model.
    expect(chain.c.calls[0]?.model).toBe('c-model');
  });

  it("checks a sole fallback target's own model bucket, not the per call model meant for the primary", async () => {
    const chain = targetChain([textResponse('u')], [textResponse('u')], [textResponse('from c')]);

    const llm = new VernLLM({
      ...chain.options,
      fallback: [
        { client: chain.b.client, model: 'b-model', name: 'b' },
        {
          client: chain.c.client,
          model: 'c-model',
          name: 'c',
          circuitBreaker: { threshold: 1, isolateByModel: true },
        },
      ],
    });
    llm.openCircuit({ index: 2, model: 'c-model' });

    // The override names a primary model. Checking its bucket would find it closed and let the call through.
    await expect(
      llm.call({ ...CALL, model: 'override-model', targets: ['c'] }),
    ).rejects.toMatchObject({ type: 'circuit_open' });
    expect(chain.c.create).not.toHaveBeenCalled();
  });

  it('leaves the per call model unused when the order leaves the primary out', async () => {
    const chain = targetChain(
      [textResponse('unused')],
      [textResponse('from b')],
      [textResponse('unused')],
    );

    const llm = new VernLLM(chain.options);

    await expect(llm.call({ ...CALL, model: 'override-model', targets: ['b'] })).resolves.toBe(
      'from b',
    );
    expect(chain.primary.create).not.toHaveBeenCalled();
    expect(chain.b.calls[0]?.model).toBe('b-model');
  });

  it.each([
    ['an unknown name', ['nope'], 'unknown_target'],
    ['an empty order', [], 'no_eligible_targets'],
    ['a repeated name', ['b', 'b'], 'no_eligible_targets'],
  ])(
    'rejects %s with its own code before any provider is contacted',
    async (_label, targets, code) => {
      const chain = targetChain(
        [textResponse('unused')],
        [textResponse('unused')],
        [textResponse('unused')],
      );

      const llm = new VernLLM(chain.options);

      await expect(llm.call({ ...CALL, targets })).rejects.toMatchObject({
        type: 'invalid_params',
        code,
        retryable: false,
      });
      expect(chain.primary.create).not.toHaveBeenCalled();
      expect(chain.b.create).not.toHaveBeenCalled();
      expect(chain.c.create).not.toHaveBeenCalled();
    },
  );

  it('lists the valid names in the unknown_target message', async () => {
    const chain = targetChain([textResponse('u')], [textResponse('u')], [textResponse('u')]);
    const llm = new VernLLM(chain.options);

    await expect(llm.call({ ...CALL, targets: ['nope'] })).rejects.toThrow(
      'Unknown target "nope". Valid targets: "primary", "b", "c"',
    );
  });

  it('sends a queued call once it fits, after usage reported under the estimate refunds the one ahead', async () => {
    vi.useFakeTimers();
    try {
      const { client, create } = createMockClient([
        {
          ...textResponse('ok'),
          usage: { prompt_tokens: 7000, completion_tokens: 1000, total_tokens: 8000 },
        },
        textResponse('ok'),
      ]);
      const llm = new VernLLM({
        client,
        model: 'test-model',
        rateLimit: {
          tokensPerMinute: 60_000,
          estimateTokens: (request) => Number(request.messages.at(-1)!.content),
        },
      });
      const send = (tokens: number) => llm.call({ userContent: String(tokens), jsonMode: false });

      const calls = [send(60_000), send(52_000), send(500)];
      await vi.advanceTimersByTimeAsync(500);

      expect(create).toHaveBeenCalledTimes(3);
      await expect(Promise.all(calls)).resolves.toEqual(['ok', 'ok', 'ok']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('deadline, abort and empty streams', () => {
  const usage = { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 };
  const text = (delta: string): WireStreamChunk => ({ type: 'text-delta', delta });
  const ping: WireStreamChunk = { type: 'ping' };
  const later = <V>(ms: number, value: V) =>
    new Promise<V>((resolve) => setTimeout(() => resolve(value), ms));

  /** A client that ignores the signal it is given, and counts streams that were closed. */
  function deafClient(respond: () => Promise<unknown>) {
    const closed = vi.fn();
    const client = {
      chat: {
        completions: {
          create: vi.fn(respond),
          createStream: vi.fn(async function* () {
            try {
              await respond();
              yield text('late');
              yield text('never read');
            } finally {
              closed();
            }
          }),
        },
      },
    } as unknown as LLMClient;

    return { client, closed };
  }

  const limiter = () => {
    const release = vi.fn();
    return {
      release,
      estimate: () => 1,
      acquire: async () => ({ waitedMs: 0, release }),
      signalRateLimit: () => {},
      reactToRateLimitHint: () => {},
    };
  };

  for (const stream of [false, true]) {
    for (const ending of ['deadline', 'signal'] as const) {
      for (const late of ['answer', 'failure'] as const) {
        it(`ends on ${ending} and drops a late ${late} from a deaf client, stream=${stream}`, async () => {
          let answered = false;
          const { client, closed } = deafClient(async () => {
            await later(60, undefined);
            answered = true;
            if (late === 'failure') throw new FakeApiError('late', 500);
            return { ...textResponse('late'), usage };
          });
          const rateLimit = limiter();
          const onUsage = vi.fn();
          const refundUsage = vi.fn();
          const llm = new VernLLM({ client, model: 'm', logger: 'silent', rateLimit, onUsage });
          const controller = new AbortController();
          if (ending === 'signal') setTimeout(() => controller.abort(), 10);

          await expect(
            llm.call({
              userContent: 'hi',
              jsonMode: false,
              // The same test body covers both, so the overload is picked as plain.
              stream: stream as false,
              signal: controller.signal,
              ...(ending === 'deadline' ? { deadlineMs: 10 } : {}),
              reserveUsage: async () => {},
              refundUsage,
            }),
          ).rejects.toMatchObject({
            type: 'aborted',
            code: ending === 'deadline' ? 'deadline_exceeded' : undefined,
          });
          expect(answered).toBe(false);
          expect(closed).not.toHaveBeenCalled();

          await later(90, undefined);
          expect(rateLimit.release).toHaveBeenCalledTimes(1);
          expect(refundUsage).toHaveBeenCalledTimes(1);
          expect(onUsage).not.toHaveBeenCalled();
          expect(closed).toHaveBeenCalledTimes(stream ? 1 : 0);
        });
      }
    }
  }

  it('sends nothing when the call was aborted before the request went out', async () => {
    const controller = new AbortController();
    const { client, create } = createMockClient([textResponse('never')]);
    const llm = new VernLLM({
      client,
      model: 'm',
      logger: 'silent',
      middleware: [
        {
          name: 'aborts',
          transform: () => {
            controller.abort();
            return {};
          },
        },
      ],
    });

    await expect(
      llm.call({ userContent: 'hi', jsonMode: false, signal: controller.signal }),
    ).rejects.toMatchObject({ type: 'aborted' });
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps deadlineMs running through pings while retries run', async () => {
    let attempts = 0;
    const client = {
      chat: {
        completions: {
          create: vi.fn(),
          async *createStream() {
            attempts += 1;
            yield ping;
            await later(5, undefined);
            throw new FakeApiError('busy', 429, { 'retry-after': '5' });
          },
        },
      },
    } as unknown as LLMClient;
    const llm = new VernLLM({ client, model: 'm', logger: 'silent' });

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
      deadlineMs: 40,
    });

    await expect(finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await expect(drain(chunks)).rejects.toMatchObject({ code: 'deadline_exceeded' });
    expect(attempts).toBe(1);
  });

  it('stops deadlineMs at the first content after a ping', async () => {
    const client = {
      chat: {
        completions: {
          create: vi.fn(),
          async *createStream() {
            yield ping;
            yield text('a');
            await later(60, undefined);
            yield text('b');
          },
        },
      },
    } as unknown as LLMClient;
    const llm = new VernLLM({ client, model: 'm', logger: 'silent' });

    const { finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
      deadlineMs: 20,
    });

    await expect(finalResult).resolves.toBe('ab');
  });

  for (const stream of [false, true]) {
    it(`reports the usage of an empty response as empty_response, stream=${stream}`, async () => {
      const client = {
        chat: {
          completions: {
            create: async () => ({ choices: [{ message: { content: '' } }], usage }),
            async *createStream() {
              yield { type: 'usage', usage };
              yield { type: 'finish', reason: 'stop' };
            },
          },
        },
      } as unknown as LLMClient;
      const onUsageFailure = vi.fn();
      const rateLimit = limiter();
      const llm = new VernLLM({
        client,
        model: 'm',
        logger: 'silent',
        maxRetries: 0,
        rateLimit,
        onUsageFailure,
      });

      const params = { userContent: 'hi', jsonMode: false as const };
      // A usage chunk opens the stream, so a streamed failure is on `finalResult`.
      const outcome = stream
        ? llm.call({ ...params, stream: true }).then((result) => result.finalResult)
        : llm.call(params);

      await expect(outcome).rejects.toMatchObject({ type: 'api', code: 'empty_response' });
      expect(onUsageFailure).toHaveBeenCalledTimes(1);
      expect(onUsageFailure.mock.calls[0]?.[0]).toMatchObject({ totalTokens: 7 });
      expect(rateLimit.release).toHaveBeenCalledTimes(1);
      expect(rateLimit.release).toHaveBeenCalledWith(7);
    });
  }
});

describe('deadline against content, hooks and late streams', () => {
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const text = (delta: string): WireStreamChunk => ({ type: 'text-delta', delta });
  const ping: WireStreamChunk = { type: 'ping' };

  function streaming(
    createStream: () => AsyncIterable<WireStreamChunk>,
    options: Partial<VernLLMOptions> = {},
  ) {
    const client = {
      chat: { completions: { create: vi.fn(), createStream: vi.fn(createStream) } },
    } as unknown as LLMClient;

    return new VernLLM({ client, model: 'm', logger: 'silent', ...options });
  }

  const call = (llm: VernLLM) =>
    llm.call({ userContent: 'hi', jsonMode: false, stream: true, deadlineMs: 30 });

  const hooks: VernLLMMiddleware[] = [
    {
      name: 'a slow dispatch hook',
      dispatch: async (_request, next) => {
        await next();
        await later(60);
      },
    },
    { name: 'a slow onEvent', onEvent: () => later(60) },
  ];

  for (const hook of hooks) {
    for (const before of [[], [ping]]) {
      it(`keeps a stream that has content despite ${hook.name}, pinged=${before.length > 0}`, async () => {
        const llm = streaming(
          async function* () {
            yield* before;
            yield text('a');
            await later(50);
            yield text('b');
          },
          { middleware: [hook] },
        );

        const { chunks, finalResult } = await call(llm);

        await expect(finalResult).resolves.toBe('ab');
        await expect(drain(chunks)).resolves.toHaveLength(2);
      });
    }
  }

  it('runs the deadline until the call returns, so a slow wrap can outlast it', async () => {
    const llm = streaming(
      async function* () {
        yield text('a');
        await later(100);
        yield text('b');
      },
      {
        middleware: [
          {
            name: 'slow-wrap',
            wrap: async (_request, next) => {
              const result = await next();
              await later(60);
              return result;
            },
          },
        ],
      },
    );

    const { chunks, finalResult } = await call(llm);

    await expect(finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await expect(drain(chunks)).rejects.toMatchObject({ code: 'deadline_exceeded' });
  });

  // The returned stream is the second chain's, so content on the first one does not count for it.
  it('keeps the deadline on a second chain still waiting when the first has content', async () => {
    let opened = 0;
    const llm = streaming(
      async function* () {
        if (++opened === 1) {
          yield text('first');
          return;
        }
        for (let i = 0; i < 20; i++) {
          yield ping;
          await later(10);
        }
        yield text('second');
      },
      {
        middleware: [
          {
            name: 'race',
            reruns: true,
            wrap: async (_request, next) => {
              const [, second] = await Promise.all([next(), next.again!()]);
              return second;
            },
          },
        ],
      },
    );

    const { finalResult } = await call(llm);

    await expect(finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
  });

  // The call has not returned yet, so the deadline still bounds the second chain.
  it('bounds a chain started after an earlier one already had content', async () => {
    let opened = 0;
    const llm = streaming(
      async function* () {
        if (++opened === 1) {
          yield text('first');
          return;
        }
        for (let i = 0; i < 20; i++) {
          yield ping;
          await later(10);
        }
        yield text('second');
      },
      {
        middleware: [
          {
            name: 'again',
            reruns: true,
            wrap: async (_request, next) => {
              await next();
              await later(5);
              return next.again!();
            },
          },
        ],
      },
    );

    const { finalResult } = await call(llm);

    await expect(finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
  });

  // Before the call returns one signal serves every chain, so the earlier stream ends too. It says why.
  it('names the deadline when a chain started after it ends a stream with content', async () => {
    const llm = streaming(
      async function* () {
        yield text('first');
        await later(100);
        yield text('second');
      },
      {
        middleware: [
          {
            name: 'again-late',
            reruns: true,
            wrap: async (_request, next) => {
              const first = await next();
              await later(50);
              await next.again!().catch(() => {});
              return first;
            },
          },
        ],
      },
    );

    const { chunks, finalResult } = await call(llm);

    await expect(finalResult).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await expect(drain(chunks)).rejects.toMatchObject({ code: 'deadline_exceeded' });
  });

  it('pulls no further and tells the limiter nothing from a stream that hints too late', async () => {
    const reactToRateLimitHint = vi.fn();
    const llm = streaming(
      async function* () {
        await later(60);
        yield { type: 'rate_limit_hint', hint: { remainingRequests: 0 } } as WireStreamChunk;
        yield text('late');
      },
      {
        rateLimit: {
          estimate: () => 1,
          acquire: async () => ({ waitedMs: 0, release: () => {} }),
          signalRateLimit: () => {},
          reactToRateLimitHint,
        },
      },
    );

    await expect(call(llm)).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await later(60);

    expect(reactToRateLimitHint).not.toHaveBeenCalled();
  });

  /** A stream whose `return` only closes a connection that is already open. */
  function handMade(open: Promise<unknown>) {
    let opened = false;
    const close = vi.fn();
    const iterator: AsyncIterator<WireStreamChunk> = {
      next: async () => {
        await open;
        opened = true;
        return { done: false, value: text('late') };
      },
      return: async () => {
        if (opened) close();
        return { done: true, value: undefined };
      },
    };

    return { llm: streaming(() => ({ [Symbol.asyncIterator]: () => iterator })), close };
  }

  it('closes a stream that opens only after the deadline', async () => {
    const { llm, close } = handMade(later(60));

    await expect(call(llm)).rejects.toMatchObject({ code: 'deadline_exceeded' });
    expect(close).not.toHaveBeenCalled();
    await later(60);

    expect(close).toHaveBeenCalled();
  });

  it('closes a stream whose read never settles, through its return', async () => {
    const close = vi.fn();
    const llm = streaming(() => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<WireStreamChunk>>(() => {}),
        return: async () => {
          close();
          return { done: true as const, value: undefined };
        },
      }),
    }));

    await expect(call(llm)).rejects.toMatchObject({ code: 'deadline_exceeded' });
    await later(0);

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('which chain a returned stream waits for', () => {
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const text = (delta: string): WireStreamChunk => ({ type: 'text-delta', delta });

  function llmWith(
    createStream: () => AsyncIterable<WireStreamChunk>,
    middleware: VernLLMMiddleware[],
  ) {
    const client = {
      chat: { completions: { create: vi.fn(), createStream: vi.fn(createStream) } },
    } as unknown as LLMClient;

    return new VernLLM({ client, model: 'm', logger: 'silent', middleware });
  }

  const call = (llm: VernLLM) =>
    llm.call({ userContent: 'hi', jsonMode: false, stream: true, deadlineMs: 30 });

  /** Content at once, then more after the deadline. */
  const healthy = async function* () {
    yield text('a');
    await later(60);
    yield text('b');
  };

  const pingsThen = (delta: string) =>
    async function* (): AsyncGenerator<WireStreamChunk> {
      for (let i = 0; i < 8; i++) {
        yield { type: 'ping' };
        await later(10);
      }
      yield text(delta);
    };

  it('leaves the winner alone while a cancelled chain is still in its hook', async () => {
    let sent = 0;
    const llm = llmWith(healthy, [
      {
        name: 'keep-first',
        reruns: true,
        wrap: async (_request, next) => {
          const first = next();
          next.again!().catch(() => {});
          return first;
        },
      },
      {
        name: 'stuck',
        dispatch: async (_request, next) => {
          if (++sent === 2) await later(120);
          await next();
        },
      },
    ]);

    await expect((await call(llm)).finalResult).resolves.toBe('ab');
    await later(100);
  });

  it('does not bring the deadline back for a chain started after the call returned', async () => {
    let again!: () => Promise<unknown>;
    let opened = 0;
    const llm = llmWith(
      () => (++opened === 1 ? healthy() : pingsThen('z')()),
      [
        {
          name: 'keeps-again',
          reruns: true,
          wrap: async (_request, next) => {
            const first = await next();
            again = () => next.again!();
            return first;
          },
        },
      ],
    );

    const { finalResult } = await call(llm);
    await later(40);
    void again().catch(() => {});

    await expect(finalResult).resolves.toBe('ab');
  });

  it('waits for the earlier chain whose result a wrap returns, not the latest one', async () => {
    let opened = 0;
    const llm = llmWith(
      () => (++opened === 1 ? pingsThen('slow')() : healthy()),
      [
        {
          name: 'keep-first',
          reruns: true,
          wrap: async (_request, next) => {
            const first = await next();
            await next.again!();
            return first;
          },
        },
      ],
    );

    await expect((await call(llm)).finalResult).rejects.toMatchObject({
      code: 'deadline_exceeded',
    });
  });

  // A spread copy, as a guard makes, keeps the `meta` that says which chain answered.
  it('still bounds pings behind a wrap that copies the result', async () => {
    const llm = llmWith(pingsThen('late'), [
      {
        name: 'copies',
        wrap: async (_request, next) => {
          const result = await next();
          const value = result.value as { finalResult: Promise<unknown> };
          return {
            ...result,
            value: { ...value, finalResult: value.finalResult.then((v) => v) },
          };
        },
      },
    ]);

    await expect((await call(llm)).finalResult).rejects.toMatchObject({
      code: 'deadline_exceeded',
    });
  });

  it.each([
    ['copies the meta', (r: CallResult) => ({ ...r, meta: { ...r.meta! } })],
    ['keeps only the value', (r: CallResult) => ({ value: r.value })],
  ])('still bounds pings behind a wrap that %s', async (_name, rebuild) => {
    const llm = llmWith(pingsThen('late'), [
      { name: 'rebuild', wrap: async (_request, next) => rebuild(await next()) },
    ]);

    await expect((await call(llm)).finalResult).rejects.toMatchObject({
      code: 'deadline_exceeded',
    });
  });

  it('ends the deadline on return when a wrap hides which chain answered', async () => {
    const llm = llmWith(pingsThen('late'), [
      {
        name: 'hides',
        wrap: async (_request, next) => {
          const value = (await next()).value as object;
          return { value: { ...value } };
        },
      },
    ]);

    await expect((await call(llm)).finalResult).resolves.toBe('late');
  });
});

describe('VernLLM output that stopped at the token limit, plain and streamed', () => {
  const tool = { name: 'lookup', description: 'Looks up', parameters: { type: 'object' } };
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };

  interface Answer {
    content?: string;
    toolArgs?: string;
    refusal?: boolean;
    reason?: string;
    /** Where the refusal chunk comes on a stream. */
    refusalLast?: boolean;
  }

  /** One client that gives the same answer to a plain and to a streamed call. */
  function clientFor({ content, toolArgs, refusal, reason = 'length', refusalLast }: Answer) {
    const create = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: content ?? '',
            ...(refusal ? { refusal: 'no' } : {}),
            ...(toolArgs === undefined
              ? {}
              : {
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function' as const,
                      function: { name: 'lookup', arguments: toolArgs },
                    },
                  ],
                }),
          },
          finish_reason: reason,
        },
      ],
      usage,
    }));
    const createStream = vi.fn(async function* (): AsyncGenerator<WireStreamChunk> {
      if (refusal && !refusalLast) yield { type: 'refusal' };
      if (content) yield { type: 'text-delta', delta: content };
      if (toolArgs !== undefined) {
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 'call_1',
          name: 'lookup',
          argumentsDelta: toolArgs,
        };
      }
      yield { type: 'finish', reason };
      if (refusal && refusalLast) yield { type: 'refusal' };
      yield { type: 'usage', usage };
    });
    const client: LLMClient = { chat: { completions: { create, createStream } } };

    return { client, create, createStream };
  }

  async function settle(llm: VernLLM, stream: boolean, call: Record<string, unknown> = {}) {
    try {
      const result: unknown = await llm.call({ userContent: 'hi', ...call, stream } as never);
      return {
        value: stream ? await (result as { finalResult: Promise<unknown> }).finalResult : result,
      };
    } catch (error) {
      const { type, code } = error as LLMError;
      return { error: { type, code } };
    }
  }

  const schema = z.object({ a: z.number() });
  const jsonSchema = { name: 'A', schema: { type: 'object' } };
  const partial = { error: { type: 'parse', code: 'response_truncated' } };
  const empty = { error: { type: 'api', code: 'response_truncated' } };
  const refused = { error: { type: 'invalid_params', code: 'model_refused' } };
  const calls = {
    value: { type: 'tool_calls', toolCalls: [{ id: 'call_1', name: 'lookup', arguments: {} }] },
  };

  it.each<[string, Answer, Record<string, unknown>, unknown]>([
    ['complete JSON in JSON mode', { content: '{"a":1}' }, { jsonMode: true }, partial],
    ['complete JSON with a schema', { content: '{"a":1}' }, { schema }, partial],
    ['complete JSON with a jsonSchema', { content: '{"a":1}' }, { jsonSchema }, partial],
    ['plain text', { content: 'par' }, {}, { value: 'par' }],
    ['nothing for a plain call', {}, {}, empty],
    ['nothing in JSON mode', {}, { jsonMode: true }, empty],
    ['blank text', { content: '  ' }, {}, empty],
    ['only a refusal', { refusal: true }, {}, refused],
    ['a late refusal', { refusal: true, refusalLast: true }, { jsonMode: true }, refused],
    ['blank text and a refusal', { content: ' ', refusal: true }, { jsonMode: true }, refused],
    [
      'a schema failure',
      { content: '{', reason: 'schema_enforcement_failed' },
      { jsonSchema },
      { error: { type: 'validation', code: 'schema_enforcement_failed' } },
    ],
    ['tool calls', { toolArgs: '{}' }, { tools: [tool] }, calls],
    ['tool calls in JSON mode', { toolArgs: '{}' }, { tools: [tool], jsonMode: true }, calls],
    ['cut off arguments', { toolArgs: '{"q":' }, { tools: [tool], jsonMode: true }, partial],
  ])('agree on %s', async (_, answer, call, expected) => {
    for (const stream of [false, true]) {
      const { client } = clientFor(answer);
      const llm = new VernLLM({ client, model: 'm', maxRetries: 0 });

      expect(await settle(llm, stream, call)).toEqual(expected);
    }
  });

  it.each([false, true])(
    'never counts empty cutoffs toward the breaker, and falls back (stream %s)',
    async (stream) => {
      const primary = clientFor({});
      const backup = clientFor({ content: '{"a":1}', reason: 'stop' });
      const parseJson = vi.fn(JSON.parse);
      const detectSoftFailure = vi.fn(() => undefined);
      const onUsage = vi.fn();
      const onUsageFailure = vi.fn();
      const warn = vi.fn();
      const llm = new VernLLM({
        client: primary.client,
        model: 'm',
        maxRetries: 1,
        baseDelayMs: 0,
        circuitBreaker: { threshold: 1 },
        fallback: { client: backup.client, model: 'other' },
        logger: { debug: vi.fn(), warn, error: vi.fn() },
        parseJson,
        detectSoftFailure,
        onUsage,
        onUsageFailure,
      });

      for (let i = 0; i < 5; i++) {
        expect(await settle(llm, stream, { jsonMode: true })).toEqual({ value: { a: 1 } });
      }

      expect(stream ? primary.createStream : primary.create).toHaveBeenCalledTimes(10);
      expect(llm.getCircuitStates()[0]?.state).toBe('closed');
      expect(onUsageFailure).toHaveBeenCalledTimes(10);
      expect(onUsage).toHaveBeenCalledTimes(5);
      // Logged as attempts, not as a failure that nothing follows.
      const failures = warn.mock.calls.flat().filter((line) => line.includes('usage failure'));
      expect(failures).toHaveLength(10);
      expect(failures[0]).toContain('attempt 1/2');
      expect(failures[1]).toContain('attempt 2/2');
      // Asked about the fallback answers only.
      expect(parseJson).toHaveBeenCalledTimes(5);
      expect(detectSoftFailure).toHaveBeenCalledTimes(5);
    },
  );

  it.each([false, true])(
    'gives a cachedCall and its joiner the same error and stores nothing (stream %s)',
    async (stream) => {
      const { client, create, createStream } = clientFor({ content: '{"a":1}' });
      const onUsageFailure = vi.fn();
      const llm = new VernLLM({ client, model: 'm', maxRetries: 0, onUsageFailure });
      const run = async () => {
        const result: unknown = await llm.cachedCall({
          cacheKey: 'cut',
          ttl: 60_000,
          call: { userContent: 'hi', jsonMode: true, stream },
        });
        return stream ? (result as { finalResult: Promise<unknown> }).finalResult : result;
      };
      const provider = stream ? createStream : create;

      const shared = await Promise.allSettled([run(), run()]);

      expect(shared).toMatchObject([
        { status: 'rejected', reason: { code: 'response_truncated' } },
        { status: 'rejected', reason: { code: 'response_truncated' } },
      ]);
      expect(provider).toHaveBeenCalledOnce();
      expect(onUsageFailure).toHaveBeenCalledOnce();

      await expect(run()).rejects.toMatchObject({ code: 'response_truncated' });
      expect(provider).toHaveBeenCalledTimes(2);
    },
  );
});
