import { CacheOrchestrator } from './internal/cache/cacheOrchestrator.js';
import { readCacheScope } from './internal/cache/utils/cacheScope.utils.js';
import { CallExecutor } from './internal/execution/callExecutor.js';
import { type LogicalCallDependencies } from './internal/execution/logicalCall.js';
import { runReservedLogicalCall } from './internal/execution/reservedLogicalCall.js';
import { runOperation, type RunOperationDependencies } from './internal/execution/runOperation.js';
import {
  declaredTargets,
  narrowTargets,
  type ResolvedTarget,
  assertTargetsCanServe,
} from './internal/execution/targetOrder.js';
import { combineSignals, setupCallSignal } from './internal/execution/utils/callSignal.utils.js';
import {
  contentGate,
  contentOf,
  noteContent,
} from './internal/execution/utils/contentArrival.utils.js';
import {
  setupDeadline,
  stampAbort,
  stampStreamAbort,
} from './internal/execution/utils/deadline.utils.js';
import {
  createCallScope,
  type CallScopeDependencies,
} from './internal/execution/utils/middleware/customEvent.utils.js';
import { DEFAULT_MIDDLEWARE_TIMEOUT_MS } from './internal/execution/utils/middleware/middleware.utils.js';
import { withOwnHistory } from './internal/execution/utils/request/requestShape.utils.js';
import { buildExecutors } from './internal/executorFactory.js';
import { buildMiddlewarePipeline } from './internal/resolveMiddlewareOrder.js';
import { buildCache } from './internal/utils/cache/cacheAdapter.utils.js';
import {
  createCallFacts,
  prepareCallContext,
  registerCallScope,
  validateStateEntries,
} from './internal/utils/callScope.utils.js';
import { markChain } from './internal/utils/chain.utils.js';
import {
  makeEventReporter,
  resolveExecutor,
  warnIfModelUnsupported,
} from './internal/utils/circuit-breaker/circuitBreaker.utils.js';
import { createSafeLogger, logError, NoopLogger } from './internal/utils/logger.utils.js';
import { validateTimeoutMs } from './internal/utils/validate.utils.js';
import { ConsoleLogger, type Logger } from './logger.js';
import {
  LLMError,
  defaultFallbackOn,
  type CachedCallParams,
  type CachedSchemaCallParams,
  type CachedStreamSchemaCallParams,
  type SchemaCallParams,
  type StreamSchemaCallParams,
  type CachedStreamCallParams,
  type CachedStreamConditionalToolCallParams,
  type CachedStreamConditionalStringToolCallParams,
  type CachedStreamToolCallParams,
  type CachedConditionalToolCallParams,
  type CachedConditionalStringToolCallParams,
  type CachedToolCallParams,
  type CachedJsonModeDisabledCallParams,
  type CachedJsonModeEnabledCallParams,
  type CallMeta,
  type CallParams,
  type CallWithToolsResult,
  type ConditionalToolCallParams,
  type ConditionalStringToolCallParams,
  type ContentResult,
  type FallbackTarget,
  type JsonModeDisabledCallParams,
  type JsonModeEnabledCallParams,
  type JsonValue,
  type LLMErrorCode,
  type StreamCallResult,
  type StreamConditionalStringToolCallParams,
  type StreamEnabledCallParams,
  type StreamJsonModeDisabledCallParams,
  type StreamJsonModeEnabledCallParams,
  type CachedStreamJsonModeDisabledCallParams,
  type CachedStreamJsonModeEnabledCallParams,
  type TargetCircuitState,
  type CircuitTarget,
  type ToolDefinition,
  type ToolEnabledCallParams,
  type ToolsDisabledCallParams,
  type VernLLMOptions,
} from './types/index.js';
import { createMiddlewareStateBag, type MiddlewareStateBag } from './types/middleware.js';

import type { CircuitState } from './circuitBreaker.js';
import type {
  InternalCacheParams,
  MetaHolder,
  SharedCallProbe,
} from './internal/cache/utils/cache.utils.js';
import type { RateLimitState } from './rateLimit.js';
import type { RetryBudgetSnapshot } from './retryBudget.js';

/**
 * The LLM call framework: retries, timeouts, circuit breaking, fallback, rate limiting, caching and
 * middleware around any provider adapter.
 */
