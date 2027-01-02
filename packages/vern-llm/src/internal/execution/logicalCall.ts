import { LLMError } from '../../types/errors.js';
import { defaultFallbackOn, FallbackExhaustedError } from '../../types/fallback.js';
import { callFactsFor, callScopeFor, noopEmit } from '../utils/callScope.utils.js';
import { chainFields } from '../utils/chain.utils.js';
import { createDeferred } from '../utils/deferred.utils.js';
import { middlewareContextNames } from '../utils/middlewareLabels.utils.js';
import { describeTargets, type ResolvedTarget } from './targetOrder.js';
import { noteContent } from './utils/contentArrival.utils.js';
import { stampDeadlineCode } from './utils/deadline.utils.js';
import { normalizeError } from './utils/errors.utils.js';
import { emitEvent } from './utils/middleware/middleware.utils.js';

import type { Logger } from '../../logger.js';
import type {
  AttemptContext,
  CallParams,
  CallMeta,
  CallResult,
  CallWithToolsResult,
  FallbackAttempt,
  FallbackOn,
  FallbackOnContext,
  FinishReason,
  MiddlewareStateBag,
  StreamChunk,
  TargetInfo,
  VernLLMEvent,
  VernLLMMiddleware,
} from '../../types/index.js';
import type { CallExecutor } from './callExecutor.js';

/** What the logical call functions need from `VernLLM`, so they can live outside the class. */
export interface LogicalCallDependencies {
  /**
   * The targets this call may try, in the order to try them. Every target as declared, unless the
   * call's `targets` or a `wrap` narrowed or reordered it. Set per call.
   */
  targets: readonly ResolvedTarget[];
  /** Decides whether a failed target is followed by the next one or the chain stops. See `VernLLMOptions['fallbackOn']`. */
  fallbackOn: FallbackOn;
  /** Reports a `'fallback'` event when the chain moves to the next target. */
  reportEvent: (event: VernLLMEvent) => void;
  /** See `VernLLMOptions.middleware`. Already in `transform`/`onEvent` order: `priority`, with `runsAfter`/`runsBefore` resolved first. */
  middleware: VernLLMMiddleware[];
  /** See `VernLLMOptions.middlewareTimeoutMs`. */
  middlewareTimeoutMs: number;
  logger: Logger;
}

/**
 * The chain's outcome: the winning result, which target answered, its declared index and its
 * position in the order tried, and how many attempts that target made.
 */
export interface FallbackChainOutcome<TResult> {
  result: TResult;
  executor: CallExecutor;
  /** Declared index, see `ResolvedTarget`. */
  index: number;
  /** Position in the order tried, 0 based. */
  position: number;
  attemptCount: number;
  /** The model the winning target actually ran, see `modelForTarget`. */
  model: string;
}

/**
 * The per call `model` override for this target, or `undefined` to use its own. The override names
 * a model on the primary's provider, so a fallback on another provider can only fail with it.
 */
export function modelForTarget(
  params: Pick<CallParams<unknown>, 'model'>,
  targetIndex: number,
): string | undefined {
  return targetIndex === 0 ? params.model : undefined;
}

/** `params` as the target at `targetIndex` should see it, see `modelForTarget`. */
export function paramsForTarget<P extends Pick<CallParams<unknown>, 'model'>>(
  params: P,
  targetIndex: number,
): P {
  if (targetIndex === 0 || params.model === undefined) return params;
  return { ...params, model: undefined };
}

/**
 * Tries each of `dependencies.targets` in order until one succeeds. `skipBreakerCheckForFirst` is
 * set when `call()` already checked the sole target, since checking again would see its own
 * claimed trial. Throws the lone failure when one target was tried, else `FallbackExhaustedError`
 * with every attempt. Events and attempts keep declared indices, whatever the order.
 */
