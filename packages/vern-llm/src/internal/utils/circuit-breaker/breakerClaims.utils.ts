import { chainFields } from '../chain.utils.js';

import type { MiddlewareStateBag } from '../../../types/index.js';

/** One target's claims, see `CircuitBreakerCallContext.claim`. */
export interface BreakerClaims {
  /** The claim of the call that owns `state`, on the chain that runs with `signal`. */
  of(state: MiddlewareStateBag, signal: AbortSignal | undefined): object;
  /** Leaves the call's connection failure for its fallback chain to record or release. */
  defer(state: MiddlewareStateBag, signal: AbortSignal | undefined): void;
  /** Whether the attempt loop left a failure with `defer`. True once per deferral. */
  takeDeferred(state: MiddlewareStateBag, signal: AbortSignal | undefined): boolean;
}

/**
 * Hands every chain of a call its own claim on one target. Chains share the call's `state`, so a
 * trial tracked by that alone would be settled by whichever chain ends first, and the other slot
 * would never report. Collected with the call's state bag.
 */
export function createBreakerClaims(): BreakerClaims {
  const byCall = new WeakMap<MiddlewareStateBag, Map<number, object>>();
  const deferred = new WeakSet<object>();

  const claims: BreakerClaims = {
    of(state, signal) {
      const chain = chainFields(signal).chain ?? 0;
      let byChain = byCall.get(state);

      if (!byChain) {
        byChain = new Map();
        byCall.set(state, byChain);
      }

      let claim = byChain.get(chain);

      if (!claim) {
        claim = {};
        byChain.set(chain, claim);
      }

      return claim;
    },
    defer(state, signal) {
      deferred.add(claims.of(state, signal));
    },
    takeDeferred(state, signal) {
      return deferred.delete(claims.of(state, signal));
    },
  };

  return claims;
}
