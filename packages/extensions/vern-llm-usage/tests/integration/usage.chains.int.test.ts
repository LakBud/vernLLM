import { VernLLM, type VernLLMMiddleware } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { usageLogFields, usageMiddleware } from '../../src/index.js';
import { costProbe, createMockClient, daysAgo, textResponse } from '../helpers.js';

const prices = { 'gpt-6-sol': { input: 2, output: 10 }, cheap: { input: 1, output: 1 } };

// 1,000 x 2,000 + 100 x 10,000 nano dollars at the gpt-6-sol rates: $0.003.
const slow = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };
// 2,000 x 1,000 + 200 x 1,000 nano dollars at the cheap rates: $0.0022.

/** Runs the call twice at once and keeps the answer that is `keep`, like any layer using reruns. */
function twoChains(keep: 0 | 1): VernLLMMiddleware {
  return {
    name: 'two-chains',
    reruns: true,
    position: 10,
    wrap: async (_request, next) => {
      const first = next();
      const second = next.again!({});
      const [a, b] = await Promise.all([first, second]);
      return keep === 0 ? a : b;
    },
  };
}

function setup(keep: 0 | 1) {
  const probe = costProbe();
  const usage = usageMiddleware({ prices, pricesAsOf: daysAgo(1), logger: 'silent' });
  const main = createMockClient([textResponse('main', slow)]);
  const llm = new VernLLM({
    client: main.client,
    model: 'gpt-6-sol',
    maxRetries: 0,
    logger: 'silent',
    middleware: [probe.middleware, usage, twoChains(keep)],
  });
  return { llm, usage, fields: probe.fields };
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const call = { userContent: 'hi', jsonMode: false as const };

describe('a rerun started inside usage', () => {
  // Without `chainParents`, as on an older core, every such rerun is charged to the main chain.
  it.each([
    ['the branch that started it', false, [0.004, 0.006]],
    ['the main chain without parents', true, [0.004, 0.002]],
  ])('is charged to %s, with another branch still running', async (_name, strip, expected) => {
    const usage = usageMiddleware({
      prices: { m: { input: 1, output: 1 } },
      pricesAsOf: daysAgo(1),
      logger: 'silent',
    });
    const older: VernLLMMiddleware = {
      ...usage,
      onEvent: (event, ctx) => usage.onEvent!(event, { ...ctx!, chainParents: undefined }),
      dispatch: (request, next, ctx) =>
        usage.dispatch!(request, next, { ...ctx, chainParents: undefined }),
    };
    // Request n answers after 10n ms and costs $0.00n.
    let sent = 0;
    const create = async () => {
      const n = ++sent;
      await tick(10 * n);
      return textResponse('a', {
        prompt_tokens: n * 1000,
        completion_tokens: 0,
        total_tokens: n * 1000,
      });
    };
    const branches: VernLLMMiddleware = {
      name: 'branches',
      reruns: true,
      position: -100,
      wrap: async (_request, next) => (await Promise.all([next(), next.again!()]))[0],
    };
    const costs: number[] = [];
    const reader: VernLLMMiddleware = {
      name: 'reader',
      position: -60,
      wrap: async (_request, next, ctx) => {
        const result = await next();
        costs[ctx.chain ?? 0] = usageLogFields(ctx).estimatedCostUsd as number;
        return result;
      },
    };
    const twice: VernLLMMiddleware = {
      name: 'twice',
      reruns: true,
      position: 0,
      wrap: async (_request, next) => {
        await next();
        return next.again!();
      },
    };
    const llm = new VernLLM({
      client: { chat: { completions: { create } } },
      model: 'm',
      logger: 'silent',
      middleware: [branches, reader, strip ? older : usage, twice],
    });

    await llm.call(call);

    // The first branch sent requests 1 and 3, the second 2 and 4.
    expect(costs).toEqual(expected.map((cost) => expect.closeTo(cost, 9)));
  });
});

describe('calls with more than one chain', () => {
  it('counts both chains in the cost, and reports the spend of the chain that was not returned', async () => {
    const { llm, fields } = setup(0);

    await llm.call(call);

    // Two identical chains at $0.003: the second was not returned.
    expect(fields).toEqual([
      { estimatedCostUsd: 0.006, wastedUsd: 0, unkeptUsd: 0.003, costSource: 'table' },
    ]);
  });

  it('reports the main chain as the unkept one when the other chain was returned', async () => {
    const { llm, fields } = setup(1);

    await llm.call(call);

    expect(fields[0]).toMatchObject({ estimatedCostUsd: 0.006, unkeptUsd: 0.003 });
  });

  it('adds the unkept spend to the totals', async () => {
    const { llm, usage } = setup(0);

    await llm.call(call);

    expect(usage.totals()).toMatchObject({ estimatedCostUsd: 0.006, unkeptUsd: 0.003, calls: 1 });
  });

  it('leaves a call with one chain without the field', async () => {
    const probe = costProbe();
    const llm = new VernLLM({
      client: createMockClient([textResponse('x', slow)]).client,
      model: 'gpt-6-sol',
      maxRetries: 0,
      logger: 'silent',
      middleware: [
        probe.middleware,
        usageMiddleware({ prices, pricesAsOf: daysAgo(1), logger: 'silent' }),
      ],
    });

    await llm.call(call);

    expect(probe.fields[0]).not.toHaveProperty('unkeptUsd');
  });
});
