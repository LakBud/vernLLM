import { LLMError, type LLMRequestSnapshot, type RetryAttempt } from '../../../../types/errors.js';
import { createMiddlewareStateBag } from '../../../../types/middleware.js';
import { reportRejection } from '../../../utils/circuit-breaker/circuitBreaker.utils.js';
import { logError } from '../../../utils/logger.utils.js';
import { middlewareContextNames } from '../../../utils/middlewareLabels.utils.js';
import { defersBreakerFailure, endedWithoutProvider } from '../../attempt/attemptEnvironment.js';
import { createBreakerGateway, type BreakerGateway } from '../../circuitBreakerContext.js';
import { describeError, extractStatus, normalizeError } from '../errors.utils.js';
import { emitEvent } from '../middleware/middleware.utils.js';
import { recoverDelay, retryWithBackoff, shouldRetry } from '../retry/retry.utils.js';

import type { CircuitBreakerAdapter } from '../../../../circuitBreaker.js';
import type { Logger } from '../../../../logger.js';
import type { RetryBudgetAdapter } from '../../../../retryBudget.js';
import type {
  AdapterInfo,
  MiddlewareStateBag,
  VernLLMEvent,
  VernLLMMiddleware,
} from '../../../../types/index.js';
import type { BreakerClaims } from '../../../utils/circuit-breaker/breakerClaims.utils.js';

/** Everything `runAttemptLoop` needs besides the per attempt `fn`. */
export interface RunAttemptLoopParams<T> {
  fn: (
    attempt: number,
    onRequest: (snapshot: LLMRequestSnapshot | undefined) => void,
    state: MiddlewareStateBag,
    gateway: BreakerGateway,
    onProviderFailure: (error: unknown) => void,
  ) => Promise<T>;
  requestId: string;
  model: string;
  providerName: string;
  isFallback: boolean;
  supportsJsonObjectMode: boolean;
  /** See `AttemptContext.adapter`. */
  adapter: AdapterInfo;
  breaker?: CircuitBreakerAdapter;
  /** The target's breaker claims, so an outcome settles the trial its own check claimed. */
  claims: BreakerClaims;
  /**
   * Caps how much of this target's recent traffic is allowed to be
   * retries, independent of `breaker`. See `RetryBudgetAdapter`.
   * Undefined means no budget, exactly today's behavior.
   */
  budget?: RetryBudgetAdapter;
  maxRetries: number;
  baseDelayMs: number;
  /** See `VernLLMOptions.maxRetryAfterMs`. Omitted means the 10s default. */
  maxRetryAfterMs?: number;
  nonRetryableStatus: number[];
  signal?: AbortSignal;
  onAttempt?: () => void;
  state?: MiddlewareStateBag;
  middleware: VernLLMMiddleware[];
  middlewareTimeoutMs: number;
  logger: Logger;
  reportEvent: (event: VernLLMEvent) => void;
  /**
   * Label folded into the debug log line on terminal failure, e.g.
   * `'error'` for `run`, `'stream-open error'` for `runStream`, so the
   * two calls stay distinguishable in logs despite sharing this loop.
   */
  logLabel: string;
  /** Applied to the logged error description. See `VernLLMOptions.redact`. */
  redactText: (text: string) => string;
  /**
   * Decides whether the terminal failure counts toward the breaker's
   * failure threshold. See `CallExecutor`'s own `countsTowardBreaker`,
   * which this is injected from.
   */
  countsTowardBreaker: (error: LLMError) => boolean;
}

/**
 * Retries `fn` with backoff through one shared `BreakerGateway`. On final failure it normalizes,
 * records against the breaker when `countsTowardBreaker` allows, logs under `logLabel`, and
 * rethrows. A retry stopped by the budget, the limiter or the caller throws that error, but the
 * breaker judges the last failure the provider gave.
 */
