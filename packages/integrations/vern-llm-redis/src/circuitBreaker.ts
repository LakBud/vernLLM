import {
  CircuitBreaker,
  LLMError,
  type CircuitBreakerAdapter,
  type CircuitBreakerCallContext,
  type CircuitBreakerStateChangeHandler,
  type LLMErrorCode,
} from 'vern-llm';

import { admittedVersion } from './internal/circuit-breaker/calls/admission.utils.js';
import { claimOf, createPermits } from './internal/circuit-breaker/calls/permits.utils.js';
import { createRefresher, needsRefresh } from './internal/circuit-breaker/calls/prepare.utils.js';
import {
  createTransitionRunner,
  type Notify,
} from './internal/circuit-breaker/calls/transport.utils.js';
import { resolveCircuitBreakerOptions } from './internal/circuit-breaker/circuitBreakerOptions.utils.js';
import {
  READ_BUCKETS_SCRIPT,
  parseSnapshotResult,
} from './internal/circuit-breaker/scripts/snapshotScript.js';
import { parseTransitionMessage } from './internal/circuit-breaker/scripts/transitionResult.utils.js';
import { bucketKey, modelFromKey } from './internal/circuit-breaker/state/bucketKey.utils.js';
import {
  createLocalCircuitCache,
  reportedState,
} from './internal/circuit-breaker/state/localCache.utils.js';
import { applyObservation } from './internal/circuit-breaker/state/observe.utils.js';
import { seedFromScan } from './internal/circuit-breaker/state/seed.utils.js';
import { toRedisError } from './internal/shared/errors/redisError.utils.js';
import { createAdapterLogger, type AdapterLoggerOption } from './internal/shared/logger.utils.js';
import { withScriptCache } from './internal/shared/redis/scriptCache.utils.js';
import { attachSubscriber } from './internal/shared/redis/subscriber.utils.js';
import { createHeartbeats } from './internal/shared/timing/heartbeat.utils.js';
import { createPoller } from './internal/shared/timing/poller.utils.js';

import type { RedisClient, RedisSubscriber } from './types.js';

/** Grows the cooldown on each repeat open, with jitter. */
export interface RedisCooldownBackoff {
  /** Growth per repeat open, e.g. 2 doubles it. */
  multiplier: number;
  /** Cap on the cooldown, in ms. Default unbounded. */
  maxMs?: number;
}

/** When failures open the circuit. Same shapes as core's `tripping`. */
export type RedisTrippingOption =
  | { kind: 'consecutive'; threshold: number }
  | { kind: 'rolling'; windowMs: number; minCalls: number; failureRatio: number };

export interface RedisCircuitBreakerOptions {
  /** Consecutive failures before opening, an integer of at least 1. Default 5. */
  threshold?: number;
  /** Time open before a trial, in ms. Default 30000. */
  cooldownMs?: number;
  /** A separate circuit per model. Default false. */
  isolateByModel?: boolean;
  /** Prefix for every key. Default "vernllm:cb". */
  keyPrefix?: string;
  onStateChange?: CircuitBreakerStateChangeHandler;
  /** A dedicated pub/sub connection, so every process hears a change at once. Recommended. */
  subscriber?: RedisSubscriber;
  /** Recheck interval for touched keys without a subscriber, in ms. Default 5000, `0` disables. */
  pollIntervalMs?: number;
  /** Trial calls per half-open cycle, across every process. Default 1. */
  halfOpenProbes?: number;
  /** Share of trials that must succeed to close, in [0, 1]. Default 1. */
  halfOpenSuccessRatio?: number;
  /** Exponential cooldown growth. Core's function form can't run in Redis. */
  cooldownBackoff?: RedisCooldownBackoff;
  /** Consecutive (default) or rolling window. A custom policy can't run in Redis. */
  tripping?: RedisTrippingOption;
  /** How long an unreported trial slot is held before reclaim, in ms. Default 60000. */
  probeLeaseMs?: number;
  /** How long VernLLM waits for `prepare`, and how long a Redis call may take before Redis counts as down, in ms. Default 250. */
  prepareTimeoutMs?: number;
  /** Where background failures go. Defaults to the VernLLM logger. `'silent'` discards them. */
  logger?: AdapterLoggerOption;
}

/** A `CircuitBreakerAdapter` with a `dispose` method. */
export interface RedisCircuitBreakerAdapter extends CircuitBreakerAdapter {
  /** Stops the poll, renewals and subscriber. Call before closing the client. Idempotent. */
  dispose(): void;
}

/** One `assertClosed`'s check. `version`, the one the call was admitted at, stays unset unless it answers. */
interface Admission {
  key: string;
  version?: number;
}

