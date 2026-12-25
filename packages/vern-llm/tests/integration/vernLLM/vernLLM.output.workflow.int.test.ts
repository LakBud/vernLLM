import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { InMemoryCacheAdapter, VernLLM } from '../../../src/index.js';
import { createMockClient, createMockStreamingClient, drain, FakeApiError } from '../../helpers.js';

import type { CallParams, LLMClient, StreamCallResult } from '../../../src/types/index.js';

/**
 * What a call returns must depend on the call, never on which target answered. Every case runs
 * through `VernLLM` with one target that has a JSON mode, like OpenAI, and one that does not, like
 * Claude, in both orders.
 */
const schema = z.object({ name: z.string(), age: z.number().optional() });
const jsonSchema = {
  name: 'person',
  schema: {
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name'],
    additionalProperties: false,
  },
};
const ANSWER = '{"name":"Ada"}';
const PARSED = { name: 'Ada' };

type Kind = 'json' | 'noJson';

/** A target that answers with JSON text, or fails with a 503. */
function target(kind: Kind, { down = false, stream = false } = {}) {
  const failure = new FakeApiError('down', 503);
  const mock = stream
    ? createMockStreamingClient([down ? failure : [{ type: 'text-delta', delta: ANSWER }]])
    : createMockClient([down ? failure : { choices: [{ message: { content: ANSWER } }] }]);
  const client: LLMClient = { ...mock.client, supportsJsonObjectMode: kind === 'json' };

  return { client, calls: mock.calls };
}

function pair(
  first: Kind,
  second: Kind,
  options: { firstDown: boolean; stream?: boolean; cache?: InMemoryCacheAdapter },
) {
  const primary = target(first, { down: options.firstDown, stream: options.stream });
  const fallback = target(second, { stream: options.stream });
  const llm = new VernLLM({
    name: 'primary',
    client: primary.client,
    model: 'a',
    maxRetries: 0,
    fallback: { name: 'fallback', client: fallback.client, model: 'b' },
    cache: options.cache,
  });

  return { llm, primary, fallback };
}

const ORDERS: Array<[Kind, Kind]> = [
  ['json', 'noJson'],
  ['noJson', 'json'],
];

describe.each(ORDERS)('output shape, %s primary with a %s fallback', (first, second) => {
  describe.each([
    ['primary answers', false],
    ['fallback answers', true],
  ])('%s', (_label, firstDown) => {
    describe.each([
      ['plain', false],
      ['streaming', true],
    ])('%s call', (_kind, stream) => {
      const run = async (params: Partial<CallParams<unknown>>) => {
        const { llm } = pair(first, second, { firstDown, stream });
        const result = await llm.call({ userContent: 'Who?', ...params, stream });

        if (!stream) return result;

        const { chunks, finalResult } = result as StreamCallResult<unknown>;
        await drain(chunks);
        return finalResult;
      };

      it('returns text when no JSON option is set', async () => {
        await expect(run({})).resolves.toBe(ANSWER);
      });

      it('returns the validated object for `schema` alone', async () => {
        await expect(run({ schema })).resolves.toEqual(PARSED);
      });

      it('returns the parsed object for `jsonSchema` alone', async () => {
        await expect(run({ jsonSchema })).resolves.toEqual(PARSED);
      });

      it('returns the validated object for `schema` with `jsonSchema`', async () => {
        await expect(run({ schema, jsonSchema })).resolves.toEqual(PARSED);
      });
    });
  });
});

