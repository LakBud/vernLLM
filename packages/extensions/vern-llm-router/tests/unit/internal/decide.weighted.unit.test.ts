import { describe, expect, it } from 'vitest';

import { decide } from '../../../src/internal/decide/decide.js';
import { hash32, hashUnit } from '../../../src/internal/hash.utils.js';
import { normalizeOptions } from '../../../src/internal/options/normalizeOptions.utils.js';
import { seededRng } from './seededRng.js';

import type { RouterOptions } from '../../../src/index.js';
import type { RequestFacts } from '../../../src/internal/match/requestFacts.utils.js';

const facts: RequestFacts = {
  hasTools: false,
  jsonOutput: false,
  jsonSchema: false,
  images: false,
  maxTokens: 10,
  inputTokens: 10,
};

function run(
  routeOptions: NonNullable<RouterOptions['routes']>[number],
  extra: { rng?: () => number; stickyKey?: string; targets?: string[]; down?: string[] } = {},
) {
  return decide({
    targets: extra.targets ?? ['a', 'b', 'c'],
    route: normalizeOptions({ routes: [routeOptions] }).routes[0],
    // A window too small for the request, so the capability filter drops the target.
    capabilities: new Map((extra.down ?? []).map((name) => [name, { contextWindow: 1 }])),
    facts,
    rng: extra.rng ?? (() => 0),
    stickyKey: extra.stickyKey,
  });
}

const weighted = (weights: Record<string, number>, stickyBy?: string) => ({
  name: 'w',
  strategy: { type: 'weighted' as const, weights, ...(stickyBy ? { stickyBy } : {}) },
});

