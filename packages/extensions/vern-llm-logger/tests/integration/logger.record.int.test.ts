import { LLMError, VernLLM, type VernLLMMiddleware } from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import {
  loggerMiddleware,
  memorySink,
  type CallLogRecord,
  type FinishedCall,
  type LoggerMiddlewareOptions,
} from '../../src/index.js';
import { createMockClient, textResponse } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const };
const BASE = { model: 'gpt-4o', maxRetries: 0, logger: 'silent' as const };

function setup(options: LoggerMiddlewareOptions = {}, inner: VernLLMMiddleware[] = []) {
  const sink = memorySink();
  const llm = new VernLLM({
    ...BASE,
    client: createMockClient([
      textResponse('ok', { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }),
    ]).client,
    middleware: [...inner, loggerMiddleware({ sink, logger: 'silent', ...options })],
  });
  return { llm, records: () => sink.entries.map(({ entry }) => entry as CallLogRecord) };
}

describe('context', () => {
  it('copies only the allowlisted keys of the call context', async () => {
    const { llm, records } = setup({ context: ['tenantId', 'feature'] });

    await llm.call({
      ...call,
      context: { tenantId: 'acme', feature: 'chat', apiKey: 'sk-secret' },
    });

    expect(records()[0]!.context).toEqual({ tenantId: 'acme', feature: 'chat' });
    expect(JSON.stringify(records()[0])).not.toContain('sk-secret');
  });

  it('writes no context when none is allowed, whatever the call carries', async () => {
    const { llm, records } = setup();

    await llm.call({ ...call, context: { tenantId: 'acme' } });

    expect(records()[0]).not.toHaveProperty('context');
  });
});

describe('custom events', () => {
  const emitter = (name: string, data: unknown): VernLLMMiddleware => ({
    name: `emit-${name}`,
    wrap: async (_request, next, ctx) => {
      ctx.emit(name, data as never);
      return next();
    },
  });

  it('keeps the first party namespaces with no configuration', async () => {
    const { llm, records } = setup({}, [
      emitter('router.decision', { chosen: ['primary'] }),
      emitter('usage.budget_warning', { share: 0.9 }),
      emitter('myapp.thing', { a: 1 }),
    ]);

    await llm.call(call);

    expect(records()[0]!.custom).toEqual({
      'router.decision': [{ chosen: ['primary'] }],
      'usage.budget_warning': [{ share: 0.9 }],
    });
  });

  it('keeps an application namespace once it is listed', async () => {
    const { llm, records } = setup({ customEvents: ['myapp.*'] }, [
      emitter('myapp.thing', { a: 1 }),
    ]);

    await llm.call(call);

    expect(records()[0]!.custom).toEqual({ 'myapp.thing': [{ a: 1 }] });
  });

  it('drops them all when the defaults are switched off', async () => {
    const { llm, records } = setup({ customEvents: { defaults: false } }, [
      emitter('router.decision', { a: 1 }),
    ]);

    await llm.call(call);

    expect(records()[0]).not.toHaveProperty('custom');
  });
});

describe('enrich', () => {
  it('merges a list of helpers in order into fields', async () => {
    const { llm, records } = setup({
      enrich: [
        () => ({ traceId: 'abc', shared: 'first' }),
        () => ({ cost: 0.01, shared: 'second' }),
      ],
    });

    await llm.call(call);

    expect(records()[0]!.fields).toEqual({ traceId: 'abc', cost: 0.01, shared: 'second' });
  });

  it('loses only the fields of a helper that throws, and the call still succeeds', async () => {
    const { llm, records } = setup({
      enrich: [
        () => ({ a: 1 }),
        () => {
          throw new Error('broken');
        },
        () => ({ c: 3 }),
      ],
    });

    expect(await llm.call(call)).toBe('ok');
    expect(records()[0]!.fields).toEqual({ a: 1, c: 3 });
  });

  it('gives a helper the call context, so it can read state other middleware stored', async () => {
    let seen: string | undefined;
    const { llm } = setup({
      enrich: [
        (ctx) => {
          seen = ctx.requestId;
          return undefined;
        },
      ],
    });

    await llm.call(call);

    expect(seen).toBeTruthy();
  });
});