describe('the request each target gets for `schema` alone', () => {
  it('keeps the JSON mode on a target that has one', async () => {
    const { llm, primary } = pair('json', 'noJson', { firstDown: false });

    await llm.call({ userContent: 'Who?', schema });

    expect(primary.calls[0]!.response_format).toEqual({ type: 'json_object' });
  });

  it('sends a generated schema to a target without one, and adds no prompt text', async () => {
    const { llm, fallback } = pair('json', 'noJson', { firstDown: true });

    await llm.call({ userContent: 'Who?', schema });

    expect(fallback.calls[0]!.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'response',
        strict: false,
        schema: {
          type: 'object',
          properties: { name: { type: 'string' }, age: { type: 'number' } },
          required: ['name'],
          additionalProperties: false,
        },
      },
    });
    expect(fallback.calls[0]!.messages).toEqual([{ role: 'user', content: 'Who?' }]);
  });

  it('sends a caller `jsonSchema` untouched', async () => {
    const { llm, fallback } = pair('json', 'noJson', { firstDown: true });

    await llm.call({ userContent: 'Who?', schema, jsonSchema });

    expect(fallback.calls[0]!.response_format).toMatchObject({
      json_schema: { name: 'person', schema: jsonSchema.schema, strict: true },
    });
  });

  it('runs transforms and dropped limits through the caller schema', async () => {
    const strictSchema = z.object({ name: z.string().max(2) });
    const { llm } = pair('json', 'noJson', { firstDown: true });
    const lengths = z.object({ name: z.string().transform((name) => name.length) });

    await expect(llm.call({ userContent: 'Who?', schema: lengths })).resolves.toEqual({ name: 3 });
    await expect(llm.call({ userContent: 'Who?', schema: strictSchema })).rejects.toMatchObject({
      attempts: expect.arrayContaining([
        expect.objectContaining({ error: expect.objectContaining({ type: 'validation' }) }),
      ]),
    });
  });
});

it('shows middleware the format each target would be sent', async () => {
  const seen: unknown[] = [];
  const llm = new VernLLM({
    name: 'primary',
    client: target('json').client,
    model: 'a',
    fallback: { name: 'fallback', client: target('noJson').client, model: 'b' },
    middleware: [
      {
        name: 'observer',
        wrap: (_request, next, ctx) => {
          seen.push(ctx.targets.map(({ responseFormat }) => responseFormat));
          return next();
        },
      },
    ],
  });

  await llm.call({ userContent: 'Who?', schema });
  await llm.call({ userContent: 'Who?', jsonSchema });
  await llm.call({ userContent: 'Who?' });

  expect(seen).toEqual([
    ['json_object', 'json_schema'],
    ['json_schema', 'json_schema'],
    [undefined, undefined],
  ]);
});

