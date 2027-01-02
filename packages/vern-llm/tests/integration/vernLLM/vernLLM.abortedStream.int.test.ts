import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fromOpenAICompatible } from '../../../src/adapters/openai/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { drain } from '../../helpers.js';
import { startRealSdkServer, type RealSdkServer } from '../../realSdkServer.js';

import type { LLMClient, VernLLMMiddleware, WireStreamChunk } from '../../../src/types/index.js';

describe('a real stream stopped after its first chunk', () => {
  let server: RealSdkServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  /** The OpenAI SDK ends an aborted stream without an error, which reads like a finished answer. */
  async function stalledAfter(delta: unknown) {
    server = await startRealSdkServer([
      {
        raw: (res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        },
      },
    ]);

    return fromOpenAICompatible(new OpenAI({ apiKey: 'k', baseURL: server.url, maxRetries: 0 }));
  }

  it('rejects as aborted and refunds the reservation when the caller aborts', async () => {
    const client = await stalledAfter({ content: 'Hello' });
    const llm = new VernLLM({ client, model: 'gpt-4o', maxRetries: 0 });
    const refundUsage = vi.fn();
    const controller = new AbortController();

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      stream: true,
      signal: controller.signal,
      reserveUsage: async () => {},
      refundUsage,
    });
    const reading = drain(chunks);
    controller.abort();

    await expect(reading).rejects.toMatchObject({ type: 'aborted' });
    await expect(finalResult).rejects.toMatchObject({ type: 'aborted' });
    expect(refundUsage).toHaveBeenCalledOnce();
  });

  it('gives a half open trial back on a break instead of closing the circuit', async () => {
    const client = await stalledAfter({ content: 'Hello' });
    const llm = new VernLLM({
      client,
      model: 'gpt-4o',
      maxRetries: 0,
      circuitBreaker: { threshold: 1, cooldownMs: 1 },
    });
    llm.openCircuit();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const { chunks, finalResult } = await llm.call({ userContent: 'hi', stream: true });
    for await (const _ of chunks) break;

    await expect(finalResult).rejects.toMatchObject({ type: 'aborted' });
    expect(llm.getCircuitState()).toBe('half-open');
  });

  it('never caches the cut off text of a cachedCall whose only reader left', async () => {
    const client = await stalledAfter({ content: 'Hello' });
    const llm = new VernLLM({ client, model: 'gpt-4o', maxRetries: 0 });
    const params = { cacheKey: 'k', ttl: 60, call: { userContent: 'hi', stream: true } } as const;

    for (let requests = 1; requests <= 2; requests++) {
      const { chunks, finalResult } = await llm.cachedCall(params);
      for await (const _ of chunks) break;

      await expect(finalResult).rejects.toMatchObject({ type: 'aborted' });
      // The shared stream settles after this caller has already left.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(server!.requests).toHaveLength(requests);
    }
  });

  it('reports an aborted tool call as aborted, not as broken arguments', async () => {
    const client = await stalledAfter({
      tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a":' } }],
    });
    const llm = new VernLLM({ client, model: 'gpt-4o', maxRetries: 0 });
    const controller = new AbortController();

    const { finalResult } = await llm.call({
      userContent: 'hi',
      stream: true,
      tools: [{ name: 'f', description: 'f', parameters: { type: 'object', properties: {} } }],
      signal: controller.signal,
    });
    controller.abort();

    await expect(finalResult).rejects.toMatchObject({ type: 'aborted' });
  });
});