export class VernLLM {
  private readonly logger: Logger;

  /** One per target: index 0 is the primary, then each fallback in declared order. */
  private readonly executors: CallExecutor[];

  /** Owns cache reads, writes and in-flight coalescing for `cachedCall()`. */
  private readonly cacheOrchestrator: CacheOrchestrator;

  /** Every target in declared order, the pool `targets` selects from. */
  private readonly declaredTargets: readonly ResolvedTarget[];

  /** Everything but `targets`, which each call sets for its own order. */
  private readonly logicalCallDependencies: Omit<LogicalCallDependencies, 'targets'>;
  private readonly runOperationDependencies: RunOperationDependencies;

  /** What each call's scope needs to deliver a `ctx.emit` event. */
  private readonly callScopeDependencies: CallScopeDependencies;

  /**
   * Marks `cachedCall()`'s inner call params with its state bag, so the inner
   * `runOperation` skips `wrap` and reuses that bag. Keyed by object identity,
   * since concurrent `cachedCall()`s can share an explicit `requestId`.
   */
  private readonly cachedCallInnerParams = new WeakMap<CallParams<unknown>, MiddlewareStateBag>();

  /** @param options Client, model and tunables. See `VernLLMOptions` for each default. */
  constructor(options: VernLLMOptions) {
    this.logger = createSafeLogger(
      options.logger === 'silent'
        ? new NoopLogger()
        : (options.logger ?? new ConsoleLogger(options.debug ?? false)),
    );

    const providerName = options.name ?? 'primary';

    this.cacheOrchestrator = new CacheOrchestrator(buildCache(options.cache), this.logger);

    const reportEvent = makeEventReporter(options.onEvent, this.logger);
    const pipeline = buildMiddlewarePipeline(options.middleware ?? [], this.logger);
    const middlewareTimeoutMs = options.middlewareTimeoutMs ?? DEFAULT_MIDDLEWARE_TIMEOUT_MS;
    validateTimeoutMs(middlewareTimeoutMs, 'middlewareTimeoutMs');

    // The primary target's shared knobs, resolved once here rather than
    // inline in the retry-tunable default below, since fallback targets
    // that omit a field inherit this resolved value, not the raw
    // (possibly-undefined) option.
    const primaryDefaultTemperature =
      options.defaultTemperature === undefined ? 0.2 : options.defaultTemperature;
    const primaryDefaultReasoningEffort = options.defaultReasoningEffort;
    const primaryDefaultBudgetTokens = options.defaultBudgetTokens;

    // The primary, shaped as a `FallbackTarget` so it goes through the same build loop. Fallback
    // targets never inherit its breaker or limiter.
    const primaryTarget: FallbackTarget = {
      client: options.client,
      model: options.model,
      name: providerName,
      maxRetries: options.maxRetries,
      timeoutMs: options.timeoutMs,
      chunkIdleTimeoutMs: options.chunkIdleTimeoutMs,
      readerStallTimeoutMs: options.readerStallTimeoutMs,
      baseDelayMs: options.baseDelayMs,
      maxRetryAfterMs: options.maxRetryAfterMs,
      defaultMaxTokens: options.defaultMaxTokens,
      defaultTemperature: primaryDefaultTemperature,
      defaultReasoningEffort: primaryDefaultReasoningEffort,
      defaultBudgetTokens: primaryDefaultBudgetTokens,
      nonRetryableStatus: options.nonRetryableStatus,
      circuitBreaker: options.circuitBreaker,
      rateLimit: options.rateLimit,
      retryBudget: options.retryBudget,
      detectSoftFailure: options.detectSoftFailure,
    };

    const declaredFallbacks: FallbackTarget[] = Array.isArray(options.fallback)
      ? options.fallback
      : options.fallback
        ? [options.fallback]
        : [];

    this.executors = buildExecutors(primaryTarget, declaredFallbacks, {
      providerName,
      primaryDefaultTemperature,
      primaryDefaultReasoningEffort,
      primaryDefaultBudgetTokens,
      maxRetries: options.maxRetries,
      timeoutMs: options.timeoutMs,
      chunkIdleTimeoutMs: options.chunkIdleTimeoutMs,
      readerStallTimeoutMs: options.readerStallTimeoutMs,
      baseDelayMs: options.baseDelayMs,
      maxRetryAfterMs: options.maxRetryAfterMs,
      defaultMaxTokens: options.defaultMaxTokens,
      nonRetryableStatus: options.nonRetryableStatus,
      parseJson: options.parseJson,
      redact: options.redact,
      onUsage: options.onUsage,
      onUsageFailure: options.onUsageFailure,
      onEvent: options.onEvent,
      logger: this.logger,
      middleware: pipeline.transformOrder,
      dispatchOrder: pipeline.wrapOrder,
      middlewareTimeoutMs,
      detectSoftFailure: options.detectSoftFailure,
    });

    this.declaredTargets = declaredTargets(this.executors);

    this.logicalCallDependencies = {
      fallbackOn: options.fallbackOn ?? defaultFallbackOn,
      reportEvent,
      middleware: pipeline.transformOrder,
      middlewareTimeoutMs,
      logger: this.logger,
    };
    this.callScopeDependencies = {
      reportEvent,
      middleware: pipeline.transformOrder,
      middlewareTimeoutMs,
      logger: this.logger,
    };
    this.runOperationDependencies = {
      pipeline,
      primaryExecutor: this.executors[0]!,
      targets: this.declaredTargets,
      middlewareTimeoutMs,
      logger: this.logger,
      reportEvent,
    };
  }

