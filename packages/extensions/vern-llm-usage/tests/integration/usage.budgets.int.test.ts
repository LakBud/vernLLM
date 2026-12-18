import { LLMError, VernLLM } from 'vern-llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usageMiddleware, type UsageBudget } from '../../src/index.js';
import { createMockClient, daysAgo, textResponse } from '../helpers.js';

const prices = { 'gpt-6-sol': { input: 2, output: 10 }, cheap: { input: 1, output: 1 } };
// 100 tokens spent, and 520,000 nano dollars at the gpt-6-sol rates.
const spent = { prompt_tokens: 60, completion_tokens: 40, total_tokens: 100 };
const call = { userContent: 'hi', jsonMode: false as const };

function setup(
  budgets: UsageBudget[],
  script = [textResponse('ok', spent)],
  extra: Partial<ConstructorParameters<typeof VernLLM>[0]> = {},
  model = 'gpt-6-sol',
  timeZone?: string,
) {
  const { client, calls } = createMockClient(script);
  const usage = usageMiddleware({
    prices,
    pricesAsOf: daysAgo(1),
    attribute: ['tenantId', 'team'],
    budgets,
    logger: 'silent',
    ...(timeZone ? { timeZone } : {}),
  });
  const llm = new VernLLM({
    client,
    model,
    maxRetries: 0,
    baseDelayMs: 1,
    logger: 'silent',
    defaultMaxTokens: 50,
    middleware: [usage],
    ...extra,
  });
  return { llm, calls, usage };
}

const as = (tenantId: string) => ({ ...call, context: { tenantId } });

afterEach(() => {
  vi.useRealTimers();
});

