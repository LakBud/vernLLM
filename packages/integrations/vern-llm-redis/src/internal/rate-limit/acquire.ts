import { LLMError, type RateLimitAcquireResult } from 'vern-llm';

import { toRedisError } from '../shared/errors/redisError.utils.js';
import { createGiveUp, queueTimeout, STALL_ALLOWANCE_MS, type GiveUp } from './giveUp.utils.js';
import { sleepOrAbort, waitForWakeOrPoll } from './sleep.utils.js';

import type { Bucket } from './buckets.utils.js';
import type { WaiterRegistry } from './waiterRegistry.utils.js';

/** Cap on one sleep, so a slow rate still reacts to an AIMD grow. */
const MAX_WAKE_DELAY_MS = 5_000;

export type TakeAttempt = { ok: true } | { ok: false; bucket: Bucket; waitMs: number };

/** What `acquire` needs from its adapter. */
export interface AcquirerDeps {
  buckets: Bucket[];
  tokensPerMinute: number | undefined;
  maxQueueMs: number;
  maxQueueSize: number;
  pollIntervalMs: number;
  queueLeaseMs: number;
  fairQueue: boolean;
  hasSubscriber: boolean;
  /** Settles once the wake subscription is live. */
  subscriptionReady?: Promise<void>;
  queueKey: string;
  waiterRegistry: WaiterRegistry;
  /** One op against the shared line. */
  queueOp(
    op: 'peek' | 'enter' | 'check' | 'leave',
    id: string,
  ): Promise<{ isHead: boolean; depth: number; full: boolean }>;
  tryTakeAll(estimatedTokens: number, leaseId: string, giveUp: GiveUp): Promise<TakeAttempt>;
  startHeartbeat(bucket: Bucket, leaseId: string): () => void;
  makeRelease(
    estimatedTokens: number,
    leaseId: string,
    stopHeartbeat: (() => void) | undefined,
  ): RateLimitAcquireResult['release'];
  reportRejection(operation: string, error: unknown): void;
}

