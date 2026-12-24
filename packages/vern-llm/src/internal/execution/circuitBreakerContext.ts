import { callFactsFor, callScopeFor, noopEmit } from '../utils/callScope.utils.js';
import { chainFields } from '../utils/chain.utils.js';
import { reportRejection } from '../utils/circuit-breaker/circuitBreaker.utils.js';

import type { CircuitBreakerAdapter, CircuitBreakerCallContext } from '../../circuitBreaker.js';
import type { Logger } from '../../logger.js';
import type {
  AdapterInfo,
  AttemptContext,
  LLMErrorCode,
  MiddlewareStateBag,
} from '../../types/index.js';
import type { BreakerClaims } from '../utils/circuit-breaker/breakerClaims.utils.js';
import type { MiddlewareContextNames } from '../utils/middlewareLabels.utils.js';

/** Everything one logical call needs to build attempt context and talk to its breaker. */
export interface BreakerGatewayOptions {
  breaker?: CircuitBreakerAdapter;
  /** Where each call and chain gets its claim on this target. */
  claims: BreakerClaims;
  /** Where a breaker adapter's rejected background promise is reported, see `settleQuietly`. */
  logger: Logger;
  requestId: string;
  model: string;
  providerName: string;
  isFallback: boolean;
  supportsJsonObjectMode: boolean;
  /** Threaded through for `AttemptContext.registeredMiddlewareNames` and `transformMiddlewareNames`. */
  middlewareNames: MiddlewareContextNames;
  /** Threaded through for `AttemptContext.adapter`. */
  adapter: AdapterInfo;
}

/**
 * Builds `AttemptContext`/`CircuitBreakerCallContext` for one logical
 * call's attempts, and records success/failure against `breaker`.
 * `attempt` stays 0-based at every call site; the 1-based conversion
 * happens once, inside `buildCallContext`/`buildAttemptContext`.
 */
export interface BreakerGateway {
  buildAttemptContext(
    attempt: number,
    signal: AbortSignal | undefined,
    state: MiddlewareStateBag,
  ): AttemptContext;
  buildCallContext(
    attempt: number,
    signal: AbortSignal | undefined,
    state: MiddlewareStateBag,
  ): CircuitBreakerCallContext;
  /** No-op if no breaker was configured. */
  recordSuccess(attempt: number, signal: AbortSignal | undefined, state: MiddlewareStateBag): void;
  /** No-op if no breaker was configured or it has no `releaseTrial`. Gives back a half-open trial when the call ended without recording an outcome. */
  releaseTrial(attempt: number, signal: AbortSignal | undefined, state: MiddlewareStateBag): void;
  /** No-op if no breaker was configured. `code`, when present, is forwarded to the breaker for future attribution use. */
  recordFailure(
    attempt: number,
    signal: AbortSignal | undefined,
    state: MiddlewareStateBag,
    code?: LLMErrorCode,
  ): void;
}

export function createBreakerGateway(options: BreakerGatewayOptions): BreakerGateway {
  const {
    breaker,
    claims,
    logger,
    requestId,
    model,
    providerName,
    isFallback,
    supportsJsonObjectMode,
    middlewareNames,
    adapter,
  } = options;

  function buildAttemptContext(
    attempt: number,
    signal: AbortSignal | undefined,
    state: MiddlewareStateBag,
  ): AttemptContext {
    return {
      stage: 'attempt',
      requestId,
      requestedProvider: providerName,
      adapter,
      requestedModel: model,
      isFallbackAttempt: isFallback,
      attempt: attempt + 1,
      capabilities: { supportsJsonObjectMode },
      signal,
      ...chainFields(signal),
      state,
      own: {},
      emit: noopEmit,
      context: callScopeFor(state)?.context,
      ...callFactsFor(state),
      ...middlewareNames,
    };
  }

  function buildCallContext(
    attempt: number,
    signal: AbortSignal | undefined,
    state: MiddlewareStateBag,
  ): CircuitBreakerCallContext {
    return { requestId, state, claim: claims.of(state, signal), signal, attempt: attempt + 1 };
  }

  function settleQuietly(operation: string, result: unknown): void {
    reportRejection(logger, `[VernLLM:${requestId}] circuitBreaker.${operation} rejected`, result);
  }

  return {
    buildAttemptContext,
    buildCallContext,
    recordSuccess(attempt, signal, state) {
      settleQuietly(
        'recordSuccess',
        breaker?.recordSuccess(model, buildCallContext(attempt, signal, state)),
      );
    },
    recordFailure(attempt, signal, state, code) {
      settleQuietly(
        'recordFailure',
        breaker?.recordFailure(model, buildCallContext(attempt, signal, state), code),
      );
    },
    releaseTrial(attempt, signal, state) {
      settleQuietly(
        'releaseTrial',
        breaker?.releaseTrial?.(model, buildCallContext(attempt, signal, state)),
      );
    },
  };
}
