import { LLMError } from 'vern-llm';

/** Minimum gap between AIMD shrinks, core's value, across every process. */
export const AIMD_SHRINK_WINDOW_MS = 60_000;

export interface AimdOptions {
  /**
   * How much the ceiling rises over one minute of calls at that ceiling, across every process. Each
   * successful release adds `increaseBy` divided by the ceiling.
   */
  increaseBy: number;
  /** Multiplies the ceiling on a rate limit signal. Above 0 and at most 1, clamped otherwise. */
  decreaseFactor: number;
  /** Lowest ceiling. */
  minCapacity: number;
  /** Highest ceiling. */
  maxCapacity: number;
  /** Shrinks early once a hint's remainingRequests is at or below this. Default 0, off. */
  proactiveFloor?: number;
}

/**
 * Throws `LLMError('invalid_params')` for an unusable AIMD config, else clamps it. Same rules as
 * core: a negative `increaseBy` and an out of range `decreaseFactor` are clamped.
 */
export function resolveAimd(aimd: AimdOptions, requestsPerMinute: number | undefined): AimdOptions {
  if (!requestsPerMinute) {
    throw new LLMError('aimd requires requestsPerMinute to be set.', 'invalid_params');
  }
  for (const name of ['minCapacity', 'maxCapacity', 'increaseBy', 'decreaseFactor'] as const) {
    if (!Number.isFinite(aimd[name])) {
      throw new LLMError(`aimd.${name} (${aimd[name]}) must be a finite number.`, 'invalid_params');
    }
  }
  if (aimd.minCapacity < 1 || aimd.maxCapacity < 1) {
    throw new LLMError(
      `aimd.minCapacity (${aimd.minCapacity}) and aimd.maxCapacity (${aimd.maxCapacity}) must both be at least 1, since the requests bucket always takes 1 per acquire; a capacity below 1 could never be satisfied.`,
      'invalid_params',
    );
  }
  if (aimd.minCapacity > aimd.maxCapacity) {
    throw new LLMError(
      `aimd.minCapacity (${aimd.minCapacity}) must not exceed aimd.maxCapacity (${aimd.maxCapacity}).`,
      'invalid_params',
    );
  }
  if (
    aimd.proactiveFloor !== undefined &&
    (!Number.isFinite(aimd.proactiveFloor) || aimd.proactiveFloor < 0)
  ) {
    throw new LLMError(
      `aimd.proactiveFloor (${aimd.proactiveFloor}) must be a finite number that is not negative.`,
      'invalid_params',
    );
  }

  return {
    increaseBy: Math.max(0, aimd.increaseBy),
    decreaseFactor: Math.min(1, Math.max(Number.MIN_VALUE, aimd.decreaseFactor)),
    minCapacity: aimd.minCapacity,
    maxCapacity: aimd.maxCapacity,
    proactiveFloor: aimd.proactiveFloor,
  };
}
