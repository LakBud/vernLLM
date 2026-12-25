import { LLMError } from '../../../types/errors.js';

import type { CircuitBreakerOptions } from '../../../circuitBreaker.js';

/** `NaN` for anything but a number or a numeric string. A blank string is not one. */
export function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

/** `value` as shown in an error message. Some values, such as `Object.create(null)`, can't convert. */
function describeValue(value: unknown): string {
  if (typeof value === 'string') return `'${value}'`;
  try {
    return String(value);
  } catch {
    return 'unprintable value';
  }
}

/** Throws unless `value` is a number, or numeric string, of 0 or more. `Infinity` is allowed. */
function assertNonNegativeNumber(name: string, value: unknown): void {
  if (toNumber(value) >= 0) return;

  throw new LLMError(
    `circuitBreaker ${name} (${describeValue(value)}) must be a number of 0 or more.`,
    'invalid_params',
  );
}

/**
 * Throws `LLMError('invalid_params')` for a number that would silently stop the breaker protecting.
 * `halfOpenProbes` and `halfOpenSuccessRatio` are clamped instead, and `RollingTripping` validates
 * its own.
 */
export function assertValidBreakerOptions(options: CircuitBreakerOptions): void {
  const { threshold, cooldownMs, cooldownBackoff, tripping } = options;

  assertNonNegativeNumber('cooldownMs', cooldownMs ?? 30_000);

  // `threshold` is unused once `tripping` is set.
  if (!tripping) assertNonNegativeNumber('threshold', threshold ?? 5);
  // A custom policy is used as given, whatever else it carries, as `buildTripping` does.
  else if (!('onFailure' in tripping) && tripping.kind === 'consecutive') {
    assertNonNegativeNumber('tripping.threshold', tripping.threshold);
  }

  if (!cooldownBackoff || typeof cooldownBackoff === 'function') return;

  assertNonNegativeNumber('cooldownBackoff.multiplier', cooldownBackoff.multiplier);
  // Only `undefined` takes the default when the cooldown is computed, so `null` is refused.
  const { maxMs = Infinity } = cooldownBackoff;
  assertNonNegativeNumber('cooldownBackoff.maxMs', maxMs);
}