describe('isolation', () => {
  it('concurrent calls never share a record', async () => {
    const sink = memorySink();
    const llm = new VernLLM({
      ...BASE,
      client: createMockClient([
        async (params) => {
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
          return textResponse(
            String((params as { messages: Array<{ content: string }> }).messages.at(-1)?.content),
          );
        },
      ]).client,
      middleware: [loggerMiddleware({ sink, logger: 'silent', context: ['n'] })],
    });

    const answers = await Promise.all(
      Array.from({ length: 25 }, (_, n) =>
        llm.call({ ...call, userContent: `q${n}`, context: { n } }),
      ),
    );
    const records = sink.entries.map(({ entry }) => entry as CallLogRecord);

    expect(answers).toHaveLength(25);
    expect(records).toHaveLength(25);
    expect(new Set(records.map((r) => r.requestId)).size).toBe(25);
    expect(new Set(records.map((r) => r.context!.n)).size).toBe(25);
    for (const record of records) {
      expect(record.attempts).toBe(1);
      expect(record.path).toHaveLength(1);
    }
  });

  it('a call that fails does not leak into the next', async () => {
    const sink = memorySink();
    const llm = new VernLLM({
      ...BASE,
      client: createMockClient([new LLMError('x', 'api', { status: 500 }), textResponse('ok')])
        .client,
      middleware: [loggerMiddleware({ sink, logger: 'silent' })],
    });

    await llm.call(call).catch(() => undefined);
    await llm.call(call);
    const [first, second] = sink.entries.map(({ entry }) => entry as CallLogRecord);

    expect(first!.outcome).toBe('error');
    expect(second).toMatchObject({ outcome: 'ok', attempts: 1, retries: 0 });
    expect(second).not.toHaveProperty('error');
  });
});