  /**
   * Makes one logical call, with retries, fallback and the breaker applied. Rejects with a
   * normalized `LLMError`. See the Tool Calling and Streaming docs for the return shapes.
   *
   * @param params Content plus per call overrides. See `CallParams`.
   * @returns The parsed response, a `CallWithToolsResult<T>` with `tools`, or a `StreamCallResult`
   * with `stream: true`.
   */
  async call<T = unknown, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: StreamEnabledCallParams<T, Tools> & ToolsDisabledCallParams<T, Tools>,
  ): Promise<StreamCallResult<ContentResult<T>>>;

  async call<T = unknown, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: StreamEnabledCallParams<T, Tools> & ToolEnabledCallParams<T, Tools>,
  ): Promise<StreamCallResult<CallWithToolsResult<T, Tools>>>;

  async call<const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: StreamConditionalStringToolCallParams<Tools>,
  ): Promise<StreamCallResult<string | CallWithToolsResult<string, Tools>>>;

  async call<T = unknown, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: StreamEnabledCallParams<T, Tools> & ConditionalToolCallParams<T, Tools>,
  ): Promise<StreamCallResult<T | CallWithToolsResult<T, Tools>>>;

  async call(params: StreamJsonModeDisabledCallParams): Promise<StreamCallResult<string>>;

  async call(params: StreamJsonModeEnabledCallParams): Promise<StreamCallResult<JsonValue>>;

  async call<T = unknown>(params: StreamSchemaCallParams<T>): Promise<StreamCallResult<T>>;

  // Whether JSON was asked for is only known at runtime, so the result may be text.
  async call<T = unknown>(
    params: StreamEnabledCallParams<T>,
  ): Promise<StreamCallResult<T | string>>;

  async call<T = unknown, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: ToolsDisabledCallParams<T, Tools>,
  ): Promise<ContentResult<T>>;

  async call<T = unknown, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: ToolEnabledCallParams<T, Tools>,
  ): Promise<CallWithToolsResult<T, Tools>>;

  async call<const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: ConditionalStringToolCallParams<Tools> & { stream?: false },
  ): Promise<string | CallWithToolsResult<string, Tools>>;

  async call<T = unknown, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: ConditionalToolCallParams<T, Tools>,
  ): Promise<T | CallWithToolsResult<T, Tools>>;

  async call(params: JsonModeDisabledCallParams & { stream?: false }): Promise<string>;

  // `stream` is only known at runtime, so the result is either one.
  async call(
    params: JsonModeDisabledCallParams & { stream?: boolean },
  ): Promise<string | StreamCallResult<string>>;

  async call(params: JsonModeEnabledCallParams): Promise<JsonValue>;

  async call<T = unknown>(params: SchemaCallParams<T>): Promise<T>;

  async call<T = unknown>(params: CallParams<T>): Promise<T | string>;

  async call<T = unknown>(
    params: CallParams<T>,
  ): Promise<T | CallWithToolsResult<T> | StreamCallResult<T | CallWithToolsResult<T>>> {
    if (params.signal?.aborted) {
      throw stampAbort(new LLMError('LLM request aborted', 'aborted'), params.signal);
    }

    const requestId = params.requestId ?? globalThis.crypto.randomUUID();

    // Read from the original `params` object, before any clone drops the marker.
    const cachedCallState = this.cachedCallInnerParams.get(params);
    const isCachedCallInner = cachedCallState !== undefined;

    // Validated before any timer or hook exists. The inner call of `cachedCall` skips it, since
    // `cachedCall` already validated the same `context` and registered the scope.
    const callContext = isCachedCallInner ? undefined : prepareCallContext(params.context);
    const stateEntries = isCachedCallInner ? undefined : validateStateEntries(params.state);
    const targets = this.resolveTargets(params.targets);

    const {
      params: effectiveParams,
      signal: effectiveSignal,
      breakController,
      dispose,
    } = setupCallSignal(withOwnHistory(params), !isCachedCallInner);

    // One bag per logical call, shared by `wrap` and `transform` on every target.
    const middlewareState = cachedCallState ?? createMiddlewareStateBag(stateEntries);
    registerCallScope(
      middlewareState,
      createCallScope(this.callScopeDependencies, callContext, createCallFacts(params)),
    );

    // Set for a returned stream that may still be waiting for content.
    let content: Promise<void> | undefined;

    try {
      // `wrap` also spans the sole target breaker check, so a circuit open
      // rejection is visible to it.
      const wrapped = await runOperation(
        this.runOperationDependencies,
        effectiveParams,
        requestId,
        middlewareState,
        targets,
        (chosen, chain) =>
          runReservedLogicalCall(
            { ...this.logicalCallDependencies, targets: chosen },
            chain.params,
            {
              requestId,
              middlewareState,
              breakController,
              onRefundError: (logMessage, error) => logError(this.logger, logMessage, error),
            },
          ),
        isCachedCallInner,
      );

      if (params.stream) content = contentOf(wrapped.meta, wrapped.value);

      return wrapped.value as
        | T
        | CallWithToolsResult<T>
        | StreamCallResult<T | CallWithToolsResult<T>>;
    } catch (error) {
      throw stampAbort(error, effectiveSignal);
    } finally {
      // Until the call returns the deadline runs as is. A returned stream keeps it until the chain
      // it came from has content, and no other chain has a say.
      if (content) void content.then(dispose);
      else dispose();
    }
  }

  /**
   * The order a call starts with: `requested` by name, or every target as declared. Throws before
   * any timer or hook exists, so an invalid order never starts a call.
   */
  private resolveTargets(requested: readonly string[] | undefined): ResolvedTarget[] {
    return narrowTargets(this.declaredTargets, this.declaredTargets, requested);
  }

  /** Kept on `VernLLM` since tests drive the caching core directly through it. */
  private runCached<T>(params: InternalCacheParams<T>) {
    return this.cacheOrchestrator.runCached(params);
  }

  /**
   * Removes a cached response when the adapter supports deletion. Invalidation is up to the app.
   *
   * @param key The raw cache key, resolved through the adapter's `resolveKey` first.
   */
  async deleteCache(key: string): Promise<void> {
    await this.cacheOrchestrator.deleteCache(key);
  }

  /**
   * `call()` with caching. Concurrent misses for one `cacheKey` share a single in-flight call.
   * Works with `stream` and `tools`; with tools the whole result is cached, tool call decisions
   * included. A caller's own abort or deadline only ends its wait; the shared request is aborted
   * once every caller has left.
   *
   * @param params Cache settings plus `call`, the `CallParams` for the underlying call.
   * @returns The cached value on a hit, or the fresh result on a miss.
   */
  async cachedCall<T, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: CachedStreamToolCallParams<T, Tools>,
  ): Promise<StreamCallResult<CallWithToolsResult<T, Tools>>>;

  async cachedCall<const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: CachedStreamConditionalStringToolCallParams<Tools>,
  ): Promise<StreamCallResult<string | CallWithToolsResult<string, Tools>>>;

  async cachedCall<T, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: CachedStreamConditionalToolCallParams<T, Tools>,
  ): Promise<StreamCallResult<T | CallWithToolsResult<T, Tools>>>;

  async cachedCall(
    params: CachedStreamJsonModeDisabledCallParams,
  ): Promise<StreamCallResult<string>>;

  async cachedCall(
    params: CachedStreamJsonModeEnabledCallParams,
  ): Promise<StreamCallResult<JsonValue>>;

  async cachedCall<T>(params: CachedStreamSchemaCallParams<T>): Promise<StreamCallResult<T>>;

  async cachedCall<T>(params: CachedStreamCallParams<T>): Promise<StreamCallResult<T | string>>;

  async cachedCall<T, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: CachedToolCallParams<T, Tools>,
  ): Promise<CallWithToolsResult<T, Tools>>;

  async cachedCall<const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: CachedConditionalStringToolCallParams<Tools> & { call: { stream?: false } },
  ): Promise<string | CallWithToolsResult<string, Tools>>;

  async cachedCall<T, const Tools extends readonly ToolDefinition[] = ToolDefinition[]>(
    params: CachedConditionalToolCallParams<T, Tools>,
  ): Promise<T | CallWithToolsResult<T, Tools>>;

  async cachedCall(
    params: CachedJsonModeDisabledCallParams & { call: { stream?: false } },
  ): Promise<string>;

  async cachedCall(
    params: CachedJsonModeDisabledCallParams & { call: { stream?: boolean } },
  ): Promise<string | StreamCallResult<string>>;

  async cachedCall(params: CachedJsonModeEnabledCallParams): Promise<JsonValue>;

  async cachedCall<T>(params: CachedSchemaCallParams<T>): Promise<T>;

  async cachedCall<T>(params: CachedCallParams<T>): Promise<T | string>;

  async cachedCall<T>(
    params:
      | CachedCallParams<T>
      | CachedToolCallParams<T>
      | CachedConditionalToolCallParams<T>
      | CachedStreamCallParams<T>
      | CachedStreamToolCallParams<T>
      | CachedStreamConditionalToolCallParams<T>
      | CachedJsonModeDisabledCallParams
      | CachedJsonModeEnabledCallParams
      | CachedStreamJsonModeDisabledCallParams
      | CachedStreamJsonModeEnabledCallParams,
  ): Promise<T | CallWithToolsResult<T> | StreamCallResult<T | CallWithToolsResult<T>>> {
    const { call: callParams, ...cacheParams } = params;
    const restCallParams = withOwnHistory(callParams as CallParams<T>);

    // The per call hooks would be silently dropped, since the cached value
    // may be shared by several callers.
    if (restCallParams.reserveUsage || restCallParams.refundUsage) {
      throw new LLMError(
        '`reserveUsage`/`refundUsage` were set inside `call`, where cachedCall ignores them. Move them ' +
          'to the top level of the cachedCall() params, alongside cacheKey/ttl, instead.',
        'invalid_params',
      );
    }

    const requestId = restCallParams.requestId ?? globalThis.crypto.randomUUID();
    const middlewareState = createMiddlewareStateBag(validateStateEntries(restCallParams.state));
    const scope = createCallScope(
      this.callScopeDependencies,
      prepareCallContext(restCallParams.context),
      createCallFacts(restCallParams),
    );
    registerCallScope(middlewareState, scope);
    // Before the cache is touched, like `context` above.
    const targets = this.resolveTargets(restCallParams.targets);

    // These end only this caller's wait. The shared request has its own signal
    // from the orchestrator, aborted once every participant has left.
    const deadline = setupDeadline(
      restCallParams.deadlineMs,
      combineSignals([cacheParams.signal, restCallParams.signal]),
    );
    const participantSignal = deadline.signal;
    // Cleared here once handed to a stream that may still be waiting for content.
    let deadlineTimer = deadline.timer;
    // Resolved once, for every read, join and write of this call. Without a key, because `resolveKey`
    // failed or this caller ended first, nothing is read or written. The call still reaches middleware.
    const resolvedCacheKey = await this.cacheOrchestrator.resolveCacheKey(
      cacheParams.cacheKey,
      participantSignal,
    );
    // Where the shared call this caller is on writes its meta. A hit is on none, so it reports none.
    let metaHolder: MetaHolder = {};
    const onShared = (holder: MetaHolder) => {
      metaHolder = holder;
    };

    const callerMeta = restCallParams.meta;
    // The meta of every rerun's answer. When the one the core kept is among them, it was written to
    // the caller's already, and the shared call finishing later must not replace it.
    const rerunMetas = new Set<CallMeta | undefined>();
    let metaFromRerun = false;
    const syncCallerMeta = () => {
      if (callerMeta && !metaFromRerun) callerMeta.current = metaHolder.current;
    };

    const participantCacheParams = {
      ...cacheParams,
      cacheKey: resolvedCacheKey ?? cacheParams.cacheKey,
      unresolved: resolvedCacheKey === undefined,
      signal: participantSignal,
    };

    const participantParams = {
      ...restCallParams,
      requestId,
      signal: participantSignal,
    } as CallParams<T>;

    // The inner call runs once for all participants, so it takes the shared
    // signal and no per caller deadline. Marked so its own `runOperation`
    // skips `wrap` and reuses this state bag.
    // Only the caller that runs the call gets to choose its targets: a coalesced follower's are
    // ignored, and `targets` is not part of the cache key. The inner call gets the order `wrap`
    // left, by name, so it resolves to the same targets.
    const callInner = (
      signal: AbortSignal,
      chosen: readonly ResolvedTarget[],
      meta: { current?: CallMeta },
    ) => {
      const { deadlineMs: _deadlineMs, ...sharedParams } = participantParams;
      const innerParams = {
        ...sharedParams,
        targets: chosen.map((target) => target.executor.providerName),
        signal,
        meta,
      };
      this.cachedCallInnerParams.set(innerParams, middlewareState);
      return this.call(innerParams).finally(() => {
        this.cachedCallInnerParams.delete(innerParams);
      });
    };
    const callShared = (
      sharedSignal: AbortSignal,
      chosen: readonly ResolvedTarget[],
      meta: MetaHolder,
    ) => {
      const result = callInner(sharedSignal, chosen, meta).finally(syncCallerMeta);
      // For the streaming callers joined to this one, whose deadlines wait for its content.
      const { resolve } = contentGate(meta);
      void result
        .then(() => contentOf(meta.current))
        .then(
          () => resolve(),
          () => resolve(),
        );

      return result;
    };

    // Its own `join` when the scope cannot be read, so a `requestId` two calls were given won't do.
    const ownJoin = globalThis.crypto.randomUUID();
    const scopeOf = () => readCacheScope(middlewareState, ownJoin);
    const mayStore = () => scopeOf().store;

    let cacheOutcome: 'hit' | 'join' | undefined;
    const onOutcome = (outcome: 'hit' | 'join') => {
      cacheOutcome = outcome;
    };

    try {
      const wrapped = await runOperation(
        this.runOperationDependencies,
        participantParams,
        requestId,
        middlewareState,
        targets,
        async (chosen, chain) => {
          // The inner call checks too, but only after the cache path has reserved usage.
          const assertCanRun = () => assertTargetsCanServe(chosen, participantParams);

          if (chain.number > 0) {
            // A rerun: a fresh call for this caller, never the cache path. Its own meta holder keeps
            // the caller's meta and the shared call's untouched while it runs.
            let freshMeta: MetaHolder = {};
            const freshParams = {
              ...participantCacheParams,
              mayStore,
              signal: chain.params.signal!,
              assertCanRun,
            };
            const value = restCallParams.stream
              ? await this.cacheOrchestrator.runFreshStream({
                  ...freshParams,
                  openStream: (signal, meta) => {
                    freshMeta = meta;
                    return callInner(markChain(signal, chain.number), chosen, meta) as Promise<
                      StreamCallResult<unknown>
                    >;
                  },
                })
              : await this.cacheOrchestrator.runFresh({
                  ...freshParams,
                  fn: (signal, meta) => {
                    freshMeta = meta;
                    return callInner(markChain(signal, chain.number), chosen, meta);
                  },
                });

            rerunMetas.add(freshMeta.current);

            return { value, meta: freshMeta.current };
          }

          // The main chain is the cache path as today. It waits with the chain's signal, so
          // cancelling it ends this caller's wait and leaves the shared call to anyone else on it.
          const waitParams = {
            ...participantCacheParams,
            signal: chain.params.signal ?? participantSignal,
            join: scopeOf().join,
            mayStore,
            assertCanRun,
            onShared,
            onStart: (shared: SharedCallProbe) => {
              scope.sharedCall = shared;
            },
          };

          const value = restCallParams.stream
            ? await this.cacheOrchestrator.runCachedStream(
                {
                  ...waitParams,
                  onOutcome,
                  openStream: (sharedSignal, meta) =>
                    callShared(sharedSignal, chosen, meta) as Promise<StreamCallResult<unknown>>,
                },
                Boolean(restCallParams.tools),
              )
            : await this.runCached({
                ...waitParams,
                onOutcome,
                fn: (sharedSignal, meta) => callShared(sharedSignal, chosen, meta),
              });

          // The shared chain may not have a `meta` yet, so the joined stream is noted here.
          if (cacheOutcome === 'join' && restCallParams.stream) {
            noteContent(value as object, contentGate(metaHolder).promise);
            const holder = metaHolder;
            const sharedMeta = () => holder.current;
            return { value, meta: holder.current, cache: cacheOutcome, sharedMeta };
          }

          return cacheOutcome
            ? { value, meta: metaHolder.current, cache: cacheOutcome }
            : { value, meta: metaHolder.current };
        },
      );

      // Decided from what the core wrote to the caller's meta, not from the returned wrapper.
      metaFromRerun = callerMeta?.current !== undefined && rerunMetas.has(callerMeta.current);

      if (restCallParams.stream) {
        const streamResult = wrapped.value as StreamCallResult<T | CallWithToolsResult<T>>;
        void streamResult.finalResult.then(syncCallerMeta, syncCallerMeta);

        if (deadlineTimer === undefined) return streamResult;

        // As in `call()`. A joined stream has no chain of its own, so it waits on the shared one.
        // A `wrap` may return a rerun's stream instead, which carries no `cache`.
        const content =
          wrapped.cache === 'join'
            ? contentGate(metaHolder).promise
            : contentOf(wrapped.meta, wrapped.value);

        if (content) {
          const timer = deadlineTimer;
          deadlineTimer = undefined;
          const ended = streamResult.finalResult.catch(() => {});
          void Promise.race([content, ended]).then(() => clearTimeout(timer));
        }

        return stampStreamAbort(streamResult, participantSignal) as StreamCallResult<
          T | CallWithToolsResult<T>
        >;
      }

      syncCallerMeta();

      return wrapped.value as T | CallWithToolsResult<T>;
    } catch (error) {
      throw stampAbort(error, participantSignal);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  /**
   * @param target.index Which target to read. Defaults to the primary.
   * @param target.model Which model bucket to read, if the target isolates by model.
   * @returns The breaker state, or `undefined` if that target has no breaker.
   * @throws {RangeError} If `target.index` names no target.
   */
  getCircuitState(target?: CircuitTarget): CircuitState | undefined {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'getCircuitState');
    warnIfModelUnsupported(executor.isolateByModel, target?.model, 'getCircuitState', this.logger);

    return executor.getCircuitState(target?.model ?? executor.model);
  }

  /**
   * @param target.index Which target to read. Defaults to the primary.
   * @param target.model Which model bucket to read, if the target isolates by model.
   * @returns Failure counts by `LLMErrorCode`, `'unknown'` for a missing
   * code, or `undefined` if that target has no breaker.
   * @throws {RangeError} If `target.index` names no target.
   */
  getFailureBreakdown(
    target?: CircuitTarget,
  ): Partial<Record<LLMErrorCode | 'unknown', number>> | undefined {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'getFailureBreakdown');
    warnIfModelUnsupported(
      executor.isolateByModel,
      target?.model,
      'getFailureBreakdown',
      this.logger,
    );

    return executor.getFailureBreakdown(target?.model ?? executor.model);
  }

  /**
   * @param target.index Which target to read. Defaults to the primary.
   * @returns The retry traffic and ratio in the trailing window, or `undefined` without a budget.
   * Budgets are per target, not per model.
   * @throws {RangeError} If `target.index` names no target.
   */
  getRetryBudgetState(target?: Pick<CircuitTarget, 'index'>): RetryBudgetSnapshot | undefined {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'getRetryBudgetState');
    return executor.getRetryBudgetState();
  }

  /**
   * @param target.index Which target to read. Defaults to the primary.
   * @returns Current rate limit levels, or `undefined` without a limiter. Limiters are per target,
   * not per model.
   * @throws {RangeError} If `target.index` names no target.
   */
  getRateLimitState(target?: Pick<CircuitTarget, 'index'>): RateLimitState | undefined {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'getRateLimitState');
    return executor.getRateLimitState();
  }

  /**
   * @param model Which model bucket to read, for targets that isolate by model.
   * @returns Every target's state, in chain order.
   */
  getCircuitStates(model?: string): TargetCircuitState[] {
    return this.executors.map((executor, index) => ({
      provider: executor.providerName,
      index,
      model: executor.model,
      isFallback: index > 0,
      isolateByModel: executor.isolateByModel,
      state: executor.getCircuitState(model ?? executor.model),
    }));
  }

  /**
   * The live counterpart of `getRateLimitState`, asking the limiter for its current levels.
   *
   * @param target.index Which target to read. Defaults to the primary.
   * @returns This target's live rate limit levels, or `undefined` if that target has no limiter
   * configured.
   * @throws {RangeError} If `target.index` names no target.
   */
  async readRateLimitState(
    target?: Pick<CircuitTarget, 'index'>,
  ): Promise<RateLimitState | undefined> {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'readRateLimitState');
    return executor.readRateLimitState();
  }

  /**
   * The live counterpart of `getCircuitStates`, asking each breaker for its current state.
   *
   * @param model Which model bucket to read, for targets that isolate by model.
   * @returns Every target's state, in chain order.
   */
  async readCircuitStates(model?: string): Promise<TargetCircuitState[]> {
    return Promise.all(
      this.executors.map(async (executor, index) => ({
        provider: executor.providerName,
        index,
        model: executor.model,
        isFallback: index > 0,
        isolateByModel: executor.isolateByModel,
        state: await executor.readCircuitState(model ?? executor.model),
      })),
    );
  }

  /**
   * The live counterpart of `getRetryBudgetState`, asking the budget for its current window.
   *
   * @param target.index Which target to read. Defaults to the primary.
   * @returns This target's live retry traffic and ratio, or `undefined` without a budget.
   * @throws {RangeError} If `target.index` names no target.
   */
  async readRetryBudgetState(
    target?: Pick<CircuitTarget, 'index'>,
  ): Promise<RetryBudgetSnapshot | undefined> {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'readRetryBudgetState');
    return executor.readRetryBudgetState();
  }

  /**
   * Manually opens a target's breaker, e.g. to pull a provider out of
   * rotation ahead of known maintenance instead of waiting for it to fail.
   *
   * @param target.index Which target to open. Defaults to the primary.
   * @param target.model Which model bucket to open, if the target isolates by model.
   * @throws {RangeError} If `target.index` names no target.
   */
  openCircuit(target?: CircuitTarget): void {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'openCircuit');
    warnIfModelUnsupported(executor.isolateByModel, target?.model, 'openCircuit', this.logger);
    // No logical call behind a manual invocation, so mint a fresh one.
    executor.openCircuit(target?.model ?? executor.model, {
      requestId: globalThis.crypto.randomUUID(),
      state: createMiddlewareStateBag(),
    });
  }

  /**
   * Manually closes a target's breaker, e.g. once a provider is confirmed
   * healthy again without waiting out the cooldown.
   *
   * @param target.index Which target to close. Defaults to the primary.
   * @param target.model Which model bucket to close, if the target isolates by model.
   * @throws {RangeError} If `target.index` names no target.
   */
  closeCircuit(target?: CircuitTarget): void {
    const executor = resolveExecutor(this.executors, target?.index ?? 0, 'closeCircuit');
    warnIfModelUnsupported(executor.isolateByModel, target?.model, 'closeCircuit', this.logger);
    // See `openCircuit`.
    executor.closeCircuit(target?.model ?? executor.model, {
      requestId: globalThis.crypto.randomUUID(),
      state: createMiddlewareStateBag(),
    });
  }
}