describe('budgets', () => {
  it('rejects before any provider is contacted, as quota_exceeded with budget_exceeded', async () => {
    const { llm, calls } = setup([{ key: 'tenantId', limitTokens: 120, per: 'day' }]);

    await llm.call(as('acme'));
    const error = await llm.call(as('acme')).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LLMError);
    expect(error).toMatchObject({
      type: 'quota_exceeded',
      code: 'budget_exceeded',
      message: 'Budget exceeded: tenantId=acme per day',
    });
    expect(calls).toHaveLength(1);
  });

  it('leaves the circuit breaker and the fallback alone', async () => {
    const backup = createMockClient([textResponse('from backup', spent)]);
    const { llm, calls } = setup(
      [{ key: 'tenantId', limitTokens: 120, per: 'day' }],
      [textResponse('ok', spent)],
      {
        circuitBreaker: { threshold: 2, cooldownMs: 10_000 },
        fallback: { client: backup.client, model: 'cheap', name: 'backup' },
      },
    );

    await llm.call(as('acme'));
    for (let i = 0; i < 4; i++) {
      await expect(llm.call(as('acme'))).rejects.toMatchObject({ code: 'budget_exceeded' });
    }

    expect(calls).toHaveLength(1);
    expect(backup.calls).toHaveLength(0);
    // Four rejections against a threshold of two: none of them counted as a failure.
    expect(llm.getCircuitStates()[0]).toMatchObject({ state: 'closed' });
  });

  it('gives each value of a key its own budget', async () => {
    const { llm } = setup([{ key: 'tenantId', limitTokens: 120, per: 'day' }]);

    await llm.call(as('a'));
    await expect(llm.call(as('a'))).rejects.toMatchObject({ code: 'budget_exceeded' });

    await expect(llm.call(as('b'))).resolves.toBe('ok');
  });

  it('limits only the value named by equals', async () => {
    const { llm } = setup([{ key: 'tenantId', equals: 'free', limitTokens: 120, per: 'day' }]);

    await llm.call(as('free'));
    await expect(llm.call(as('free'))).rejects.toMatchObject({ code: 'budget_exceeded' });

    await llm.call(as('paid'));
    await expect(llm.call(as('paid'))).resolves.toBe('ok');
  });

  it('does not limit a call that lacks the key, or carries no context', async () => {
    const { llm } = setup([{ key: 'tenantId', limitTokens: 120, per: 'day' }]);

    for (let i = 0; i < 3; i++) {
      await expect(llm.call(call)).resolves.toBe('ok');
      await expect(llm.call({ ...call, context: { team: 'x' } })).resolves.toBe('ok');
    }
  });

  it('enforces a dollar budget from the priced spend', async () => {
    const { llm, calls } = setup([{ key: 'tenantId', limitUsd: 0.001, per: 'day' }]);

    await llm.call(as('acme'));
    await expect(llm.call(as('acme'))).rejects.toMatchObject({
      type: 'quota_exceeded',
      code: 'budget_exceeded',
    });
    expect(calls).toHaveLength(1);
  });

  it('ignores unpriced calls in a dollar budget but counts them in a token budget', async () => {
    const usd = setup(
      [{ key: 'tenantId', limitUsd: 0.000001, per: 'day' }],
      undefined,
      {},
      'mystery',
    );
    for (let i = 0; i < 3; i++) await expect(usd.llm.call(as('a'))).resolves.toBe('ok');

    const tokens = setup(
      [{ key: 'tenantId', limitTokens: 120, per: 'day' }],
      undefined,
      {},
      'mystery',
    );
    await tokens.llm.call(as('a'));
    await expect(tokens.llm.call(as('a'))).rejects.toMatchObject({ code: 'budget_exceeded' });
  });

  it('starts again from zero when the window rolls over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T23:59:00Z'));
    const { llm } = setup([{ key: 'tenantId', limitTokens: 120, per: 'day' }]);

    await llm.call(as('acme'));
    await expect(llm.call(as('acme'))).rejects.toMatchObject({ code: 'budget_exceeded' });

    vi.setSystemTime(new Date('2026-10-21T00:00:01Z'));
    await expect(llm.call(as('acme'))).resolves.toBe('ok');
  });

  it('rolls the day over at midnight in the configured time zone', async () => {
    // 03:30 UTC is 23:30 on 20 Oct in New York, so midnight there is at 04:00 UTC.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T03:30:00Z'));
    const { llm, usage } = setup(
      [{ key: 'tenantId', limitTokens: 120, per: 'day' }],
      undefined,
      {},
      'gpt-6-sol',
      'America/New_York',
    );

    await llm.call(as('acme'));
    await expect(llm.call(as('acme'))).rejects.toMatchObject({ code: 'budget_exceeded' });
    const [status] = await usage.remaining({ tenantId: 'acme' });
    expect(status!.resetsAt).toBe('2026-10-21T04:00:00.000Z');

    // Past UTC midnight the day is the same there, so it is still full.
    vi.setSystemTime(new Date('2026-10-21T03:59:59Z'));
    await expect(llm.call(as('acme'))).rejects.toMatchObject({ code: 'budget_exceeded' });

    vi.setSystemTime(new Date('2026-10-21T04:00:01Z'));
    await expect(llm.call(as('acme'))).resolves.toBe('ok');
  });

  it('applies several budgets to one call and names the one that was hit', async () => {
    const { llm } = setup([
      { key: 'tenantId', limitTokens: 10_000, per: 'day' },
      { key: 'team', limitTokens: 120, per: 'hour' },
    ]);
    const params = { ...call, context: { tenantId: 'a', team: 'search' } };

    await llm.call(params);
    await expect(llm.call(params)).rejects.toThrow('Budget exceeded: team=search per hour');
  });
});

