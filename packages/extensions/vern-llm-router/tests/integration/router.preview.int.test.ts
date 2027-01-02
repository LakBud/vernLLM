import { VernLLM, type FallbackTarget } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { routerMiddleware, type HealthSource, type RouterOptions } from '../../src/index.js';
import { rateLimitError, targetChain } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const };
const request = {
  model: 'm',
  max_tokens: 100,
  messages: [{ role: 'user' as const, content: 'hi' }],
};

function setup(router: RouterOptions = {}) {
  const chain = targetChain();
  const holder: { llm?: VernLLM } = {};
  const middleware = routerMiddleware({
    logger: 'silent',
    health: () => holder.llm as never,
    ...router,
  });
  const llm = new VernLLM({ ...chain.options, middleware: [middleware] });
  holder.llm = llm;
  return { llm, chain, router: middleware };
}

describe('router.preview', () => {
  it('returns the order a real call then takes, without calling anything', async () => {
    const { llm, chain, router } = setup({
      routes: [{ name: 'fast', when: { hasTools: false }, targets: ['c', 'b'] }, { name: 'rest' }],
    });

    const decision = router.preview({ request });
    expect(chain.tried()).toEqual([]);
    expect(decision).toMatchObject({ route: 'fast', strategy: 'ordered', order: ['c', 'b'] });

    await llm.call(call);
    expect(chain.tried()).toEqual(['c']);
  });

  it('matches on context, a forced route and streaming like a call would', () => {
    const { router } = setup({
      routes: [
        { name: 'vip', when: { context: { tier: 'vip' } }, targets: ['b'] },
        { name: 'other', targets: ['c'] },
      ],
    });

    expect(router.preview({ request, context: { tier: 'vip' } }).route).toBe('vip');
    expect(router.preview({ request, context: { tier: 'free' } }).route).toBe('other');
    expect(router.preview({ request, route: 'vip' }).route).toBe('vip');
  });

  it('answers pinned for the call targets', () => {
    const { router } = setup({ routes: [{ name: 'all' }] });

    expect(router.preview({ request, targets: ['b', 'c'] })).toMatchObject({
      strategy: 'pinned',
      order: ['b', 'c'],
    });
  });

  it('sees live health: a rate limited target is demoted', async () => {
    const chain = targetChain({ primary: [rateLimitError()] });
    const holder: { llm?: VernLLM } = {};
    const router = routerMiddleware({
      logger: 'silent',
      health: () => holder.llm as never,
      routes: [{ name: 'all' }],
    });
    const llm = new VernLLM({ ...chain.options, middleware: [router] });
    holder.llm = llm;

    await llm.call(call);

    expect(router.preview({ request }).demoted).toEqual([{ target: 'primary', reason: 'limited' }]);
  });

  it('applies a deadline to over_deadline limits', () => {
    const { router } = setup({ routes: [{ name: 'all' }] });

    expect(router.preview({ request, deadlineMs: 5000 }).order).toEqual(['primary', 'b', 'c']);
  });

  describe('target models', () => {
    const price: Record<string, number> = { big: 0.01, small: 0.001 };
    const cheapest: RouterOptions = {
      cost: (target) => price[target.model],
      routes: [{ name: 'cheap', strategy: { type: 'rank', weights: { cost: 1 }, explore: 0 } }],
    };

    it('prices each target with its own model, and the primary with the call model', async () => {
      const chain = targetChain();
      const holder: { llm?: VernLLM } = {};
      const router = routerMiddleware({
        logger: 'silent',
        health: () => holder.llm,
        ...cheapest,
      });
      const [b, c] = chain.options.fallback as FallbackTarget[];
      const llm = new VernLLM({
        ...chain.options,
        model: 'big',
        fallback: [
          { ...b!, model: 'small' },
          { ...c!, model: 'big' },
        ],
        middleware: [router],
      });
      holder.llm = llm;

      expect(router.preview({ request: { ...request, model: 'big' } }).order[0]).toBe('b');
      await llm.call(call);
      expect(chain.tried()).toEqual(['b']);

      // A call's own `model` applies to the primary alone.
      price.tiny = 0.0001;
      expect(router.preview({ request: { ...request, model: 'tiny' } }).order[0]).toBe('primary');
      await llm.call({ ...call, model: 'tiny' });
      expect(chain.tried()).toEqual(['b', 'primary']);
    });

    it('falls back to the request model for a source that reports none', () => {
      const router = routerMiddleware({
        logger: 'silent',
        health: () => ({
          getCircuitStates: () => [
            { provider: 'a', index: 0 },
            { provider: 'b', index: 1, model: 'small' },
            { provider: 'c', index: 2 },
          ],
        }),
        ...cheapest,
      });

      const { scores } = router.preview({ request: { ...request, model: 'big' } });

      expect(scores).toMatchObject({ b: 0 });
      expect(scores!.a).toBe(scores!.c);
      expect(scores!.a).toBeGreaterThan(0);
    });
  });

  describe('without a VernLLM', () => {
    const plain = (states: HealthSource['getCircuitStates']): RouterOptions => ({
      logger: 'silent',
      health: () => ({ getCircuitStates: states }),
      routes: [
        { name: 'vip', when: { context: { tier: 'vip' } }, targets: ['b'] },
        { name: 'all' },
      ],
    });

    it('routes on rules alone from a plain HealthSource', () => {
      const router = routerMiddleware(
        plain(() => [
          { provider: 'a', index: 0 },
          { provider: 'b', index: 1 },
        ]),
      );

      expect(router.preview({ request, context: { tier: 'vip' } })).toMatchObject({
        route: 'vip',
        order: ['b'],
      });
      expect(router.preview({ request })).toMatchObject({
        route: 'all',
        order: ['a', 'b'],
        demoted: [],
      });
    });

    it('demotes a target whose state the caller reports as open', () => {
      const router = routerMiddleware(
        plain(() => [
          { provider: 'a', index: 0, state: 'open' },
          { provider: 'b', index: 1, state: 'closed' },
        ]),
      );

      expect(router.preview({ request })).toMatchObject({
        order: ['b', 'a'],
        demoted: [{ target: 'a', reason: 'open' }],
      });
    });
  });

  it('throws without health, and for an unknown target', () => {
    expect(() => routerMiddleware({ logger: 'silent' }).preview({ request })).toThrow(
      /needs the health option/,
    );
    expect(() =>
      routerMiddleware({ logger: 'silent', health: () => undefined }).preview({ request }),
    ).toThrow(/return a HealthSource/);
    expect(() => setup().router.preview({ request, targets: ['nope'] })).toThrow(
      /names no target "nope"/,
    );
  });
});
