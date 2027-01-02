import { VernLLM, type WireCallRequest } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { routerMiddleware, type RouterOptions } from '../../src/index.js';
import { eventProbe, targetChain } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const };
const head = (event: Record<string, unknown> | undefined): string | undefined =>
  (event?.order as string[] | undefined)?.[0];

function setup(router: RouterOptions) {
  const chain = targetChain();
  const probe = eventProbe('router.decision');
  const llm = new VernLLM({
    ...chain.options,
    middleware: [probe.middleware as never, routerMiddleware({ logger: 'silent', ...router })],
  });
  return { llm, chain, events: probe.events as Record<string, unknown>[] };
}

describe('weighted', () => {
  it('dispatches the weighted pick and records the strategy', async () => {
    const { llm, chain, events } = setup({
      random: () => 0.99,
      routes: [{ name: 'ab', strategy: { type: 'weighted', weights: { primary: 1, b: 1, c: 8 } } }],
    });

    await llm.call(call);

    expect(chain.tried()).toEqual(['c']);
    expect(events[0]).toMatchObject({
      strategy: 'weighted',
      route: 'ab',
      order: ['c', 'primary', 'b'],
    });
  });

  it('keeps a user on the same first target with stickyBy, whatever the random source says', async () => {
    let draw = 0;
    const { llm, events } = setup({
      random: () => (draw += 0.37) % 1,
      routes: [
        {
          name: 'ab',
          strategy: { type: 'weighted', weights: { primary: 1, b: 1, c: 1 }, stickyBy: 'userId' },
        },
      ],
    });

    for (let i = 0; i < 5; i++) await llm.call({ ...call, context: { userId: 'u-42' } });
    const first = new Set(events.map((event) => head(event)));
    expect(first.size).toBe(1);

    // Different users spread over the targets.
    for (let i = 0; i < 60; i++) await llm.call({ ...call, context: { userId: `user-${i}` } });
    const heads = new Set(events.map((event) => head(event)));
    expect(heads.size).toBe(3);
  });

  it('draws at random for a call without the sticky key', async () => {
    const { llm, events } = setup({
      random: () => 0.99,
      routes: [
        {
          name: 'ab',
          strategy: { type: 'weighted', weights: { primary: 1, b: 1, c: 1 }, stickyBy: 'userId' },
        },
      ],
    });

    await llm.call(call);

    expect(events[0]).toMatchObject({ order: ['c', 'primary', 'b'] });
  });

  it('hashes an object context value', async () => {
    const { llm, events } = setup({
      routes: [
        {
          name: 'ab',
          strategy: { type: 'weighted', weights: { primary: 1, b: 1, c: 1 }, stickyBy: 'org' },
        },
      ],
    });

    await llm.call({ ...call, context: { org: { id: 1 } } });
    await llm.call({ ...call, context: { org: { id: 1 } } });

    expect(head(events[0])).toBe(head(events[1]));
  });

  describe('stickyBy when a target drops out', () => {
    const users = Array.from({ length: 60 }, (_, i) => `user-${i}`);
    const sticky: RouterOptions = {
      routes: [{ name: 'abc', strategy: { type: 'weighted', weights: {}, stickyBy: 'userId' } }],
    };
    const tools: WireCallRequest['tools'] = [
      {
        type: 'function',
        function: { name: 'f', description: 'f', parameters: { type: 'object' } },
      },
    ];

    function preview(health?: () => 'open' | 'closed') {
      const router = routerMiddleware({
        logger: 'silent',
        capabilities: { c: { tools: false } },
        health: () => ({
          getCircuitStates: () =>
            ['a', 'b', 'c'].map((provider, index) => ({
              provider,
              index,
              state: provider === 'c' ? health?.() : undefined,
            })),
        }),
        ...sticky,
      });
      return (userId: string, extra: Pick<WireCallRequest, 'tools'> = {}) =>
        router.preview({
          request: { model: 'm', max_tokens: 10, messages: [], ...extra },
          context: { userId },
        });
    }

    it('keeps everyone else when a capability filters one out', () => {
      const decide = preview();
      for (const user of users) {
        const first = decide(user).order[0];
        if (first !== 'c') expect(decide(user, { tools }).order[0]).toBe(first);
      }
    });

    it('keeps the user own target when every circuit is open, or the route ignores health', () => {
      const states = (state?: 'open', health?: boolean) => {
        const router = routerMiddleware({
          logger: 'silent',
          health: () => ({
            getCircuitStates: () =>
              ['a', 'b', 'c'].map((provider, index) => ({ provider, index, state })),
          }),
          routes: [{ ...sticky.routes![0]!, health }],
        });
        return (userId: string) =>
          router.preview({
            request: { model: 'm', max_tokens: 10, messages: [] },
            context: { userId },
          }).order[0];
      };

      for (const user of users) {
        const own = states()(user);
        expect(states('open')(user)).toBe(own);
        expect(states('open', false)(user)).toBe(own);
      }
    });

    it('leaves the order alone for an open circuit on a route that ignores health', () => {
      const order = (open?: string) => {
        const router = routerMiddleware({
          logger: 'silent',
          health: () => ({
            getCircuitStates: () =>
              ['a', 'b', 'c'].map((provider, index) => ({
                provider,
                index,
                state: provider === open ? ('open' as const) : undefined,
              })),
          }),
          routes: [{ ...sticky.routes![0]!, health: false }],
        });
        return (userId: string) =>
          router.preview({
            request: { model: 'm', max_tokens: 10, messages: [] },
            context: { userId },
          }).order;
      };

      for (const user of users) expect(order('c')(user)).toEqual(order()(user));
    });

    it('spreads the users of an open circuit, keeps the rest, and still reports it', () => {
      const closed = preview(() => 'closed');
      const open = preview(() => 'open');
      const moved = new Set<string | undefined>();
      for (const user of users) {
        const first = closed(user).order[0];
        const decision = open(user);
        if (first !== 'c') {
          expect(decision.order[0]).toBe(first);
          continue;
        }
        moved.add(decision.order[0]);
        expect(decision.order[2]).toBe('c');
        expect(decision.demoted).toEqual([{ target: 'c', reason: 'open' }]);
      }
      expect(moved).toEqual(new Set(['a', 'b']));
    });
  });

  it('still demotes an open target picked first', async () => {
    const { llm, chain, events } = setup({
      random: () => 0,
      routes: [{ name: 'ab', strategy: { type: 'weighted', weights: { primary: 9, b: 1 } } }],
      health: () => ({
        getCircuitStates: () => [{ provider: 'primary', index: 0, state: 'open' }],
      }),
    });

    await llm.call(call);

    expect(chain.tried()).toEqual(['b']);
    expect(events[0]).toMatchObject({ demoted: [{ target: 'primary', reason: 'open' }] });
  });
});