describe('reserve()', () => {
  // One fixed day, so a daily budget's reserve and settle can never straddle midnight.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T12:00:00Z'));
  });

  const targets = [{ name: 'primary', model: 'gpt-6-sol' }];
  const report = { model: 'gpt-6-sol', promptTokens: 60, completionTokens: 40 };
  const acme = { tenantId: 'acme' };

  it('shares one budget with the VernLLM calls of the same instance', async () => {
    const { llm, calls, usage } = setup([{ key: 'tenantId', limitTokens: 120, per: 'day' }]);

    await usage.settle(await usage.reserve({ targets, context: acme }), report);
    const error = await llm.call(as('acme')).catch((e: unknown) => e);

    expect(error).toMatchObject({ type: 'quota_exceeded', code: 'budget_exceeded' });
    expect(calls).toHaveLength(0);
  });

  it('throws budget_exceeded like a call, and tells onEvent which budget', async () => {
    const { llm, usage } = setup([{ key: 'tenantId', limitTokens: 120, per: 'day' }]);
    await llm.call(as('acme'));
    const onEvent = vi.fn();

    const error = await usage
      .reserve({ targets, context: acme, estimate: { tokens: 50 }, onEvent })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LLMError);
    expect(error).toMatchObject({ message: 'Budget exceeded: tenantId=acme per day' });
    expect(onEvent).toHaveBeenCalledWith(
      'usage.budget_exceeded',
      expect.objectContaining({ scope: 'tenantId=acme per day', blocked: true }),
    );
  });

  it('counts a hold while it is open, and frees it on release', async () => {
    const { usage } = setup([{ key: 'tenantId', limitTokens: 100, per: 'day' }]);
    const first = await usage.reserve({ targets, context: acme, estimate: { tokens: 80 } });

    await expect(
      usage.reserve({ targets, context: acme, estimate: { tokens: 80 } }),
    ).rejects.toMatchObject({ code: 'budget_exceeded' });
    await usage.release(first);

    await expect(
      usage.reserve({ targets, context: acme, estimate: { tokens: 80 } }),
    ).resolves.toEqual({ scopes: ['tenantId=acme per day'] });
  });

  it('holds the smallest amount without a request or an estimate, so a used up budget blocks', async () => {
    const { usage } = setup([{ key: 'tenantId', limitTokens: 100, per: 'day' }]);

    const hold = await usage.reserve({ targets, context: acme });
    await usage.settle(hold, { ...report, promptTokens: 60, completionTokens: 40 });

    await expect(usage.reserve({ targets, context: acme })).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
  });

  it('holds nothing, and blocks nothing, for a call no budget applies to', async () => {
    const { usage } = setup([{ key: 'tenantId', limitTokens: 1, per: 'day' }]);

    await expect(usage.reserve({ targets, estimate: { tokens: 50 } })).resolves.toEqual({
      scopes: [],
    });
  });

  it.each([
    ['the input', null, 'the input must be'],
    ['targets', { targets: [] }, 'targets must be a non empty array'],
    ['a target', { targets: [{ name: 'primary', model: '' }] }, 'targets must be entries'],
    ['context', { targets, context: 'acme' }, 'context must be'],
    [
      'context value',
      { targets, context: { tenantId: () => 'acme' } },
      'context must be a plain JSON object',
    ],
    ['request', { targets, request: { messages: [] } }, 'request must be'],
    ['estimate', { targets, estimate: 5 }, 'estimate must be'],
    ['estimate.usd', { targets, estimate: { usd: -1 } }, 'estimate.usd must be'],
    ['estimate.tokens', { targets, estimate: { tokens: Infinity } }, 'estimate.tokens must be'],
    ['estimate.tokens size', { targets, estimate: { tokens: 2 ** 60 } }, 'estimate.tokens must be'],
    [
      'request.max_tokens',
      { targets, request: { messages: [], max_tokens: 2.5 } },
      'request must be',
    ],
    ['onEvent', { targets, onEvent: 'log' }, 'onEvent must be'],
  ])('rejects an invalid %s before holding anything', async (_name, input, message) => {
    const { usage } = setup([{ key: 'tenantId', limitTokens: 100, per: 'day' }]);

    await expect(usage.reserve(input as never)).rejects.toThrow(`usage: ${message}`);
  });
});