/** A CircuitBreakerAdapter backed by Redis, shared by every process using the same keys. */
export function redisCircuitBreaker(
  client: RedisClient,
  options: RedisCircuitBreakerOptions = {},
): RedisCircuitBreakerAdapter {
  const redis = withScriptCache(client);
  const config = resolveCircuitBreakerOptions(options);
  const { isolateByModel, keyPrefix, channel, pollIntervalMs, probeLeaseMs, prepareTimeoutMs } =
    config;

  const local = createLocalCircuitCache();
  const log = createAdapterLogger('redisCircuitBreaker', options.logger);
  const heartbeats = createHeartbeats();
  const refresher = createRefresher(prepareTimeoutMs);
  const keyFor = (model: string | undefined) => bucketKey(keyPrefix, isolateByModel, model);

  let disposed = false;
  /** Last call per key, so an idle process's poll never wins a slot. */
  const lastDemandAt = new Map<string, number>();
  /** Keys with a slot request from `assertClosed` still in flight. One at a time, so retries can't win extra slots. */
  const grantsInFlight = new Set<string>();

  /** The local breaker, when it decides: only while Redis is unreachable and the last known state is closed. */
  const fallbackFor = (model: string | undefined): CircuitBreaker | undefined =>
    local.get(keyFor(model)).state === 'closed' ? fallback : undefined;

  /** The error `assertClosed` throws for a call the shared state does not admit. */
  const rejection = (model: string | undefined, state: string): LLMError =>
    state === 'half-open'
      ? new LLMError(
          `Circuit half-open, no trial available for ${model ?? 'default'}`,
          'circuit_open',
          {
            code: 'circuit_trial_in_flight',
          },
        )
      : new LLMError(`Circuit open for ${model ?? 'default'}`, 'circuit_open', {
          code: 'circuit_cooling_down',
        });

  // Looked up per report: core may wrap onStateChange after construction.
  const notify: Notify = (change, model, context) => {
    if (change) adapter.onStateChange(change.from, change.to, change.failures, model, context);
  };

  // Core's own breaker, built from the same options on the first Redis call that fails or stalls
  // past `prepareTimeoutMs`, and dropped on the first one that answers. Without it a closed circuit could never open while
  // Redis is down, since only Redis replies move the local copy. Calls keep going to Redis
  // meanwhile, which is how recovery is noticed.
  let fallback: CircuitBreaker | undefined;
  const reachability = {
    up() {
      fallback = undefined;
    },
    down() {
      if (disposed || fallback) return;
      fallback = new CircuitBreaker({
        threshold: options.threshold,
        cooldownMs: options.cooldownMs,
        isolateByModel,
        halfOpenProbes: options.halfOpenProbes,
        halfOpenSuccessRatio: options.halfOpenSuccessRatio,
        cooldownBackoff: options.cooldownBackoff,
        tripping: options.tripping,
        onStateChange: (...change) => adapter.onStateChange(...change),
      });
    },
  };

  const { transition, run } = createTransitionRunner({
    redis,
    config,
    local,
    log,
    notify,
    reachability,
    stallMs: prepareTimeoutMs,
  });

  const permits = createPermits({
    heartbeats,
    probeLeaseMs,
    renew: (model, token) => void run('trial lease renewal', model, 'renew', undefined, { token }),
  });

  const poller = createPoller(
    pollIntervalMs,
    () => {
      const now = Date.now();

      for (const key of [...local.keys()]) {
        const model = modelFromKey(key, keyPrefix, isolateByModel);
        const recentDemand = now - (lastDemandAt.get(key) ?? 0) < pollIntervalMs * 2;

        void transition(model, 'check', { grant: recentDemand })
          .then((change) => notify(change, model, undefined))
          .catch((error: unknown) => log.failure('poll transition', error, key));
      }
    },
    () => disposed,
  );

  void seedFromScan(redis, local, keyPrefix, () => disposed).catch((error: unknown) =>
    log.failure('snapshot', error, keyPrefix),
  );

  const detachSubscriber = options.subscriber
    ? attachSubscriber(options.subscriber, channel, {
        isDisposed: () => disposed,
        onMessage(message) {
          const parsed = parseTransitionMessage(message);
          if (!parsed) return;

          notify(
            applyObservation(local, parsed.key, { ...parsed, timing: parsed }),
            modelFromKey(parsed.key, keyPrefix, isolateByModel),
            undefined,
          );
        },
        onSubscribeError(error) {
          log.failure('subscribe', error, channel);
          poller.start();
        },
      })
    : undefined;

  if (!options.subscriber) poller.start();

  /**
   * What each admitted call's own check established, so its outcome can be told apart from one of a
   * later open. Kept after the outcome, since a caller may record several.
   */
  const admissions = new WeakMap<object, Admission>();

  const check = (
    model: string | undefined,
    context: CircuitBreakerCallContext | undefined,
    grant: boolean,
  ) => {
    const admission: Admission = { key: keyFor(model) };
    const known = local.get(admission.key).version;
    const sentAt = performance.now();
    const sent = run('assertClosed transition', model, 'check', context, {
      grant,
      seen(reply, earlier) {
        const heard = Math.max(known, earlier);
        admission.version = admittedVersion(reply, heard, performance.now() - sentAt);
      },
    });
    return [admission, sent] as const;
  };

  /**
   * Sends a call's outcome in this tick, so Redis gets outcomes and commands in the order they were
   * made. A check that has not answered yet leaves the outcome without a version, and it counts.
   */
  const report = (
    operation: string,
    model: string | undefined,
    outcome: 'success' | 'failure',
    context: CircuitBreakerCallContext | undefined,
    code?: LLMErrorCode,
  ): void => {
    const key = keyFor(model);
    const admission = context && admissions.get(claimOf(context));
    void run(operation, model, outcome, context, {
      token: permits.takeToken(key, context),
      code,
      admitted: admission?.key === key ? admission.version : undefined,
    });
  };

  const adapter: RedisCircuitBreakerAdapter = {
    isolateByModel,

    getState(model) {
      const localBreaker = fallbackFor(model);
      return localBreaker
        ? localBreaker.getState(model)
        : reportedState(local.get(keyFor(model)), config.cooldownMs);
    },

    getFailureBreakdown(model) {
      const localBreaker = fallbackFor(model);
      if (localBreaker) return localBreaker.getFailureBreakdown(model);
      return { ...local.get(keyFor(model)).breakdown } as Partial<
        Record<LLMErrorCode | 'unknown', number>
      >;
    },

    assertClosed(model, context) {
      if (fallback) {
        // Never wins a Redis slot here: the trial, if any, belongs to the local breaker.
        const localBreaker = fallbackFor(model);
        const [admission] = check(model, context, false);
        if (localBreaker) {
          localBreaker.assertClosed(model, context);
          if (context) admissions.set(claimOf(context), admission);
          return;
        }
        // Trial-confirmation exception: a state Redis last reported open or half-open keeps
        // rejecting until a reply lands. A stall is not proof the circuit was lost, and a local
        // breaker that starts closed would admit calls and trials Redis never granted.
        throw rejection(model, local.get(keyFor(model)).state);
      }

      const key = keyFor(model);
      const bucket = local.get(key);
      const priorState = bucket.state;
      lastDemandAt.set(key, Date.now());

      // Spent synchronously, so a concurrent call can't take the same slot.
      let allowed = false;
      if (priorState === 'closed') {
        allowed = true;
      } else if (priorState === 'half-open' && bucket.trialsHeld > 0) {
        bucket.trialsHeld -= 1;
        allowed = true;
        if (context) permits.grant(context, key, model, bucket.trialToken);
      }

      // Only a rejected call may win a slot, and only one request per key at a time.
      const grant = !allowed && !grantsInFlight.has(key);
      if (grant) grantsInFlight.add(key);
      const [admission, sent] = check(model, context, grant);
      // A rejected call keeps what an earlier admission of the same context recorded.
      if (allowed && context) admissions.set(claimOf(context), admission);
      void sent.finally(() => {
        if (grant) grantsInFlight.delete(key);
      });

      if (!allowed) throw rejection(model, priorState);
    },

    recordSuccess(model, context) {
      fallback?.recordSuccess(model, context);
      report('recordSuccess transition', model, 'success', context);
    },

    recordFailure(model, context, code) {
      fallback?.recordFailure(model, context, code);
      report('recordFailure transition', model, 'failure', context, code);
    },

    releaseTrial(model, context) {
      fallback?.releaseTrial(model, context);
      if (!context) return;

      const permit = permits.take(keyFor(model), context);
      if (!permit) return;

      void run('releaseTrial transition', model, 'release', context, { token: permit.token });
    },

    open(model, context) {
      fallback?.open(model, context);
      void run('open transition', model, 'open', context);
    },

    close(model, context) {
      fallback?.close(model, context);
      void run('close transition', model, 'close', context);
    },

    prepareTimeoutMs,

    /** Refreshes the local copy when that could change `assertClosed`. */
    prepare(model) {
      if (disposed) return Promise.resolve();

      const key = keyFor(model);
      lastDemandAt.set(key, Date.now());
      if (!needsRefresh(local, key, probeLeaseMs)) return Promise.resolve();

      return refresher.run(key, async () => {
        try {
          notify(await transition(model, 'check'), model, undefined);
        } catch (error) {
          throw toRedisError('prepare', error);
        }
      });
    },

    async readState(model) {
      const key = keyFor(model);
      let entry: ReturnType<typeof parseSnapshotResult>;
      try {
        entry = parseSnapshotResult(await redis.eval(READ_BUCKETS_SCRIPT, 1, key, '1'));
      } catch (error) {
        reachability.down();
        throw toRedisError('readState', error);
      }
      reachability.up();

      // Unversioned (expired or never versioned): the live read wins.
      const observed = entry ?? { state: 'closed' as const, failures: 0, openedAt: 0, version: 0 };
      notify(applyObservation(local, key, observed, observed.version === 0), model, undefined);
      return reportedState(local.get(key), config.cooldownMs);
    },

    onStateChange: options.onStateChange ?? (() => {}),

    setLogger(logger) {
      log.adopt(logger);
    },

    dispose() {
      disposed = true;
      fallback = undefined;
      log.mute();

      poller.stop();
      heartbeats.stopAll();
      lastDemandAt.clear();
      grantsInFlight.clear();
      refresher.clear();
      detachSubscriber?.();
    },
  };

  return adapter;
}
