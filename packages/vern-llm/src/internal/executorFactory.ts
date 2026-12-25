import { LLMError } from '../types/errors.js';
import { CallExecutor } from './execution/callExecutor.js';
import { layerReasoning } from './execution/utils/request/requestShape.utils.js';
import { DEFAULT_MAX_DELAY_MS } from './execution/utils/retry/retry.utils.js';
import { resolveAdapterInfo } from './utils/adapterInfo.utils.js';
import { buildCircuitBreaker } from './utils/circuit-breaker/circuitBreakerAdapter.utils.js';
import { buildRateLimit } from './utils/rate-limit/rateLimitAdapter.utils.js';
import { buildRetryBudget } from './utils/retry-budget/retryBudgetAdapter.utils.js';
import { resolveTargetNames } from './utils/targetNames.utils.js';

import type { Logger } from '../logger.js';
import type { DetectSoftFailure } from '../types/call.js';
import type { FallbackTarget } from '../types/fallback.js';
import type { TokenUsage, VernLLMEvent, VernLLMMiddleware } from '../types/index.js';

/**
 * What `buildExecutors` needs besides the targets: the primary's resolved defaults and the instance
 * options each target falls back to.
 */
export interface ExecutorFactoryShared {
  /** This instance's provider label, used as the primary target's name unless it sets its own. */
  providerName: string;
  /** The primary's resolved `defaultTemperature`. Fallback targets that don't set their own inherit this, not `undefined`. */
  primaryDefaultTemperature: number | null;
  primaryDefaultReasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  primaryDefaultBudgetTokens?: number;
  maxRetries?: number;
  timeoutMs?: number;
  chunkIdleTimeoutMs?: number;
  readerStallTimeoutMs?: number;
  baseDelayMs?: number;
  maxRetryAfterMs?: number;
  defaultMaxTokens?: number;
  nonRetryableStatus?: number[];
  parseJson?: (content: string) => unknown;
  redact?: (text: string) => string;
  onUsage?: (usage: TokenUsage) => void;
  onUsageFailure?: (usage: TokenUsage, error: LLMError) => void;
  onEvent?: (event: VernLLMEvent) => void;
  logger: Logger;
  middleware: VernLLMMiddleware[];
  /** `wrap` nesting order, which `dispatch` hooks nest in too. */
  dispatchOrder?: VernLLMMiddleware[];
  middlewareTimeoutMs: number;
  detectSoftFailure?: DetectSoftFailure;
}

/** Numeric options nothing else checks. `negative` marks the ones where that can never work. */
const NUMERIC_OPTIONS = [
  { key: 'timeoutMs' },
  { key: 'chunkIdleTimeoutMs' },
  { key: 'readerStallTimeoutMs' },
  { key: 'baseDelayMs' },
  { key: 'defaultMaxTokens', negative: true },
  { key: 'defaultTemperature' },
  { key: 'defaultBudgetTokens' },
] as const;

/** `NaN` for what no timer or provider can read as a number. A numeric string still works. */
function toNumber(value: unknown): number {
  return ['number', 'string', 'boolean'].includes(typeof value) ? Number(value) : NaN;
}

/**
 * Throws `invalid_params` for a config that could never work. `prefix` names the fallback the value
 * came from. `0`, `Infinity` and, for timeouts, negatives mean off or are left to the provider.
 */
function assertValidTarget(target: FallbackTarget | undefined, prefix: string): void {
  const completions = target?.client?.chat?.completions;

  if (
    typeof completions?.create !== 'function' &&
    typeof completions?.createStream !== 'function'
  ) {
    throw new LLMError(
      `\`${prefix}client\` must have a \`chat.completions.create\` or \`createStream\` function, got ` +
        `${describeValue(target?.client)}. Wrap a provider SDK in its adapter, such as ` +
        '`fromOpenAI`.',
      'invalid_params',
    );
  }

  for (const option of NUMERIC_OPTIONS) {
    // `undefined` and `null` take the default, or for `defaultTemperature` omit it.
    const value: unknown = target![option.key];
    if (value === undefined || value === null) continue;

    const number = toNumber(value);
    const tooLow = 'negative' in option && number < 0;
    if (!Number.isNaN(number) && !tooLow) continue;

    throw new LLMError(
      `\`${prefix}${option.key}\` must be a ${tooLow ? 'non-negative ' : ''}number, got ` +
        describeValue(value),
      'invalid_params',
    );
  }
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object' && value !== null) return 'an object';
  return typeof value === 'function' ? 'a function' : String(value);
}

