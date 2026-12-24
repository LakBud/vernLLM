import { chainFields } from '../chain.utils.js';

import type { MiddlewareStateBag } from '../../../types/index.js';

/** What the attempt loop saw of a connection failure it leaves to the fallback chain. */
export interface DeferredFailure {
  /** Whether every attempt of this call failed to connect, so the provider never answered it. */
  neverConnected: boolean;
}

/** One target's claims, see `CircuitBreakerCallContext.claim`. */
export interface BreakerClaims {
  /** The claim of the call that owns `state`, on the chain that runs with `signal`. */
  of(state: MiddlewareStateBag, signal: AbortSignal | undefined): object;
  /** Leaves the call's connection failure for its fallback chain to record or release. */
  defer(state: MiddlewareStateBag, signal: AbortSignal | undefined, failure: DeferredFailure): void;
  /** The failure the attempt loop left with `defer`, once per deferral. */
  takeDeferred(
    state: MiddlewareStateBag,
    signal: AbortSignal | undefined,
  ): DeferredFailure | undefined;
}

/**
 * Hands every chain of a call its own claim on one target. Chains share the call's `state`, so a
 * trial tracked by that alone would be settled by whichever chain ends first, and the other slot
 * would never report. Collected with the call's state bag.
 */
export function createBreakerClaims(): BreakerClaims {
  const byCall = new WeakMap<MiddlewareStateBag, Map<number, object>>();
  const deferred = new WeakMap<object, DeferredFailure>();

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
    defer(state, signal, failure) {
      deferred.set(claims.of(state, signal), failure);
    },
    takeDeferred(state, signal) {
      const claim = claims.of(state, signal);
      const failure = deferred.get(claim);
      deferred.delete(claim);
      return failure;
    },
  };

  return claims;
}
