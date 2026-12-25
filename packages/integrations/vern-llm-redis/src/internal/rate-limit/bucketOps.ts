import { amountFor, keysFor, type Bucket } from './buckets.utils.js';
import { queueTimeout, type GiveUp } from './giveUp.utils.js';
import { createRollbacks } from './rollbacks.utils.js';
import {
  GIVE_LEASE_SCRIPT,
  GIVE_SCRIPT,
  RENEW_LEASE_SCRIPT,
  STATE_SCRIPT,
  TAKE_LEASE_SCRIPT,
  TAKE_SCRIPT,
  UNDO_TAKE_SCRIPT,
  parseStateResult,
  parseTakeResult,
} from './scripts.js';

import type { RedisClient } from '../../types.js';
import type { AdapterLogger } from '../shared/logger.utils.js';
import type { TakeAttempt } from './acquire.js';
import type { Settle, Snapshots } from './snapshots.utils.js';

/** What one attempt has been told it holds, and whether that is already being handed back. */
interface Attempt {
  held: Bucket[];
  undoing: boolean;
  /** The take still waiting for its reply. */
  unanswered?: Bucket;
}

/** One rollback's own copy of its bucket, handed back to `undo` on every retry. */
type Rollback = Bucket & {
  /** Set when another reply may have counted the take, so the bucket is read once it is undone. */
  look?: boolean;
  /** Ends the local change that shows this take as returned. */
  settle?: Settle;
};

/** Every Redis round trip the limiter makes against its buckets. */
export interface BucketOps {
  /** Gives back to a per minute bucket. A negative amount charges it. Resolves to when Redis did. */
  give(bucket: Bucket, amount: number): Promise<number>;
  /** Ends a concurrency lease and wakes waiters. Resolves to when Redis did. */
  giveLease(bucket: Bucket, leaseId: string): Promise<number>;
  renewLease(bucket: Bucket, leaseId: string): Promise<void>;
  /**
   * Takes one call's share from every bucket, or none of them. Also none once `giveUp` aborts, which
   * ends the wait at once. `leaseId` names this attempt alone, since a rollback of it may run late.
   */
  tryTakeAll(estimatedTokens: number, leaseId: string, giveUp: GiveUp): Promise<TakeAttempt>;
  /** Reads one bucket, writing nothing to Redis, and records the reply. */
  read(bucket: Bucket): Promise<{ avail: number; cap: number }>;
  /** Drops rollbacks still being retried. */
  dispose(): void;
}

