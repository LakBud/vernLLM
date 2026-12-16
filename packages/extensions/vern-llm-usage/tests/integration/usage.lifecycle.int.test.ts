import { VernLLM, type LLMClient } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { usageMiddleware } from '../../src/index.js';
import { captureLogger, createMockClient, daysAgo, spyStore, textResponse } from '../helpers.js';

const prices = { 'gpt-6-sol': { input: 2, output: 10 } };
const spent = { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 };
const call = { userContent: 'hi', jsonMode: false as const, context: { tenantId: 'acme' } };

function setup(client: LLMClient) {
  const spy = spyStore();
  const llm = new VernLLM({
    client,
    model: 'gpt-6-sol',
    maxRetries: 0,
    baseDelayMs: 1,
    logger: 'silent',
    defaultMaxTokens: 50,
    middleware: [
      usageMiddleware({
        prices,
        pricesAsOf: daysAgo(1),
        attribute: ['tenantId'],
        budgets: [{ key: 'tenantId', limitTokens: 100_000, per: 'day' }],
        store: spy.store,
        logger: 'silent',
      }),
    ],
  });
  const scope = () => spy.reserved()[0]!.scopes[0]!;
  return { llm, spy, scope };
}

describe('onEvent', () => {
  const event = { kind: 'usage', usage: {} } as never;

  it('ignores an event that arrives outside a call', () => {
    const usage = usageMiddleware({ prices, pricesAsOf: daysAgo(1), logger: 'silent' });

    expect(() => usage.onEvent!(event, undefined as never)).not.toThrow();
  });

  it('ignores an event of a call this middleware never saw', () => {
    const usage = usageMiddleware({ prices, pricesAsOf: daysAgo(1), logger: 'silent' });
    const ctx = { state: { get: () => undefined } } as never;

    expect(() => usage.onEvent!(event, ctx)).not.toThrow();
  });
});

describe('reservation lifecycle', () => {
  it('replaces the estimate with the real spend when a call succeeds', async () => {
    const { llm, spy, scope } = setup(createMockClient([textResponse('ok', spent)]).client);

    await llm.call(call);

    expect(spy.log()).toEqual(['reserve', 'commit']);
    expect(spy.open()).toBe(0);
    expect(await spy.store.read(scope())).toEqual({
      spent: { nanoUsd: 520_000, tokens: 100 },
      reserved: { nanoUsd: 0, tokens: 0 },
    });
  });

  it('frees the whole hold of a call that reported no usage, such as a provider error', async () => {
    const { llm, spy, scope } = setup(createMockClient([new Error('boom')]).client);

    await expect(llm.call(call)).rejects.toThrow();

    expect(spy.log()).toEqual(['reserve', 'release']);
    expect(spy.open()).toBe(0);
    expect(await spy.store.read(scope())).toEqual({
      spent: { nanoUsd: 0, tokens: 0 },
      reserved: { nanoUsd: 0, tokens: 0 },
    });
  });

  it('still counts the tokens of a response that was then rejected', async () => {
    const { llm, spy, scope } = setup(
      createMockClient([textResponse('{not valid json', spent)]).client,
    );

    await expect(llm.call({ ...call, jsonMode: true as never })).rejects.toThrow();

    expect(spy.open()).toBe(0);
    expect((await spy.store.read(scope())).spent).toEqual({ nanoUsd: 520_000, tokens: 100 });
  });

  it('frees the reservation when the call is aborted', async () => {
    const waiting = async (_params: unknown, signal: AbortSignal): Promise<never> =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const { llm, spy } = setup(createMockClient([waiting]).client);
    const controller = new AbortController();

    const pending = llm.call({ ...call, signal: controller.signal });
    setTimeout(() => controller.abort(), 5);

    await expect(pending).rejects.toThrow();
    expect(spy.open()).toBe(0);
  });
});

describe('reserve() and settle()', () => {
  const targets = [{ name: 'primary', model: 'gpt-6-sol' }];
  const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };

  function standalone() {
    const spy = spyStore();
    const { logger, errors } = captureLogger();
    const usage = usageMiddleware({
      prices,
      pricesAsOf: daysAgo(1),
      attribute: ['tenantId'],
      budgets: [{ key: 'tenantId', limitTokens: 100_000, per: 'day' }],
      store: spy.store,
      logger,
    });
    const scope = () => spy.reserved()[0]!.scopes[0]!;
    return { usage, spy, scope, errors };
  }

  it('settles the store exactly as a VernLLM call with the same usage does', async () => {
    const viaCall = setup(createMockClient([textResponse('ok', spent)]).client);
    await viaCall.llm.call(call);
    const { usage, spy, scope } = standalone();

    await usage.settle(await usage.reserve({ targets, context: { tenantId: 'acme' } }), report);

    expect(spy.log()).toEqual(viaCall.spy.log());
    expect(spy.open()).toBe(0);
    expect(await spy.store.read(scope())).toEqual(await viaCall.spy.store.read(viaCall.scope()));
  });

  it('frees the whole hold on release, like a call that reported no usage', async () => {
    const { usage, spy, scope } = standalone();

    const hold = await usage.reserve({
      targets,
      context: { tenantId: 'acme' },
      estimate: { tokens: 80 },
    });
    await usage.release(hold);

    expect(spy.log()).toEqual(['reserve', 'release']);
    expect(await spy.store.read(scope())).toEqual({
      spent: { nanoUsd: 0, tokens: 0 },
      reserved: { nanoUsd: 0, tokens: 0 },
    });
  });

  it('ends a hold once: a second settle, or a settle after release, changes nothing', async () => {
    const { usage, spy } = standalone();
    const settled = await usage.reserve({ targets, context: { tenantId: 'acme' } });
    const released = await usage.reserve({ targets, context: { tenantId: 'acme' } });

    expect(await usage.settle(settled, report)).toMatchObject({ estimatedCostUsd: 0.00052 });
    expect(await usage.settle(settled, report)).toEqual({});
    await usage.release(released);
    expect(await usage.settle(released, report)).toEqual({});
    expect(await usage.release(settled)).toEqual({});

    expect(spy.log()).toEqual(['reserve', 'reserve', 'commit', 'release']);
    expect(usage.totals().calls).toBe(2);
  });

  it('reports a hold from another instance and changes nothing', async () => {
    const { usage, spy, errors } = standalone();
    const other = standalone().usage;
    const hold = await other.reserve({ targets, context: { tenantId: 'acme' } });

    expect(await usage.settle(hold, report)).toEqual({});

    expect(spy.log()).toEqual([]);
    expect(errors()).toEqual(['[VernLLM] usage: settle failed']);
  });

  it('keeps the hold as spend when the report cannot be read, and says which field', async () => {
    const { usage, spy, scope, errors } = standalone();
    const hold = await usage.reserve({
      targets,
      context: { tenantId: 'acme' },
      estimate: { tokens: 80 },
    });

    await usage.settle(hold, { ...report, promptTokens: Number.NaN });

    expect(spy.log()).toEqual(['reserve', 'commit']);
    expect((await spy.store.read(scope())).spent.tokens).toBe(80);
    expect(errors()).toEqual(['[VernLLM] usage: settle failed']);
  });
});
