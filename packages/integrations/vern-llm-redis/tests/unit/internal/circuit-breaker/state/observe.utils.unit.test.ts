import { describe, expect, it } from 'vitest';

import { createLocalCircuitCache } from '../../../../../src/internal/circuit-breaker/state/localCache.utils.js';
import {
  applyObservation,
  type Observation,
} from '../../../../../src/internal/circuit-breaker/state/observe.utils.js';

const seen = (over: Partial<Observation>): Observation => ({
  state: 'closed',
  failures: 0,
  openedAt: 0,
  version: 1,
  ...over,
});

describe('applyObservation', () => {
  it('reports a newer change once, and the same version again not at all', () => {
    const local = createLocalCircuitCache();
    const opened = seen({ from: 'closed', state: 'open', failures: 5, version: 10 });

    expect(applyObservation(local, 'k', opened)).toEqual({
      from: 'closed',
      to: 'open',
      failures: 5,
    });
    expect(applyObservation(local, 'k', opened)).toBeUndefined();
    expect(local.get('k').version).toBe(10);
  });

  it('drops an older observation whole, unless forced', () => {
    const local = createLocalCircuitCache();
    applyObservation(local, 'k', seen({ state: 'open', version: 10 }));

    expect(applyObservation(local, 'k', seen({ state: 'closed', version: 9 }))).toBeUndefined();
    expect(local.get('k').state).toBe('open');

    expect(applyObservation(local, 'k', seen({ state: 'closed', version: 0 }), true)).toEqual({
      from: 'open',
      to: 'closed',
      failures: 0,
    });
    expect(local.get('k').version).toBe(10);
  });

  it('catches up from what it last knew when the observation is not the change itself', () => {
    const local = createLocalCircuitCache();
    applyObservation(local, 'k', seen({ state: 'open', version: 10 }));

    expect(
      applyObservation(local, 'k', seen({ from: 'closed', state: 'closed', version: 12 })),
    ).toEqual({ from: 'open', to: 'closed', failures: 0 });
  });

  it('adds won slots of one epoch, and drops held slots when the epoch moves on', () => {
    const local = createLocalCircuitCache();
    const halfOpen = { state: 'half-open' as const, version: 20 };

    applyObservation(local, 'k', seen({ ...halfOpen, wonToken: '7' }));
    applyObservation(local, 'k', seen({ ...halfOpen, wonToken: '7' }));
    expect(local.get('k')).toMatchObject({ trialsHeld: 2, trialToken: '7' });

    applyObservation(local, 'k', seen({ ...halfOpen, epoch: '7' }));
    expect(local.get('k').trialsHeld).toBe(2);

    applyObservation(local, 'k', seen({ ...halfOpen, epoch: '8' }));
    expect(local.get('k')).toMatchObject({ trialsHeld: 0, trialToken: '' });
  });

  it('keeps timing and breakdown it already had when an observation carries none', () => {
    const local = createLocalCircuitCache();
    applyObservation(
      local,
      'k',
      seen({
        version: 1,
        breakdown: { rate_limited: 2 },
        timing: { serverNow: Date.now(), cooldownMs: 500, slots: 1, grantAt: 3 },
      }),
    );

    applyObservation(local, 'k', seen({ state: 'open', failures: 2, version: 2 }));
    // Closed, but with failures, so its breakdown still stands.
    applyObservation(local, 'k', seen({ failures: 2, version: 3 }));

    expect(local.get('k')).toMatchObject({
      breakdown: { rate_limited: 2 },
      cooldownMs: 500,
      slots: 1,
      grantAt: 3,
    });
  });
});

describe('applyObservation, breakdown', () => {
  it.each(['closed', 'open', 'half-open'] as const)(
    'drops it for a newer %s circuit without failures, as a published change carries none',
    (state) => {
      const local = createLocalCircuitCache();
      applyObservation(local, 'k', seen({ failures: 2, breakdown: { rate_limited: 2 } }));

      applyObservation(local, 'k', seen({ state, version: 2 }));

      expect(local.get('k').breakdown).toEqual({});
    },
  );

  it('keeps a breakdown from the same version as a late close message', () => {
    const local = createLocalCircuitCache();
    applyObservation(local, 'k', seen({ failures: 1, version: 2, breakdown: { rate_limited: 1 } }));

    applyObservation(local, 'k', seen({ version: 2 }));

    expect(local.get('k').breakdown).toEqual({ rate_limited: 1 });
  });

  it('drops it on a forced read of a circuit Redis no longer has', () => {
    const local = createLocalCircuitCache();
    applyObservation(local, 'k', seen({ version: 2, breakdown: { rate_limited: 1 } }));

    applyObservation(local, 'k', seen({ version: 0 }), true);

    expect(local.get('k').breakdown).toEqual({});
  });
});