describe('weighted', () => {
  it('picks the last target when rounding leaves a draw past every weight', () => {
    // A draw just under 1, less 0.3, rounds to exactly 0.7, which is not below the weight 0.7.
    const route = weighted({ a: 0.3, b: 0.7 });
    const result = run(route, { rng: () => 0.9999999999999999, targets: ['a', 'b'] });
    expect(result.order).toEqual(['b', 'a']);
  });

  it('picks by the draw, and the rest follow by weight with declared order as the tie break', () => {
    const route = weighted({ a: 1, b: 6, c: 3 });
    // cumulative: a [0,0.1) c? no: declared order a, b, c with 1, 6, 3 of 10.
    expect(run(route, { rng: () => 0.05 }).order).toEqual(['a', 'b', 'c']);
    expect(run(route, { rng: () => 0.5 }).order).toEqual(['b', 'c', 'a']);
    expect(run(route, { rng: () => 0.95 }).order).toEqual(['c', 'b', 'a']);
    expect(run(route, { rng: () => 0.5 }).strategy).toBe('weighted');
  });

  it('counts a target missing from the weights as 1', () => {
    const route = weighted({ a: 1 });
    expect(run(route, { rng: () => 0.9 }).order).toEqual(['c', 'a', 'b']);
  });

  it('shares first place in proportion to the weights over seeded draws', () => {
    const route = weighted({ a: 80, b: 20 });
    const rng = seededRng(7);
    const first = { a: 0, b: 0 };
    for (let i = 0; i < 10_000; i++) {
      const head = run(route, { rng, targets: ['a', 'b'] }).order[0] as 'a' | 'b';
      first[head]++;
    }
    expect(first.a / 10_000).toBeGreaterThan(0.77);
    expect(first.a / 10_000).toBeLessThan(0.83);
  });

  it('never picks a zero weight first while another target has weight', () => {
    const route = weighted({ a: 0, b: 1 });
    const rng = seededRng(3);
    for (let i = 0; i < 200; i++) {
      expect(run(route, { rng, targets: ['a', 'b'] }).order).toEqual(['b', 'a']);
    }
  });

  it('falls back to declared order inside a tier where every weight is 0', () => {
    const route = {
      name: 'w',
      targets: [['a'], ['b', 'c']],
      strategy: { type: 'weighted' as const, weights: { a: 1, b: 0, c: 0 } },
    };
    expect(run(route, { rng: () => 0.99 }).order).toEqual(['a', 'b', 'c']);
  });

  describe('with a sticky key', () => {
    const users = Array.from({ length: 4000 }, (_, i) => `user-${i}`);
    const firsts = (
      route: Parameters<typeof run>[0],
      { targets = ['a', 'b', 'c'], down }: { targets?: string[]; down?: string[] } = {},
    ) => users.map((stickyKey) => run(route, { stickyKey, targets, down }).order[0] as string);
    const share = (heads: string[], name: string) =>
      heads.filter((head) => head === name).length / heads.length;

    it('draws from the hash of the key, never from the random source', () => {
      const route = weighted({ a: 1, b: 1, c: 1 }, 'user');
      const rng = () => {
        throw new Error('drew');
      };
      for (const stickyKey of users.slice(0, 50)) {
        const expected = ['a', 'b', 'c'][Math.floor(hashUnit(stickyKey) * 3)];
        expect(run(route, { rng, stickyKey }).order[0]).toBe(expected);
      }
    });

    it('picks over what `exclude` leaves, by weight, as if the excluded target was not there', () => {
      const route = { ...weighted({ a: 6, b: 3, c: 1 }, 'user'), exclude: ['b'] };
      // The plain weighted pick over `a` and `c` alone.
      const expected = users.map((key) => (hashUnit(key) * 7 < 6 ? 'a' : 'c'));
      expect(firsts(route)).toEqual(expected);
      expect(firsts({ ...route, targets: [['a', 'b', 'c']] } as never)).toEqual(expected);
    });

    it('moves only the users of a target that dropped out, and keeps shares by weight', () => {
      const route = weighted({ a: 6, b: 3, c: 1 }, 'user');
      const before = firsts(route);
      for (const gone of ['a', 'b', 'c']) {
        const left = ['a', 'b', 'c'].filter((name) => name !== gone);
        const after = firsts(route, { down: [gone] });
        before.forEach((head, i) => {
          if (head !== gone) expect(after[i]).toBe(head);
        });
        const weights: Record<string, number> = { a: 6, b: 3, c: 1 };
        const total = left.reduce((sum, name) => sum + weights[name]!, 0);
        for (const name of left) {
          expect(share(after, name)).toBeCloseTo(weights[name]! / total, 1);
        }
      }
    });

    it('keeps users in place when a named target is missing from the call', () => {
      const route = {
        ...weighted({ a: 1, b: 1, c: 1 }, 'user'),
        targets: ['a', 'b', 'c'],
      };
      const before = firsts(route);
      const after = firsts(route, { targets: ['a', 'b'] });
      before.forEach((head, i) => {
        if (head !== 'c') expect(after[i]).toBe(head);
      });
      expect(share(after, 'a')).toBeCloseTo(0.5, 1);
    });

    it('never moves a user onto a zero weight while a weighted target is left', () => {
      const route = weighted({ a: 1, b: 1, c: 0 }, 'user');
      expect(new Set(firsts(route, { down: ['a'] }))).toEqual(new Set(['b']));
      expect(new Set(firsts(route, { down: ['a', 'b'] }))).toEqual(new Set(['c']));
    });

    it('draws over the whole tier that holds `*`', () => {
      const route = { ...weighted({}, 'user'), targets: [['*'], ['d']] };
      const targets = ['a', 'b', 'c', 'd'];
      const before = firsts(route, { targets });
      const after = firsts(route, { targets, down: ['a'] });
      before.forEach((head, i) => {
        if (head !== 'a') expect(after[i]).toBe(head);
      });
      expect(share(after, 'b')).toBeCloseTo(0.5, 1);
    });
  });

  it('runs the strategy inside each tier and the next tier only after the previous one', () => {
    const route = {
      name: 'w',
      targets: [['a', 'b'], ['c']],
      strategy: { type: 'weighted' as const, weights: { a: 1, b: 1, c: 1 } },
    };
    const orders = new Set<string>();
    const rng = seededRng(11);
    for (let i = 0; i < 100; i++) orders.add(run(route, { rng }).order.join(''));
    expect([...orders].sort()).toEqual(['abc', 'bac']);
  });
});

describe('hash', () => {
  it('is stable per key and spreads different keys over [0, 1)', () => {
    expect(hash32('user-1')).toBe(hash32('user-1'));
    expect(hash32('user-1')).not.toBe(hash32('user-2'));

    const units = Array.from({ length: 1000 }, (_, i) => hashUnit(`user-${i}`));
    expect(units.every((unit) => unit >= 0 && unit < 1)).toBe(true);
    const low = units.filter((unit) => unit < 0.5).length;
    expect(low).toBeGreaterThan(450);
    expect(low).toBeLessThan(550);
  });
});