describe('a target that cannot serve the call', () => {
  const record = z.object({ scores: z.record(z.string(), z.number()) });
  const unsupported = { type: 'invalid_params', code: 'unsupported_capability' };

  it.each<[string, Partial<CallParams<unknown>>, RegExp]>([
    ['`jsonMode: true`', { jsonMode: true }, /"fallback".*jsonMode: true/s],
    ['a schema that cannot be converted', { schema: record }, /"fallback".*scores/s],
  ])('fails before any target is contacted for %s', async (_label, params, message) => {
    const reserveUsage = vi.fn();
    const { llm, primary, fallback } = pair('json', 'noJson', { firstDown: false });

    const call = llm.call({ userContent: 'Who?', ...params, reserveUsage });

    await expect(call).rejects.toMatchObject({
      ...unsupported,
      message: expect.stringMatching(message),
    });
    expect(primary.calls).toHaveLength(0);
    expect(fallback.calls).toHaveLength(0);
    expect(reserveUsage).not.toHaveBeenCalled();
  });

  it('fails the same way for a stream', async () => {
    const { llm, primary } = pair('json', 'noJson', { firstDown: false, stream: true });

    await expect(
      llm.call({ userContent: 'Who?', jsonMode: true, stream: true }),
    ).rejects.toMatchObject(unsupported);
    expect(primary.calls).toHaveLength(0);
  });

  it('fails the same way for a cached call', async () => {
    const { client, calls } = target('noJson');
    const llm = new VernLLM({ client, model: 'a', cache: new InMemoryCacheAdapter() });

    await expect(
      llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { userContent: 'Who?', jsonMode: true } }),
    ).rejects.toMatchObject(unsupported);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['plain', false],
    ['streaming', true],
  ])('is reported before a %s cached call reserves usage', async (_label, stream) => {
    const { client, calls } = target('noJson', { stream });
    const reserveUsage = vi.fn().mockRejectedValue(new Error('over quota'));
    const llm = new VernLLM({ client, model: 'a', cache: new InMemoryCacheAdapter() });

    await expect(
      llm.cachedCall({
        cacheKey: 'k',
        ttl: 60,
        reserveUsage,
        call: { userContent: 'Who?', jsonMode: true, stream },
      }),
    ).rejects.toMatchObject(unsupported);
    expect(reserveUsage).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['plain', false],
    ['streaming', true],
  ])('is reported before a %s cached rerun reserves usage', async (_label, stream) => {
    const json = target('json', { stream });
    const noJson = target('noJson', { stream });
    const reserveUsage = vi.fn();
    let rerunError: unknown;
    const llm = new VernLLM({
      name: 'primary',
      client: json.client,
      model: 'a',
      cache: new InMemoryCacheAdapter(),
      fallback: { name: 'fallback', client: noJson.client, model: 'b' },
      middleware: [
        {
          name: 'rerun',
          reruns: true,
          wrap: async (_request, next) => {
            const result = await next({ targets: ['primary'] });
            await next.again!({ targets: ['fallback'] }).catch((error) => (rerunError = error));
            return result;
          },
        },
      ],
    });

    await llm.cachedCall({
      cacheKey: 'k',
      ttl: 60,
      reserveUsage,
      call: { userContent: 'Who?', jsonMode: true, stream },
    });

    expect(rerunError).toMatchObject(unsupported);
    expect(reserveUsage).toHaveBeenCalledOnce();
  });

  it('does not block a cache hit, which reaches no target', async () => {
    const cache = new InMemoryCacheAdapter();
    await cache.set('k', PARSED, 60);
    const llm = new VernLLM({ client: target('noJson').client, model: 'a', cache });

    await expect(
      llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { userContent: 'Who?', jsonMode: true } }),
    ).resolves.toEqual(PARSED);
  });

  it('answers once `targets` leaves it out', async () => {
    const { llm } = pair('json', 'noJson', { firstDown: false });

    await expect(
      llm.call({ userContent: 'Who?', jsonMode: true, targets: ['primary'] }),
    ).resolves.toEqual(PARSED);
  });

  it('answers when a middleware leaves out the primary that cannot serve it', async () => {
    const { client } = target('noJson');
    const openai = target('json');
    const llm = new VernLLM({
      name: 'claude',
      client,
      model: 'a',
      fallback: { name: 'openai', client: openai.client, model: 'b' },
      middleware: [{ name: 'route', wrap: (_request, next) => next({ targets: ['openai'] }) }],
    });

    await expect(llm.call({ userContent: 'Who?', jsonMode: true })).resolves.toEqual(PARSED);
  });
});

describe('tools', () => {
  const tools = [{ name: 'find', description: 'Finds', parameters: { type: 'object' } }];

  it('stays text by default, and rejects a `schema` nothing would validate', async () => {
    const { llm } = pair('json', 'noJson', { firstDown: false });

    await expect(llm.call({ userContent: 'Who?', tools })).resolves.toEqual({
      type: 'content',
      content: ANSWER,
    });
    await expect(llm.call({ userContent: 'Who?', tools, schema })).rejects.toMatchObject({
      type: 'invalid_params',
    });
  });
});

describe('a Zod schema with an `id`', () => {
  const identified = z.object({ name: z.string() }).meta({ id: 'IdentifiedPerson' });

  it('reaches a target with no JSON mode as an object schema', async () => {
    const { llm, primary, fallback } = pair('json', 'noJson', { firstDown: true });

    await expect(llm.call({ userContent: 'Who?', schema: identified })).resolves.toEqual(PARSED);

    expect(primary.calls[0]!.response_format).toEqual({ type: 'json_object' });
    expect(fallback.calls[0]!.response_format).toMatchObject({
      type: 'json_schema',
      json_schema: { schema: { type: 'object', required: ['name'] } },
    });
    expect(JSON.stringify(fallback.calls[0]!.response_format)).not.toContain('$ref');
  });
});