export async function runFallbackChain<R>(
  dependencies: LogicalCallDependencies,
  params: Pick<CallParams<unknown>, 'model' | 'signal'>,
  requestId: string,
  middlewareState: MiddlewareStateBag,
  attempt: (
    executor: CallExecutor,
    onAttempt: () => void,
    targetIndex: number,
    position: number,
  ) => Promise<R>,
  skipBreakerCheckForFirst = false,
): Promise<FallbackChainOutcome<R>> {
  const fallbackAttempts: FallbackAttempt[] = [];
  // Connection failures left unrecorded until the chain knows whether the machine was offline.
  const deferred: Array<{
    executor: CallExecutor;
    model: string | undefined;
    attempt: number;
    neverConnected: boolean;
  }> = [];
  let offline = false;

  const { targets } = dependencies;

  try {
    for (let position = 0; position < targets.length; position++) {
      const { executor, index: targetIndex } = targets[position]!;
      const targetModel = modelForTarget(params, targetIndex);
      const startedAt = Date.now();
      let attemptCount = 0;

      try {
        // Claiming a half-open trial is a side effect, so a target already checked by `call()` isn't
        // checked twice.
        if (!(position === 0 && skipBreakerCheckForFirst)) {
          const checking = executor.assertBreakerClosed(targetModel, {
            requestId,
            state: middlewareState,
            signal: params.signal,
          });
          // Only a breaker with a `prepare` hands back something to wait for.
          if (checking) await checking;
        }

        const result = await attempt(
          executor,
          () => {
            attemptCount += 1;
          },
          targetIndex,
          position,
        );
        return {
          result,
          executor,
          index: targetIndex,
          position,
          attemptCount,
          model: targetModel ?? executor.model,
        };
      } catch (error) {
        const normalizedError = normalizeError(error, params.signal);

        const deferredFailure = executor.takeDeferredFailure(middlewareState, params.signal);

        if (deferredFailure) {
          deferred.push({
            executor,
            model: targetModel,
            attempt: attemptCount,
            // An abort leaves open whether the provider could be reached.
            neverConnected: deferredFailure.neverConnected && normalizedError.type !== 'aborted',
          });
        } else {
          // Whatever ended this target, a half-open trial it claimed and never
          // settled must not stay held. Idempotent, so this is also safe when
          // the failure was already recorded against the breaker.
          executor.releaseBreakerTrial(targetModel, {
            requestId,
            state: middlewareState,
            signal: params.signal,
          });
        }

        fallbackAttempts.push({
          index: targetIndex - 1,
          provider: executor.providerName,
          model: targetModel ?? executor.model,
          // `.toSnapshot()`: this target's own `attempts` (from its own
          // retries, already snapshots per `CallExecutor`) come along
          // for free since `toSnapshot()` copies them as-is.
          error: normalizedError.toSnapshot(),
        });

        const isLastTarget = position === targets.length - 1;
        // Always consult fallbackOn, including on the last target, so it
        // sees every failure and callers who log or count from inside it
        // get a complete picture. The chain still stops once the last
        // target fails regardless of what fallbackOn returns: there is
        // no next executor to fall over to.
        const [failed, next] = describeTargets(targets.slice(position, position + 2), (index) =>
          modelForTarget(params, index),
        ) as [TargetInfo, TargetInfo | undefined];
        const policyDecision = decideFallback(dependencies, requestId, normalizedError, {
          isLastTarget,
          failed,
          ...(next ? { next } : {}),
        });
        const decision = isLastTarget ? 'stop' : policyDecision;

        if (decision === 'stop') {
          // A lone target can't tell an outage from one unreachable provider. Judged on the
          // normalized outcome, so an abort or any provider response on a retry rules it out.
          offline =
            targets.length > 1 &&
            deferred.length === targets.length &&
            deferred.every((failure) => failure.neverConnected);

          // A lone target (or a chain that stopped on its first failure)
          // throws its own error, unchanged from pre-fallback behavior. A cancelled call throws
          // `aborted`: the caller ended it, the targets didn't run out. Normalized again, since
          // `fallbackOn` can run long enough, or abort the call itself, after the error was built.
          if (params.signal?.aborted) throw normalizeError(error, params.signal);

          throw fallbackAttempts.length > 1
            ? new FallbackExhaustedError(
                fallbackAttempts,
                offline ? 'network_unavailable' : 'fallback_exhausted',
              )
            : normalizedError;
        }

        reportFallback(dependencies, {
          requestId,
          failed: targets[position]!,
          next: targets[position + 1]!,
          failedModel: targetModel ?? executor.model,
          attempt: attemptCount,
          error: normalizedError,
          elapsedMs: Date.now() - startedAt,
          signal: params.signal,
          middlewareState,
        });
      }
    }

    // Unreachable: the loop above always either returns or throws before
    // running out of targets (the last iteration's `isLastTarget` forces
    // a throw). Kept only to satisfy the return type.
    throw new LLMError('No provider targets configured', 'invalid_params');
  } finally {
    // Offline says nothing about any provider, so its trials go back uncounted.
    for (const { executor, model, attempt } of deferred) {
      const context = { requestId, state: middlewareState, signal: params.signal, attempt };
      if (offline) executor.releaseBreakerTrial(model, context);
      else executor.recordBreakerFailure(model, context, 'connection_failed');
    }
  }
}