describe('record()', () => {
  const finished: FinishedCall = { provider: 'openai', model: 'gpt-4o', durationMs: 120 };

  function standalone(options: LoggerMiddlewareOptions = {}) {
    const sink = memorySink();
    const logger = loggerMiddleware({ sink, logger: 'silent', ...options });
    return {
      logger,
      sink,
      records: () => sink.entries.map(({ entry }) => entry as CallLogRecord),
    };
  }

  // Timings and ids differ between any two calls, so only they are masked.
  const comparable = (record: CallLogRecord) => ({
    ...record,
    ts: '<ts>',
    requestId: '<id>',
    durationMs: '<ms>',
    attemptMs: '<ms>',
    outputTokensPerSec: '<rate>',
    path: record.path.map((entry) => ({ ...entry, elapsedMs: '<ms>' })),
  });

  it('writes the record a VernLLM call with the same facts would write', async () => {
    const options = { context: ['tenantId'] };
    const { llm, records: viaCall } = setup(options);
    await llm.call({ ...call, context: { tenantId: 'acme', apiKey: 'sk-secret' } });
    const { logger, records: viaRecord } = standalone(options);

    logger.record({
      provider: 'primary',
      model: 'gpt-4o',
      durationMs: 5,
      usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
      context: { tenantId: 'acme', apiKey: 'sk-secret' },
    });

    expect(comparable(viaRecord()[0]!)).toEqual(comparable(viaCall()[0]!));
  });

  it.each([
    {
      name: 'an LLMError keeps its type, code and status',
      error: new LLMError('secret prompt text', 'rate_limited', {
        status: 429,
        code: 'rate_limit_queue_full',
      }),
      expected: {
        outcome: 'error',
        level: 'error',
        error: { type: 'rate_limited', code: 'rate_limit_queue_full', status: 429 },
      },
    },
    {
      name: 'any other thrown value is unknown',
      error: new Error('secret prompt text'),
      expected: { outcome: 'error', level: 'error', error: { type: 'unknown' } },
    },
    {
      name: 'a quota error is a rejection, not a fault',
      error: new LLMError('over', 'quota_exceeded'),
      expected: { outcome: 'rejected', level: 'warn', error: { type: 'quota_exceeded' } },
    },
    {
      name: 'an abort is the caller, not a fault',
      error: new LLMError('stop', 'aborted'),
      expected: { outcome: 'aborted', level: 'info', error: { type: 'aborted' } },
    },
  ])('classifies a failure like a call does: $name', ({ error, expected }) => {
    const { logger, records } = standalone();

    logger.record({ ...finished, error });

    const [record] = records();
    expect(record).toMatchObject({
      ...expected,
      path: [{ provider: 'openai', model: 'gpt-4o', outcome: 'error' }],
    });
    expect(record).not.toHaveProperty('provider');
    expect(JSON.stringify(record)).not.toContain('secret prompt text');
  });

  it('takes the outcome the caller names over the one the error implies', () => {
    const { logger, records } = standalone();
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

    logger.record({ ...finished, error: abort, outcome: 'aborted' });
    logger.record({ ...finished, error: abort, outcome: 'ok' });

    expect(records()[0]).toMatchObject({
      outcome: 'aborted',
      level: 'info',
      error: { type: 'unknown' },
    });
    expect(records()[1]).toMatchObject({ outcome: 'ok', level: 'info', provider: 'openai' });
    expect(records()[1]).not.toHaveProperty('error');
  });

  it('fills the defaults a single attempt call has', () => {
    const { logger, records } = standalone();
    const endedAt = new Date('2026-01-02T03:04:05.000Z');

    logger.record({ ...finished, requestId: 'req_1', endedAt, attempts: 3, finishReason: 'stop' });
    logger.record(finished);

    expect(records()[0]).toMatchObject({
      ts: '2026-01-02T03:04:05.000Z',
      requestId: 'req_1',
      attempts: 3,
      retries: 2,
      finishReason: 'stop',
    });
    expect(records()[1]).toMatchObject({
      attempts: 1,
      retries: 0,
      streaming: false,
      fallbackIndex: -1,
    });
    expect(records()[1]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('rounds every duration the way a call record does', () => {
    const { logger, records } = standalone();

    logger.record({ ...finished, durationMs: 19.395598999999997, queueWaitMs: 2.0004 });

    expect(records()[0]).toMatchObject({
      durationMs: 19.396,
      queueWaitMs: 2,
      attemptMs: 17.395,
      path: [{ elapsedMs: 17.395 }],
    });
  });

  it('writes fields as given, since enrich only runs for VernLLM calls', () => {
    const enrich = vi.fn(() => ({ fromEnrich: true }));
    const { logger, records } = standalone({ enrich });

    logger.record({ ...finished, fields: { traceId: 'abc' } });
    logger.record({ ...finished, fields: {} });

    expect(records()[0]!.fields).toEqual({ traceId: 'abc' });
    expect(records()[1]).not.toHaveProperty('fields');
    expect(enrich).not.toHaveBeenCalled();
  });

  it.each([
    ['the call', null, 'the call must be an object'],
    ['provider', { ...finished, provider: '' }, 'provider must be'],
    ['model', { ...finished, model: 42 }, 'model must be'],
    ['durationMs', { ...finished, durationMs: Number.NaN }, 'durationMs must be'],
    ['outcome', { ...finished, outcome: 'maybe' }, 'outcome must be'],
    ['attempts', { ...finished, attempts: 0 }, 'attempts must be'],
    ['retries', { ...finished, retries: 1.5 }, 'retries must be'],
    ['queueWaitMs', { ...finished, queueWaitMs: -1 }, 'queueWaitMs must be'],
    ['ttftMs', { ...finished, ttftMs: Infinity }, 'ttftMs must be'],
    ['endedAt', { ...finished, endedAt: new Date('nope') }, 'endedAt must be'],
    ['requestId', { ...finished, requestId: 7 }, 'requestId must be'],
    ['streaming', { ...finished, streaming: 'yes' }, 'streaming must be'],
    ['finishReason', { ...finished, finishReason: 'done' }, 'finishReason must be'],
    ['context', { ...finished, context: 'abc' }, 'context must be'],
    ['fields', { ...finished, fields: ['abc'] }, 'fields must be'],
    [
      'usage',
      { ...finished, usage: { promptTokens: 1, completionTokens: 1 } },
      'usage.totalTokens must be',
    ],
  ])(
    'drops a call with an invalid %s and reports which field, never its value',
    (_field, input, message) => {
      const error = vi.fn();
      const sink = memorySink();
      const logger = loggerMiddleware({ sink, logger: { debug: vi.fn(), warn: vi.fn(), error } });

      expect(() => logger.record(input as FinishedCall)).not.toThrow();

      expect(sink.entries).toEqual([]);
      expect(error).toHaveBeenCalledWith(
        '[VernLLM] logger: record failed',
        expect.objectContaining({
          message: expect.stringContaining(message),
        }),
      );
      expect(error.mock.calls[0]![1].message).not.toMatch(/NaN|maybe|nope|42|yes|done|abc/);
    },
  );
});