/** Builds `acquire`: waits, in the shared line if fair, until every bucket has room. Fails with an LLMError. */
export function createAcquirer(
  deps: AcquirerDeps,
): (estimatedTokens: number, signal?: AbortSignal) => Promise<RateLimitAcquireResult> {
  const { buckets, maxQueueMs, maxQueueSize, pollIntervalMs, fairQueue, queueKey } = deps;

  /** True once the subscription has settled. */
  let subscribed = deps.subscriptionReady === undefined;
  void deps.subscriptionReady?.then(() => {
    subscribed = true;
  });

  /** Longest sleep, so a waiter renews its place well inside `queueLeaseMs`. */
  const maxSleepMs = Math.max(1, Math.floor(deps.queueLeaseMs / 3));

  return async function acquire(estimatedTokens, signal): Promise<RateLimitAcquireResult> {
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
      throw new LLMError(
        `Rate limit acquire called with an invalid estimatedTokens value: ${estimatedTokens}`,
        'invalid_params',
      );
    }

    // tokensPerMinute never grows, so an estimate above it can never fit.
    if (
      deps.tokensPerMinute !== undefined &&
      deps.tokensPerMinute > 0 &&
      estimatedTokens > deps.tokensPerMinute
    ) {
      throw new LLMError(
        `Estimated tokens (${estimatedTokens}) exceed the fixed tokensPerMinute capacity (${deps.tokensPerMinute}); this request can never be satisfied`,
        'rate_limited',
        { code: 'rate_limit_capacity_exceeded' },
      );
    }

    // A release published before subscribing is lost. Wait, bounded by the poll.
    if (!subscribed && deps.subscriptionReady) {
      const limit = maxQueueMs > 0 ? maxQueueMs + STALL_ALLOWANCE_MS : Infinity;
      await Promise.race([
        deps.subscriptionReady,
        sleepOrAbort(Math.min(pollIntervalMs, maxSleepMs, limit), signal),
      ]);
    }

    const startedAt = Date.now();
    const waiterId = globalThis.crypto.randomUUID();
    const call = {
      lastReason: undefined as Bucket['reason'] | undefined,
      inLine: false,
      /** When a bucket, or the line, first had no room. Redis round trips are not a wait. */
      blockedAt: undefined as number | undefined,
    };

    // No Redis reply is waited for past the caller's signal, or long past `maxQueueMs`.
    const deadline = maxQueueMs > 0 ? startedAt + maxQueueMs : undefined;
    const giveUp = createGiveUp(deadline, signal);
    const queueOp = (op: 'peek' | 'check') =>
      giveUp.within(giveUp.timed(deps.queueOp(op, waiterId)));

    /** Gives up the place in line. Best effort: a lapsed lease clears it anyway if this fails. */
    async function leaveLine(): Promise<void> {
      await deps
        .queueOp('leave', waiterId)
        .catch((error: unknown) => deps.reportRejection('queue leave', error));
    }

    /** Joins the shared line, which also counts toward `maxQueueSize`. */
    async function enterLine(): Promise<void> {
      // Set before the reply, which may be lost after Redis granted the place.
      call.inLine = true;
      const entering = giveUp.timed(deps.queueOp('enter', waiterId));

      // A place granted after this call gave up would hold up the line until it lapses. A reply
      // that failed may still have been granted.
      const leaveIfGivenUp = () => {
        if (giveUp.signal.aborted) void leaveLine();
      };
      void entering.then(leaveIfGivenUp, leaveIfGivenUp);

      if ((await giveUp.within(entering)).full) {
        call.inLine = false;
        throw new LLMError('Rate limit queue is full', 'rate_limited', {
          code: 'rate_limit_queue_full',
        });
      }
    }

    try {
      while (true) {
        giveUp.signal.throwIfAborted();

        if (fairQueue) {
          if (!call.inLine) {
            // Join behind anyone already waiting.
            if ((await queueOp('peek')).depth > 0) await enterLine();
          }

          if (call.inLine) {
            const { isHead } = await queueOp('check');

            if (!isHead) {
              call.blockedAt ??= Date.now();
              const wait = Math.min(pollIntervalMs, maxSleepMs);
              if (deps.hasSubscriber) {
                await waitForWakeOrPoll(deps.waiterRegistry, queueKey, wait, giveUp.signal);
              } else {
                await sleepOrAbort(wait, giveUp.signal);
              }

              if (maxQueueMs > 0 && Date.now() - startedAt >= maxQueueMs) {
                throw queueTimeout();
              }
              continue;
            }
          }
        } else if (call.inLine) {
          // In line only to be counted: keep the place from lapsing.
          await queueOp('check');
        }

        // One per attempt, so a late rollback of a failed one can't undo the one that succeeds.
        const leaseId = globalThis.crypto.randomUUID();
        const attempt = await deps.tryTakeAll(estimatedTokens, leaseId, giveUp);
        if (attempt.ok) {
          const concurrency = buckets.find((b) => b.reason === 'concurrency');
          const stopHeartbeat = concurrency ? deps.startHeartbeat(concurrency, leaseId) : undefined;

          const { blockedAt, lastReason } = call;
          return {
            release: deps.makeRelease(estimatedTokens, leaseId, stopHeartbeat),
            waitedMs: blockedAt === undefined ? 0 : Date.now() - blockedAt,
            // A call that only waited behind others saw no bucket, so it names the first one.
            reason: lastReason ?? (blockedAt === undefined ? undefined : buckets[0]?.reason),
          };
        }

        call.lastReason = attempt.bucket.reason;
        call.blockedAt ??= Date.now();

        // Only a waiting call joins the line, and without fairQueue only to be counted.
        if (!call.inLine && (fairQueue || maxQueueSize > 0)) {
          await enterLine();
          // A release may have landed meanwhile: look again.
          if (fairQueue) continue;
        }

        const elapsed = Date.now() - startedAt;
        if (maxQueueMs > 0 && elapsed >= maxQueueMs) {
          throw queueTimeout();
        }

        // Also capped by the remaining maxQueueMs, so a timeout is caught promptly.
        const remainingBudget = maxQueueMs > 0 ? maxQueueMs - elapsed : Infinity;

        if (attempt.waitMs >= 0) {
          // Per minute buckets refill on a schedule: sleep exactly that long.
          const delay = Math.min(
            Math.max(1, Math.ceil(attempt.waitMs)),
            MAX_WAKE_DELAY_MS,
            maxSleepMs,
            Math.max(1, remainingBudget),
          );
          await sleepOrAbort(delay, giveUp.signal);
        } else if (deps.hasSubscriber) {
          // Concurrency only frees on a release: wake on it, or the poll.
          await waitForWakeOrPoll(
            deps.waiterRegistry,
            attempt.bucket.key,
            Math.min(pollIntervalMs, maxSleepMs),
            giveUp.signal,
          );
        } else {
          await sleepOrAbort(
            Math.min(pollIntervalMs, maxSleepMs, Math.max(1, remainingBudget)),
            giveUp.signal,
          );
        }
      }
    } catch (error) {
      // Once the caller gave up, that is the answer, whatever the cut short wait threw.
      throw giveUp.signal.reason ?? toRedisError('acquire', error);
    } finally {
      // Sent even after giving up, but only waited for while the caller still is.
      if (call.inLine) await giveUp.within(giveUp.timed(leaveLine())).catch(() => {});
      giveUp.done();
    }
  };
}
