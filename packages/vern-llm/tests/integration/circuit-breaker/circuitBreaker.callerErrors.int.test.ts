import { describe, expect, it, vi } from 'vitest';

import { VernLLM } from '../../../src/vernLLM.js';
import { FakeApiError, createMockClient, jsonResponse, textResponse } from '../../helpers.js';

import type { CallParams, ConversationTurn, LLMError } from '../../../src/index.js';

describe('VernLLM workflow, circuit breaker ignores caller side errors', () => {
  it('repeated 400s from one caller never open the circuit for healthy traffic', async () => {
    const { client, create } = createMockClient([
      new FakeApiError('bad request', 400),
      new FakeApiError('bad request', 400),
      new FakeApiError('bad request', 400),
      jsonResponse({ ok: true }),
    ]);

    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      circuitBreaker: { threshold: 3, cooldownMs: 30_000 },
    });

    for (let i = 0; i < 3; i++) {
      await expect(llm.call({ jsonMode: true, userContent: 'u' })).rejects.toMatchObject({
        status: 400,
      });
    }

    expect(llm.getCircuitState()).toBe('closed');
    await expect(llm.call({ jsonMode: true, userContent: 'u' })).resolves.toEqual({ ok: true });
    expect(create).toHaveBeenCalledTimes(4);
  });

  it.each([402, 413])(
    'a %i fails fast on the first attempt and leaves the circuit closed',
    async (status) => {
      const { client, create } = createMockClient([
        new FakeApiError('rejected', status),
        jsonResponse({ ok: true }),
      ]);

      const llm = new VernLLM({
        client,
        model: 'm',
        maxRetries: 3,
        baseDelayMs: 0,
        circuitBreaker: { threshold: 1, cooldownMs: 30_000 },
      });

      await expect(llm.call({ userContent: 'u' })).rejects.toMatchObject({ status });
      expect(create).toHaveBeenCalledTimes(1);
      expect(llm.getCircuitState()).toBe('closed');
    },
  );

  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const toolTurns = (content: unknown): ConversationTurn[] => [
    { role: 'user', content: 'q' },
    { role: 'assistant', toolCalls: [{ id: '1', name: 't', arguments: {} }] },
    { role: 'tool', toolResults: [{ toolCallId: '1', content }] },
  ];

  it.each<[string, Partial<CallParams<unknown>>]>([
    ['a BigInt tool result', { history: toolTurns({ id: 10n }) }],
    ['a circular tool result', { history: toolTurns(circular) }],
    [
      'a tool schema holding a function',
      { tools: [{ name: 't', description: 't', parameters: { parse: () => {} } }] },
    ],
    [
      'a BigInt in a tool schema',
      { tools: [{ name: 't', description: 't', parameters: { max: 1n } }] },
    ],
    ['a circular tool schema', { tools: [{ name: 't', description: 't', parameters: circular }] }],
    ['a BigInt in a jsonSchema', { jsonSchema: { name: 'n', schema: { max: 1n } } }],
  ])('%s fails as invalid_params, once, and leaves the circuit closed', async (_label, params) => {
    // Real SDKs serialize the request before sending it.
    const { client, create } = createMockClient([
      (request) => {
        JSON.stringify(request);
        return textResponse('ok');
      },
    ]);
    const retries = vi.fn();
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 2,
      baseDelayMs: 1,
      circuitBreaker: { threshold: 1 },
      onEvent: (event) => {
        if (event.kind === 'retry') retries();
      },
      // An entry with a `transform` gets its own copy of the request.
      middleware: [{ name: 'copy', transform: () => ({}) }],
    });

    const error: unknown = await llm.call({ userContent: 'u', ...params }).catch((e) => e);

    expect(error).toMatchObject({ type: 'invalid_params', retryable: false });
    expect((error as LLMError).cause).toBeInstanceOf(Error);
    expect(retries).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(llm.getCircuitState()).toBe('closed');
    await expect(llm.call({ userContent: 'u' })).resolves.toBe('ok');
  });

  it.each<[string, (schema: Record<string, unknown>) => Partial<CallParams<unknown>>]>([
    [
      'tool parameters',
      (schema) => ({ tools: [{ name: 't', description: 't', parameters: schema }] }),
    ],
    ['a jsonSchema', (schema) => ({ jsonMode: false, jsonSchema: { name: 'n', schema } })],
  ])('checks %s again when a reused object was changed', async (_label, using) => {
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'm', logger: 'silent', maxRetries: 0 });
    const schema: Record<string, unknown> = { type: 'object' };
    const send = () => llm.call({ userContent: 'u', ...using(schema) }).catch((e: unknown) => e);

    await send();
    expect(create).toHaveBeenCalledTimes(1);
    schema.self = schema;

    expect(await send()).toMatchObject({ type: 'invalid_params' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('a 5xx still opens the circuit', async () => {
    const { client } = createMockClient([new FakeApiError('down', 503)]);

    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 0,
      circuitBreaker: { threshold: 1, cooldownMs: 30_000 },
    });

    await expect(llm.call({ userContent: 'u' })).rejects.toMatchObject({ status: 503 });
    expect(llm.getCircuitState()).toBe('open');
  });
});
