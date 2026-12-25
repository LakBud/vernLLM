import { toRequestSnapshot, type LLMRequestSnapshot } from '../../../../types/errors.js';
import { createMiddlewareStateBag } from '../../../../types/middleware.js';
import {
  applyMiddlewareTransforms,
  emitEvent,
  runDispatch,
  type DispatchHook,
} from '../middleware/middleware.utils.js';
import { withoutReplayMetadata } from '../wire.utils.js';
import { acquireRateLimit } from './rateLimitDispatch.utils.js';

import type { Logger } from '../../../../logger.js';
import type { RateLimiterAdapter } from '../../../../rateLimit.js';
import type {
  CallParams,
  MiddlewareStateBag,
  VernLLMEvent,
  VernLLMMiddleware,
  WireCallRequest,
} from '../../../../types/index.js';
import type { BreakerGateway } from '../../circuitBreakerContext.js';
import type { RequestBuilder } from '../../requestBuilder.js';

/** Receives a snapshot of the built request, just before dispatch. */
export type OnRequest = (snapshot: LLMRequestSnapshot) => void;

/** Everything `prepareAttempt` needs beyond the per-attempt request params. */
export interface PrepareAttemptParams<T> {
  params: CallParams<T>;
  requestId: string;
  attempt: number;
  onRequest: OnRequest | undefined;
  middlewareState: MiddlewareStateBag | undefined;
  gateway: BreakerGateway;
  requestBuilder: RequestBuilder;
  providerName: string;
  limiter: RateLimiterAdapter | undefined;
  middleware: VernLLMMiddleware[];
  /** Every entry with a `dispatch`, outermost first. Filtered per attempt by `enabled`. */
  dispatchHooks: readonly DispatchHook[];
  middlewareTimeoutMs: number;
  logger: Logger;
  reportEvent: (event: VernLLMEvent) => void;
}

/** Everything one dispatched attempt needs before it proceeds, shared by the non-streaming and streaming paths. */
export interface PreparedAttempt {
  request: WireCallRequest;
  model: string;
  useJson: boolean;
  state: MiddlewareStateBag;
  /**
   * Present unless no `limiter` was configured. Must run in a `finally`
   * block so a slot is never leaked on a failed attempt (see `acquireRateLimit`).
   */
  release?: (actualTokens?: number, success?: boolean) => void;
  /**
   * Runs `send`, the provider request, inside this attempt's enabled
   * `dispatch` hooks. Settles with `send`'s own outcome, see `runDispatch`.
   */
  dispatch: (send: () => Promise<void>) => Promise<void>;
}

/**
 * Shared start of both attempt paths: build the request, run `transform`s, snapshot it through
 * `onRequest`, and acquire rate limit capacity.
 */
export async function prepareAttempt<T>(p: PrepareAttemptParams<T>): Promise<PreparedAttempt> {
  const {
    params,
    requestId,
    attempt,
    onRequest,
    middlewareState,
    gateway,
    requestBuilder,
    providerName,
    limiter,
    middleware,
    dispatchHooks,
    middlewareTimeoutMs,
    logger,
    reportEvent,
  } = p;

  const state = middlewareState ?? createMiddlewareStateBag();
  const built = requestBuilder.build(params);
  const { useJson, model } = built;
  const enabledEntries = new Set<VernLLMMiddleware>();

  const request = await applyMiddlewareTransforms({
    request: built.request,
    requestId,
    attempt,
    signal: params.signal,
    state,
    middleware,
    middlewareTimeoutMs,
    logger,
    reportEvent,
    buildContext: (attempt, signal, state) => gateway.buildAttemptContext(attempt, signal, state),
    enabledEntries,
  });

  onRequest?.(
    toRequestSnapshot(providerName, model, withoutReplayMetadata(request), undefined, Date.now()),
  );

  const { release } = await acquireRateLimit(
    limiter,
    request,
    params.signal,
    (waitedMs, reason) => {
      emitEvent(
        {
          kind: 'rate_limited',
          requestId,
          provider: providerName,
          model,
          waitedMs,
          reason,
        },
        gateway.buildAttemptContext(attempt, params.signal, state),
        reportEvent,
        middleware,
        middlewareTimeoutMs,
        logger,
      );
    },
  );

  const hooks = dispatchHooks.filter((hook) => enabledEntries.has(hook.entry));

  const dispatch = (send: () => Promise<void>): Promise<void> => {
    let sent = false;

    return runDispatch({
      request,
      hooks,
      ctx: {
        ...gateway.buildAttemptContext(attempt, params.signal, state),
        requestSent: () => sent,
      },
      // `send` calls the client before it first waits, unless the signal is aborted by now.
      send: () => {
        sent ||= !params.signal?.aborted;
        return send();
      },
      logger,
    });
  };

  return { request, model, useJson, state, release, dispatch };
}