export function createBucketOps(deps: {
  redis: RedisClient;
  buckets: Bucket[];
  concurrencyLeaseMs: number;
  wakeChannel: string;
  snapshots: Snapshots;
  log: AdapterLogger;
}): BucketOps {
  const { redis, buckets, concurrencyLeaseMs, wakeChannel, snapshots, log } = deps;

  /** Runs `script` on a bucket's keys. Its ceiling bounds go last, where READ_CAP reads them. */
  function run(script: string, bucket: Bucket, ...args: (string | number)[]) {
    const keys = keysFor(bucket);
    return redis.eval(script, keys.length, ...keys, ...args, ...(bucket.bounds ?? []));
  }

  async function give(bucket: Bucket, amount: number): Promise<number> {
    return Number(await run(GIVE_SCRIPT, bucket, bucket.initialCapacity, amount));
  }

  async function giveLease(bucket: Bucket, leaseId: string): Promise<number> {
    return Number(await redis.eval(GIVE_LEASE_SCRIPT, 1, bucket.key, leaseId, wakeChannel));
  }

  const rollbacks = createRollbacks({
    log,
    async undo(bucket: Rollback, leaseId) {
      // Every try after the first looks, since replies since then may count the take.
      const { look } = bucket;
      bucket.look = true;

      const ranAt =
        bucket.rateMode === 'lease'
          ? await giveLease(bucket, leaseId)
          : Number(await run(UNDO_TAKE_SCRIPT, bucket, bucket.initialCapacity, leaseId));
      bucket.settle?.(ranAt);

      // Local arithmetic can't tell what another reply counted. Not awaited, and a failure is
      // ignored, since `getState` is a best effort view.
      if (look) void read(bucket).catch(() => {});
    },
  });

  async function read(bucket: Bucket) {
    const observe = snapshots.sending(bucket);
    const state = parseStateResult(
      await run(STATE_SCRIPT, bucket, bucket.rateMode, bucket.initialCapacity),
    );
    observe(state.avail, state.cap, state.ranAt);
    return state;
  }

  async function rollBack(
    bucket: Bucket,
    leaseId: string,
    look: boolean,
    settle?: Settle,
  ): Promise<void> {
    const rollback: Rollback = { ...bucket, look, settle };
    await rollbacks.run(rollback, leaseId);
    // A first try that failed or went unanswered: later replies show what Redis holds. No effect
    // once a reply has settled it.
    settle?.();
  }

  /** At once rather than in turn, so one that stalls does not hold back the others. */
  async function undoAll(
    taken: Bucket[],
    leaseId: string,
    settles: Map<Bucket, Settle>,
    unanswered?: Bucket,
  ): Promise<void> {
    await Promise.all(
      taken.map((bucket) => rollBack(bucket, leaseId, bucket === unanswered, settles.get(bucket))),
    );
  }

  /** Takes from one bucket and records the reply. */
  async function takeFrom(
    bucket: Bucket,
    estimatedTokens: number,
    leaseId: string,
    attempt: Attempt,
  ) {
    const observe = snapshots.sending(bucket);
    const amount = amountFor(bucket, estimatedTokens);
    const raw =
      bucket.rateMode === 'lease'
        ? redis.eval(
            TAKE_LEASE_SCRIPT,
            1,
            bucket.key,
            bucket.initialCapacity,
            leaseId,
            concurrencyLeaseMs,
          )
        : run(TAKE_SCRIPT, bucket, bucket.initialCapacity, amount, leaseId);

    const result = parseTakeResult(await raw);
    attempt.unanswered = undefined;
    // A grant that lands after the rollback was sent is not held, so it is shown without it.
    const returned = result.ok && attempt.undoing;
    if (result.ok && !returned) attempt.held.push(bucket);
    observe(returned ? result.avail + amount : result.avail, result.cap, result.ranAt);
    return result;
  }

  return {
    give,
    giveLease,

    async renewLease(bucket, leaseId) {
      await redis.eval(RENEW_LEASE_SCRIPT, 1, bucket.key, leaseId, concurrencyLeaseMs);
    },

    async tryTakeAll(estimatedTokens, leaseId, giveUp) {
      const sent: Bucket[] = [];
      const attempt: Attempt = { held: [], undoing: false };

      /** Rolls `taken` back. `getState` stops counting what this attempt held at once. */
      function handBack(taken: Bucket[]): Promise<void> {
        attempt.undoing = true;
        const settles = new Map<Bucket, Settle>();
        for (const bucket of attempt.held.splice(0)) {
          settles.set(bucket, snapshots.adjust(bucket, amountFor(bucket, estimatedTokens)));
        }
        return undoAll(taken, leaseId, settles, attempt.unanswered);
      }

      try {
        for (const bucket of buckets) {
          giveUp.signal.throwIfAborted();
          sent.push(bucket);
          attempt.unanswered = bucket;
          const take = giveUp.timed(takeFrom(bucket, estimatedTokens, leaseId, attempt));

          // The rollback below may reach Redis first when the client resends or reroutes a take, so
          // one that settles after the call gave up is undone again.
          const undoIfGivenUp = () => {
            if (giveUp.signal.aborted) void rollBack(bucket, leaseId, true);
          };
          void take.then(undoIfGivenUp, undoIfGivenUp);

          const result = await giveUp.within(take);
          if (!result.ok) {
            // Redis did say there is no room, so a rollback that stalls is still a queue timeout.
            const undone = handBack(sent.slice(0, -1));
            await giveUp.within(giveUp.timed(undone, queueTimeout));
            return { ok: false, bucket, waitMs: result.waitMs };
          }
        }
        giveUp.signal.throwIfAborted();
      } catch (error) {
        // Every take sent, answered or not: a lost reply says nothing about what Redis did. Not
        // waited for, since the call already has its error.
        void handBack(sent);
        throw error;
      }

      return { ok: true };
    },

    read,

    dispose: rollbacks.stop,
  };
}
