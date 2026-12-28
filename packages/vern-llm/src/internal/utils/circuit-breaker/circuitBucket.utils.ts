import { fullJitter } from '../../execution/utils/retry/retry.utils.js';

import type {
  CircuitBreakerCallContext,
  CircuitState,
  CooldownBackoff,
  ExponentialBackoffOptions,
} from '../../../circuitBreaker.js';
import type { LLMErrorCode } from '../../../types/errors.js';

/**
 * Jitters only the growth above `baseCooldownMs`, so several
 * instances don't reopen in lockstep but none ever cools down for less
 * than the configured base.
 */
export function buildCooldownBackoff(
  option: ExponentialBackoffOptions | CooldownBackoff | undefined,
): CooldownBackoff | undefined {
  // Any falsy value is unset, such as the `false` from `condition && { multiplier: 2 }`.
  if (!option) return undefined;
  if (typeof option === 'function') return option;

  const { multiplier, maxMs = Infinity } = option;
  return (reopenCount, baseCooldownMs) => {
    // Capped to a finite number, so long growth never latches the circuit open or jitters to NaN.
    const exp = Math.min(baseCooldownMs * multiplier ** reopenCount, maxMs, Number.MAX_VALUE);
    // Only an explicit `maxMs` below the base may lower the floor; a
    // shrinking `multiplier` must not. The ternary also maps a NaN `exp` to the floor.
    const floor = Math.min(baseCooldownMs, maxMs);
    if (floor === Infinity) return floor;
    const upper = exp > floor ? exp : floor;
    return floor + fullJitter(upper - floor);
  };
}

/** Mutable state for one circuit, either the single shared one or one model's bucket under `isolateByModel`. */
export interface CircuitBucket {
  state: CircuitState;
  /** True consecutive failures since the last success. Reporting only, independent of `tripping`. */
  consecutiveFailures: number;
  openedAt: number;
  /** Non null only while `state` is half-open. */
  /**
   * `holders` are the `state`s of calls holding a slot in this trial, kept per trial so a call
   * holding trials in several breakers at once (a fallback chain) keeps every one.
   */
  trial: {
    slotsRemaining: number;
    successes: number;
    failures: number;
    holders: WeakSet<object>;
  } | null;
  /** Times this bucket has reopened after a failed trial. Feeds `cooldownBackoff`. */
  reopenCount: number;
  /** Failure counts by `LLMErrorCode`, `'unknown'` for a missing code. Attribution only. */
  failuresByReason: Map<LLMErrorCode | 'unknown', number>;
  /** Cooldown for this open period, sampled once so a jittered value doesn't change mid-cooldown. */
  cooldownMsForOpen: number;
}

export function newBucket(): CircuitBucket {
  return {
    state: 'closed',
    consecutiveFailures: 0,
    openedAt: 0,
    trial: null,
    reopenCount: 0,
    failuresByReason: new Map(),
    cooldownMsForOpen: 0,
  };
}

/**
 * Whether an open circuit has waited long enough. `elapsedMs` is negative when the clock moved
 * backwards. Its size counts, so the wait left is never more than two cooldowns.
 */
export function hasCooledDown(elapsedMs: number, cooldownMs: number): boolean {
  return Math.abs(elapsedMs) >= cooldownMs;
}

/** Key a bucket lookup falls into when the call omitted `model` under `isolateByModel`. Also the `tripping` key for the single shared bucket when `isolateByModel` is off. */
export const UNLABELED_MODEL = '';

/** Resolves the map key for a model, collapsing an omitted `model` to `UNLABELED_MODEL`. */
export function keyFor(model: string | undefined): string {
  return model ?? UNLABELED_MODEL;
}

/** What holds a trial slot. A context built outside VernLLM may carry no `claim`. */
export function claimOf(context: CircuitBreakerCallContext): object {
  return context.claim ?? context.state;
}

/** True if this outcome's call claimed a permit for `trial`, the bucket's current one. No `context` always counts, matching pre-permit-tracking behavior. */
export function claimsCurrentTrial(
  trial: NonNullable<CircuitBucket['trial']>,
  context: CircuitBreakerCallContext | undefined,
): boolean {
  return !context || trial.holders.has(claimOf(context));
}

/** Records `code` (or `'unknown'` if omitted) against `bucket.failuresByReason`. */
export function attributeFailure(bucket: CircuitBucket, code: LLMErrorCode | undefined): void {
  const key = code ?? 'unknown';
  bucket.failuresByReason.set(key, (bucket.failuresByReason.get(key) ?? 0) + 1);
}

/** Clears a bucket's failure history, as every return to closed does. */
export function resetBucket(bucket: CircuitBucket): void {
  bucket.consecutiveFailures = 0;
  bucket.trial = null;
  bucket.reopenCount = 0;
  bucket.failuresByReason.clear();
}