/**
 * What `fallbackOn` answers. One that throws, or returns a promise, leaves it to the default
 * policy, so the provider's error is never replaced by the hook's.
 */
function decideFallback(
  { fallbackOn, logger }: LogicalCallDependencies,
  requestId: string,
  error: LLMError,
  context: FallbackOnContext,
): ReturnType<FallbackOn> {
  // The thrown or returned value is never logged, since it can hold secrets.
  const unusable = (problem: string) => {
    logger.warn(`[VernLLM:${requestId}] fallbackOn ${problem}; using defaultFallbackOn`);
    return defaultFallbackOn(error, context);
  };

  try {
    const decision = fallbackOn(error, context);
    const { then } = Object(decision) as { then?: unknown };
    if (typeof then !== 'function') return decision;

    void Promise.resolve(decision).catch(() => {});
    return unusable('returned a promise');
  } catch {
    return unusable('threw');
  }
}

/**
 * Emits the `'fallback'` event for the `failed` target, moving on to `next`. The context describes
 * the failed target, not the next one. Indices are the declared ones.
 */
function reportFallback(
  dependencies: LogicalCallDependencies,
  failure: {
    requestId: string;
    failed: ResolvedTarget;
    next: ResolvedTarget;
    failedModel: string;
    attempt: number;
    error: LLMError;
    elapsedMs: number;
    signal: AbortSignal | undefined;
    middlewareState: MiddlewareStateBag;
  },
): void {
  const { requestId, signal } = failure;
  const { executor, index: targetIndex } = failure.failed;
  const nextExecutor = failure.next.executor;

  const ctx: AttemptContext = {
    stage: 'attempt',
    requestId,
    requestedProvider: executor.providerName,
    adapter: executor.adapter,
    requestedModel: failure.failedModel,
    isFallbackAttempt: targetIndex > 0,
    // Stays 0 when the breaker check threw before any attempt; the field is 1-based.
    attempt: failure.attempt || 1,
    capabilities: { supportsJsonObjectMode: executor.jsonObjectModeSupported },
    signal,
    ...chainFields(signal),
    state: failure.middlewareState,
    own: {},
    emit: noopEmit,
    context: callScopeFor(failure.middlewareState)?.context,
    ...callFactsFor(failure.middlewareState),
    ...middlewareContextNames(dependencies.middleware),
  };

  emitEvent(
    {
      kind: 'fallback',
      requestId,
      from: executor.providerName,
      to: nextExecutor.providerName,
      fromIndex: targetIndex - 1,
      toIndex: failure.next.index - 1,
      error: failure.error,
      elapsedMs: failure.elapsedMs,
    },
    ctx,
    dependencies.reportEvent,
    dependencies.middleware,
    dependencies.middlewareTimeoutMs,
    dependencies.logger,
  );
}

/** The `CallResult.meta` fields for whichever target answered. */
function metaFor(
  executor: CallExecutor,
  index: number,
  position: number,
  attemptCount: number,
  model: string,
  signal: AbortSignal | undefined,
): CallMeta {
  return {
    provider: executor.providerName,
    model,
    // Declared, so they keep meaning "a declared fallback answered" in any order.
    fallbackIndex: index - 1,
    usedFallback: index > 0,
    attempts: attemptCount,
    position,
    ...chainFields(signal),
  };
}

/**
 * Builds `CallResult.meta` from the chain's outcome and writes it to `params.meta.current` when
 * given.
 */
function buildCallResult<R>(
  outcome: FallbackChainOutcome<R>,
  params: Pick<CallParams<unknown>, 'meta' | 'signal'>,
  finishReason?: FinishReason,
): CallResult<R> {
  const meta = metaFor(
    outcome.executor,
    outcome.index,
    outcome.position,
    outcome.attemptCount,
    outcome.model,
    params.signal,
  );
  if (finishReason) meta.finishReason = finishReason;

  // `params` here is the same object `VernLLM.call()` received from the
  // caller, not a clone, so this write is visible on the caller's own
  // `meta` out-parameter too.
  if (params.meta) {
    params.meta.current = meta;
  }

  return { value: outcome.result, meta };
}