/**
 * One `CallExecutor` per target, primary first, then fallbacks in order. A target inherits an
 * option only when it leaves it unset; breaker and limiter are never inherited.
 */
export function buildExecutors(
  primaryTarget: FallbackTarget,
  declaredFallbacks: FallbackTarget[],
  shared: ExecutorFactoryShared,
): CallExecutor[] {
  const targets = [primaryTarget, ...declaredFallbacks];
  // All checked before any is built, so a rejected config has no side effects.
  targets.forEach((target, i) => assertValidTarget(target, i > 0 ? `fallback[${i - 1}].` : ''));
  const names = resolveTargetNames(targets, shared.providerName);

  return targets.map((target, i) => {
    const isFallback = i > 0;
    const name = names[i]!;

    // Built before the executor: onStateChange fires from inside the
    // breaker itself, which the executor is merely handed a reference to.
    const breaker = buildCircuitBreaker(
      target.circuitBreaker,
      name,
      target.model,
      shared.onEvent,
      shared.logger,
      shared.middleware,
      shared.middlewareTimeoutMs,
      isFallback,
      target.client.supportsJsonObjectMode ?? true,
      resolveAdapterInfo(target.client),
    );

    // Independent of `breaker`, never inherited from `shared`, same as
    // `circuitBreaker`/`rateLimit`: a budget tuned for one target's
    // capacity is rarely right for another's.
    const budget = buildRetryBudget(target.retryBudget, shared.logger);

    const reasoning = layerReasoning(
      {
        reasoningEffort: target.defaultReasoningEffort,
        budgetTokens: target.defaultBudgetTokens,
      },
      {
        reasoningEffort: shared.primaryDefaultReasoningEffort,
        budgetTokens: shared.primaryDefaultBudgetTokens,
      },
    );

    return new CallExecutor(name, target.client, target.model, {
      maxRetries: target.maxRetries ?? shared.maxRetries ?? 1,
      timeoutMs: target.timeoutMs ?? shared.timeoutMs ?? 25_000,
      chunkIdleTimeoutMs: target.chunkIdleTimeoutMs ?? shared.chunkIdleTimeoutMs ?? 30_000,
      readerStallTimeoutMs: target.readerStallTimeoutMs ?? shared.readerStallTimeoutMs,
      baseDelayMs: target.baseDelayMs ?? shared.baseDelayMs ?? 500,
      maxRetryAfterMs: target.maxRetryAfterMs ?? shared.maxRetryAfterMs ?? DEFAULT_MAX_DELAY_MS,
      defaultMaxTokens: target.defaultMaxTokens ?? shared.defaultMaxTokens ?? 1000,
      defaultTemperature:
        target.defaultTemperature === undefined
          ? shared.primaryDefaultTemperature
          : target.defaultTemperature,
      defaultReasoningEffort: reasoning.reasoningEffort ?? undefined,
      defaultBudgetTokens: reasoning.budgetTokens ?? undefined,
      nonRetryableStatus: target.nonRetryableStatus ??
        shared.nonRetryableStatus ?? [400, 401, 402, 403, 404, 413, 422],
      parseJson: shared.parseJson,
      logger: shared.logger,
      redact: shared.redact,
      onUsage: shared.onUsage,
      onUsageFailure: shared.onUsageFailure,
      onEvent: shared.onEvent,
      breaker,
      budget,
      limiter: buildRateLimit(target.rateLimit, shared.logger),
      isFallback,
      middleware: shared.middleware,
      dispatchOrder: shared.dispatchOrder,
      middlewareTimeoutMs: shared.middlewareTimeoutMs,
      detectSoftFailure: target.detectSoftFailure ?? shared.detectSoftFailure,
    });
  });
}