describe('the reason a caller aborts with', () => {
  const reason = new Error('user left the page');
  const call = { userContent: 'hi', jsonMode: false } as const;
  const cached = { cacheKey: 'k', ttl: 60 };
  const aborted = { type: 'aborted', code: undefined, cause: reason };

  /** Never answers a plain call. A stream sends `first`, when given, then nothing more. */
  function hanging(first?: string, middleware: VernLLMMiddleware[] = []) {
    const stopped = (signal: AbortSignal) =>
      new Promise<never>((_, reject) => {
        const stop = () => reject(new Error('socket closed'));
        if (signal.aborted) stop();
        signal.addEventListener('abort', stop);
      });
    const create = vi.fn((_request: unknown, { signal }: { signal: AbortSignal }) =>
      stopped(signal),
    );
    const createStream = vi.fn(async function* (
      _request: unknown,
      { signal }: { signal: AbortSignal },
    ): AsyncGenerator<WireStreamChunk> {
      if (first) yield { type: 'text-delta', delta: first };
      await stopped(signal);
    });
    const client = { chat: { completions: { create, createStream } } } as LLMClient;
    return { llm: new VernLLM({ client, model: 'm', middleware }), create, createStream };
  }

  it.each(['call', 'cachedCall'] as const)('is on `cause` of a plain %s', async (method) => {
    for (const early of [true, false]) {
      const { llm, create } = hanging();
      const controller = new AbortController();
      if (early) controller.abort(reason);

      const params = { ...call, signal: controller.signal };
      const result =
        method === 'call' ? llm.call(params) : llm.cachedCall({ ...cached, call: params });
      const assertion = expect(result).rejects.toMatchObject(aborted);
      if (!early) await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      controller.abort(reason);

      await assertion;
    }
  });

  it.each(['call', 'cachedCall'] as const)('is on `cause` of a streamed %s', async (method) => {
    for (const first of [undefined, 'Hello']) {
      const { llm, createStream } = hanging(first);
      const controller = new AbortController();
      const params = {
        ...call,
        stream: true,
        signal: controller.signal,
      } as const;

      const opening =
        method === 'call' ? llm.call(params) : llm.cachedCall({ ...cached, call: params });
      if (first) {
        const { chunks, finalResult } = await opening;
        const assertions = [
          expect(drain(chunks)).rejects.toMatchObject(aborted),
          expect(finalResult).rejects.toMatchObject(aborted),
        ];
        controller.abort(reason);
        await Promise.all(assertions);
      } else {
        const assertion = expect(opening).rejects.toMatchObject(aborted);
        await vi.waitFor(() => expect(createStream).toHaveBeenCalledOnce());
        controller.abort(reason);
        await assertion;
      }
    }
  });

  it('reaches only its own caller when a request is shared', async () => {
    const { llm, createStream } = hanging('Hello');
    const leave = [new AbortController(), new AbortController()];
    const reasons = [reason, new Error('server is shutting down')];

    const results = await Promise.all(
      leave.map(({ signal }) =>
        llm.cachedCall({ ...cached, signal, call: { ...call, stream: true } }),
      ),
    );
    expect(createStream).toHaveBeenCalledOnce();

    for (const [index, controller] of leave.entries()) {
      const rejected = expect(results[index]!.finalResult).rejects.toMatchObject({
        type: 'aborted',
        cause: reasons[index],
      });
      controller.abort(reasons[index]);
      await rejected;
    }
  });

  it.each(['call', 'cachedCall'] as const)(
    'is not made up for a %s without one',
    async (method) => {
      const { llm } = hanging('Hello');
      const controller = new AbortController();
      const params = { ...call, stream: true, signal: controller.signal } as const;
      const open = () =>
        method === 'call' ? llm.call(params) : llm.cachedCall({ ...cached, call: params });

      const left = await open();
      for await (const _ of left.chunks) break;
      const stopped = await open();
      controller.abort();

      for (const { finalResult } of [left, stopped]) {
        await expect(finalResult).rejects.toMatchObject({ type: 'aborted', cause: undefined });
      }
    },
  );

  it('leaves the stream a wrap returns as it is', async () => {
    const own = { chunks: (async function* () {})(), finalResult: Promise.resolve('mine') };

    const { llm } = hanging(undefined, [{ name: 'own', wrap: async () => ({ value: own }) }]);

    const { signal } = new AbortController();
    const result = await llm.cachedCall({ ...cached, signal, call: { ...call, stream: true } });

    expect(result).toBe(own);
  });

  it('leaves a deadline without a `cause`', async () => {
    const { llm } = hanging();

    await expect(llm.call({ ...call, deadlineMs: 5 })).rejects.toMatchObject({
      code: 'deadline_exceeded',
      cause: undefined,
    });
  });
});