describe('a schema with no `safeParse`', () => {
  // ArkType schemas are functions, TypeBox ones plain objects.
  const raw: Array<[string, unknown]> = [
    ['function', Object.assign(() => undefined, { '~standard': {} })],
    ['object', { type: 'object' }],
    ['`true`', true],
  ];
  const tool = (argumentsSchema: unknown) => ({
    name: 'find',
    description: 'd',
    parameters: { type: 'object' },
    argumentsSchema,
  });

  const run = async (params: object, cached: boolean) => {
    const cache = new InMemoryCacheAdapter();
    const get = vi.spyOn(cache, 'get');
    const { llm, primary, fallback } = pair('json', 'json', {
      firstDown: true,
      stream: (params as CallParams).stream,
      cache,
    });
    const reserveUsage = vi.fn();
    const refundUsage = vi.fn();
    const call = { userContent: 'Who?', ...params } as CallParams;
    const made = cached
      ? llm.cachedCall({ cacheKey: 'k', ttl: 60, call, reserveUsage, refundUsage })
      : llm.call({ ...call, reserveUsage, refundUsage });

    await expect(made).rejects.toMatchObject({
      type: 'invalid_params',
      message: expect.stringContaining('no `safeParse` method'),
    });
    expect(primary.calls).toHaveLength(0);
    expect(fallback.calls).toHaveLength(0);
    expect(reserveUsage).not.toHaveBeenCalled();
    expect(refundUsage).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  };

  describe.each([
    ['call', false, false],
    ['streaming call', false, true],
    ['cachedCall', true, false],
    ['streaming cachedCall', true, true],
  ])('%s', (_label, cached, stream) => {
    it.each(raw)('refuses a %s as `schema` before anything happens', async (_kind, value) => {
      await run({ schema: value, stream }, cached);
    });

    it.each(raw)('refuses a %s as `argumentsSchema`', async (_kind, value) => {
      await run({ tools: [tool(value)], stream }, cached);
    });
  });

  it('leaves the breaker closed', async () => {
    const { client, calls } = target('json');
    const llm = new VernLLM({ client, model: 'a', circuitBreaker: { threshold: 1 } });

    await expect(
      llm.call({ userContent: 'Who?', schema: { type: 'object' } as never }),
    ).rejects.toThrow('`schema` has no `safeParse`');
    expect(llm.getCircuitState()).toBe('closed');
    expect(calls).toHaveLength(0);
  });

  it('accepts a function with only `safeParse`', async () => {
    const { client } = target('json');
    const llm = new VernLLM({ client, model: 'a' });
    const validator = Object.assign(() => undefined, {
      safeParse: (data: unknown) => ({ success: true as const, data }),
    });

    await expect(llm.call({ userContent: 'Who?', schema: validator })).resolves.toEqual(PARSED);
  });
});

describe('a schema that throws as it is read', () => {
  const broken = {
    get safeParse(): never {
      throw new Error('boom');
    },
  };

  it.each([
    ['call', false],
    ['cachedCall', true],
  ])('rejects %s with an `LLMError`', async (_label, cached) => {
    const { client, calls } = target('json');
    const llm = new VernLLM({ client, model: 'a' });
    const call = { userContent: 'Who?', schema: broken };
    const made = cached ? llm.cachedCall({ cacheKey: 'k', ttl: 60, call }) : llm.call(call);

    await expect(made).rejects.toMatchObject({
      name: 'LLMError',
      type: 'invalid_params',
      message: expect.stringContaining('boom'),
    });
    expect(calls).toHaveLength(0);
  });
});