export async function runAttemptLoop<T>(params: RunAttemptLoopParams<T>): Promise<T> {
  const {
    fn,
    requestId,
    model,
    providerName,
    isFallback,
    supportsJsonObjectMode,
    adapter,
    breaker,
    claims,
    budget,
    maxRetries,
    baseDelayMs,
    maxRetryAfterMs,
    nonRetryableStatus,
    signal,
    onAttempt,
    middleware,
    middlewareTimeoutMs,
    logger,
    reportEvent,
    logLabel,
    redactText,
    countsTowardBreaker,
  } = params;

  const resolvedState = params.state ?? createMiddlewareStateBag();
  // Every error this loop builds reports `retryAfterMs` under the same cap
  // the wait itself honors, so the two never disagree.
  const normalize = (error: unknown, signal?: AbortSignal, attempts?: RetryAttempt[]) =>
    normalizeError(error, signal, attempts, maxRetryAfterMs);
  const attempts: RetryAttempt[] = [];
  const gateway = createBreakerGateway({
    breaker,
    claims,
    logger,
    requestId,
    model,
    providerName,
    isFallback,
    supportsJsonObjectMode,
    middlewareNames: middlewareContextNames(middleware),
    adapter,
  });

  // Set only when `budget.assertAvailable()` is what actually stopped a
  // retry, so the terminal error below can report *that*, not whichever
  // failure happened to be current when the budget ran out.
  let budgetExhaustedError: LLMError | undefined;
  // The last failure the provider gave, for when the error that ends the loop isn't one.
  let providerFailure: LLMError | undefined;

  try {
    return await retryWithBackoff({
      fn: (attempt, onRequest) => {
        if (budget) recordBudgetAttempt(budget, attempt > 0, logger);
        return fn(attempt, onRequest, resolvedState, gateway, (error) => {
          // Without the signal, or an abort would replace the failure.
          const failure = normalize(error);
          if (!endedWithoutProvider(failure)) providerFailure = failure;
        });
      },
      maxRetries,
      signal,
      onAttempt,
      attempts,
      shouldRetryAttempt: (error, signal) => {
        if (!shouldRetry(error, nonRetryableStatus, extractStatus, signal)) return false;
        if (budget) {
          try {
            budget.assertAvailable();
          } catch (err) {
            // Only an LLMError is a decision. Anything else is a broken adapter, and a broken
            // budget must not cost the call its retries, so it fails open.
            if (!(err instanceof LLMError)) {
              logError(logger, '[VernLLM] retryBudget.assertAvailable threw a non-LLMError', err);
              return true;
            }
            budgetExhaustedError = err;
            return false;
          }
        }
        return true;
      },
      recoverDelayForAttempt: (attempt, error) =>
        recoverDelay({
          requestId,
          model,
          attempt,
          error,
          state: resolvedState,
          signal,
          providerName,
          maxRetries,
          baseDelayMs,
          maxRetryAfterMs,
          middleware,
          middlewareTimeoutMs,
          logger,
          reportEvent,
          buildEventContext: (_requestId, _model, attempt, signal, state) =>
            gateway.buildAttemptContext(attempt, signal, state),
          extractStatus,
          normalizeError: normalize,
          emitEvent,
        }),
      normalizeError: normalize,
    });
  } catch (error) {
    // An empty `attempts` becomes `undefined`, per `LLMError.attempts`. The budget error goes
    // through `normalizeError` too, which adds the history without changing its type or code.
    const normalized = normalize(
      budgetExhaustedError ?? error,
      signal,
      attempts.length > 0 ? attempts : undefined,
    );

    // A budget stop hides the attempt that just failed, so that one is judged first.
    const last = budgetExhaustedError ? normalize(error) : normalized;
    const judged = endedWithoutProvider(last) ? (providerFailure ?? last) : last;

    if (defersBreakerFailure(judged, countsTowardBreaker)) {
      // Left to the fallback chain, so a half-open trial stays held until it decides.
      // Judged from this call's own attempts, since an adapter may reuse an error that still
      // carries another call's.
      claims.defer(resolvedState, signal, {
        neverConnected: attempts.every(({ error }) => error.code === 'connection_failed'),
      });
    } else if (countsTowardBreaker(judged)) {
      // `attempts` only holds prior attempts that were retried past (see
      // above), so the attempt that actually exhausted the retries/broke
      // the loop is one past that. `recordFailure` converts to 1-based
      // itself.
      gateway.recordFailure(attempts.length, signal, resolvedState, judged.code);
    } else {
      // Nothing was recorded, so a half-open trial this call claimed would
      // otherwise stay held forever. Idempotent, a no-op when it holds none.
      gateway.releaseTrial(attempts.length, signal, resolvedState);
    }

    logger.debug(`[VernLLM:${requestId}] ${logLabel}:\n${redactText(describeError(error))}`);

    throw normalized;
  }
}

/**
 * Records an attempt without letting the budget break the call: a remote adapter's throw or
 * rejected promise is logged, never thrown or left unhandled.
 */
function recordBudgetAttempt(budget: RetryBudgetAdapter, isRetry: boolean, logger: Logger): void {
  try {
    // Declared `void`, but a remote adapter may return a promise anyway.
    reportRejection(
      logger,
      '[VernLLM] retryBudget.recordAttempt rejected',
      budget.recordAttempt(isRetry),
    );
  } catch (error) {
    logError(logger, '[VernLLM] retryBudget.recordAttempt threw', error);
  }
}
