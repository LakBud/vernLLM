import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fromOpenAICompatible } from '../../../src/adapters/openai/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { drain } from '../../helpers.js';
import { startRealSdkServer, type RealSdkServer } from '../../realSdkServer.js';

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
