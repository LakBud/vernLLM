import { describe, expect, it } from 'vitest';

import { resolveAimd } from '../../../../src/internal/rate-limit/aimd.utils.js';

describe('resolveAimd', () => {
  it('accepts a well-formed config', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10 }, 10),
    ).not.toThrow();
  });

  it('throws when requestsPerMinute is not set', () => {
    expect(() =>
      resolveAimd(
        { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10 },
        undefined,
      ),
    ).toThrow(/requestsPerMinute/);
  });

  it('throws when requestsPerMinute is 0, the same as undefined', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10 }, 0),
    ).toThrow(/requestsPerMinute/);
  });

  it('throws when minCapacity is below 1', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 0, maxCapacity: 10 }, 10),
    ).toThrow(/at least 1/);
  });

  it('throws when maxCapacity is below 1', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 0 }, 10),
    ).toThrow(/at least 1/);
  });

  it('throws when minCapacity exceeds maxCapacity', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 10, maxCapacity: 5 }, 10),
    ).toThrow(/minCapacity/);
  });

  it('accepts minCapacity equal to maxCapacity, a fixed non-adaptive ceiling', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 10, maxCapacity: 10 }, 10),
    ).not.toThrow();
  });

  it('accepts decreaseFactor of exactly 1, a ceiling that never shrinks', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 1, minCapacity: 1, maxCapacity: 10 }, 10),
    ).not.toThrow();
  });

  it('clamps increaseBy and decreaseFactor as core does', () => {
    const resolve = (increaseBy: number, decreaseFactor: number) =>
      resolveAimd({ increaseBy, decreaseFactor, minCapacity: 1, maxCapacity: 10 }, 10);

    expect(resolve(-1, 1.5)).toMatchObject({ increaseBy: 0, decreaseFactor: 1 });
    expect(resolve(0, 0)).toMatchObject({ increaseBy: 0, decreaseFactor: Number.MIN_VALUE });
    expect(resolve(2, -3)).toMatchObject({ increaseBy: 2, decreaseFactor: Number.MIN_VALUE });
  });

  it('throws when decreaseFactor is not finite', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: NaN, minCapacity: 1, maxCapacity: 10 }, 10),
    ).toThrow(/decreaseFactor/);
  });

  it('throws when increaseBy is not finite', () => {
    expect(() =>
      resolveAimd(
        { increaseBy: Infinity, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10 },
        10,
      ),
    ).toThrow(/increaseBy/);
    expect(() =>
      resolveAimd({ increaseBy: NaN, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10 }, 10),
    ).toThrow(/increaseBy/);
  });

  it('accepts a config with no proactiveFloor set', () => {
    expect(() =>
      resolveAimd({ increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10 }, 10),
    ).not.toThrow();
  });

  it('accepts proactiveFloor of 0, meaning off', () => {
    expect(() =>
      resolveAimd(
        { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10, proactiveFloor: 0 },
        10,
      ),
    ).not.toThrow();
  });

  it('throws when proactiveFloor is negative', () => {
    expect(() =>
      resolveAimd(
        { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 10, proactiveFloor: -1 },
        10,
      ),
    ).toThrow(/proactiveFloor/);
  });

  it('throws when proactiveFloor is not finite', () => {
    expect(() =>
      resolveAimd(
        {
          increaseBy: 1,
          decreaseFactor: 0.5,
          minCapacity: 1,
          maxCapacity: 10,
          proactiveFloor: Infinity,
        },
        10,
      ),
    ).toThrow(/proactiveFloor/);
  });
});