/**
 * The fallback chain and retries of one non-streaming call, without `wrap`. Each caller wraps it
 * once, so no value passes through `wrap` twice.
 */
export async function executeLogicalCall<T>(
  dependencies: LogicalCallDependencies,
  params: CallParams<T>,
  requestId: string,
  soleTarget: boolean,
  middlewareState: MiddlewareStateBag,
): Promise<CallResult<T | CallWithToolsResult<T>>> {
  let finishReason: FinishReason | undefined;

  const fallbackChainOutcome = await runFallbackChain(
    dependencies,
    params,
    requestId,
    middlewareState,
    (executor, onAttempt, targetIndex) =>
      executor.run(
        paramsForTarget(params, targetIndex),
        requestId,
        onAttempt,
        middlewareState,
        (reason) => {
          finishReason = reason;
        },
      ),
    soleTarget,
  );

  return buildCallResult(fallbackChainOutcome, params, finishReason);
}

/**
 * Streaming counterpart to `executeLogicalCall`. Resolves when the first stream opens, a ping
 * included, while the chain keeps running behind it until content arrives: a failure before content
 * still retries and falls back, and `chunks` and `finalResult` follow whichever attempt answers.
 * `meta` is updated in place once that target is known.
 */
export async function executeLogicalStreamCall<T>(
  dependencies: LogicalCallDependencies,
  params: CallParams<T>,
  requestId: string,
  soleTarget: boolean,
  middlewareState: MiddlewareStateBag,
): Promise<
  CallResult<{
    chunks: AsyncIterable<StreamChunk>;
    finalResult: Promise<T | CallWithToolsResult<T>>;
  }>
> {
  type Opened = { executor: CallExecutor; index: number; position: number; attempts: number };

  const { promise: opened, resolve: resolveOpened } = createDeferred<Opened>();
  let finishReason: FinishReason | undefined;

  // Resolved at this chain's first content, or when it ends without any.
  const { promise: content, resolve: contentArrived } = createDeferred<void>();

  const running = runFallbackChain(
    dependencies,
    params,
    requestId,
    middlewareState,
    (executor, onAttempt, targetIndex, position) => {
      let attempts = 0;
      return executor.runStream(
        paramsForTarget(params, targetIndex),
        requestId,
        () => {
          attempts += 1;
          onAttempt();
        },
        middlewareState,
        () => resolveOpened({ executor, index: targetIndex, position, attempts }),
        (reason) => {
          finishReason = reason;
        },
        contentArrived,
      );
    },
    soleTarget,
  );

  // Stamped here too, since the stream may already be with the caller when the deadline passes.
  const chain = running.catch((error: unknown) => {
    throw stampDeadlineCode(error, params.signal);
  });

  // Handled through `finalResult` and `chunks` once the stream has opened.
  chain.then(
    () => contentArrived(),
    () => contentArrived(),
  );

  const first = await Promise.race([
    opened.then((value) => ({ kind: 'opened' as const, value })),
    chain.then((value) => ({ kind: 'settled' as const, value })),
  ]);

  if (first.kind === 'settled') return buildCallResult(first.value, params);

  const { executor, index, position, attempts } = first.value;
  const meta = metaFor(
    executor,
    index,
    position,
    attempts,
    modelForTarget(params, index) ?? executor.model,
    params.signal,
  );
  if (params.meta) params.meta.current = meta;
  noteContent(meta, content);

  const finalResult = chain.then(async (outcome) => {
    // Same object the caller already holds, so a reopened stream shows up in it.
    Object.assign(
      meta,
      metaFor(
        outcome.executor,
        outcome.index,
        outcome.position,
        outcome.attemptCount,
        outcome.model,
        params.signal,
      ),
    );
    const value = await outcome.result.finalResult;

    // Known only once the stream has ended, so it is set on that same object.
    if (finishReason) meta.finishReason = finishReason;

    return value;
  });

  // Avoid an unhandled rejection for a caller that only reads `chunks`.
  finalResult.catch(() => {});

  const chunks: AsyncIterable<StreamChunk> = {
    async *[Symbol.asyncIterator]() {
      const outcome = await chain;
      yield* outcome.result.chunks;
    },
  };

  return { value: { chunks, finalResult }, meta };
}
