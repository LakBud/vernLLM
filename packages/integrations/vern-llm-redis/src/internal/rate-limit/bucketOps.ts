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
import type { Snapshots } from './snapshots.utils.js';

/** Every Redis round trip the limiter makes against its buckets. */
export interface BucketOps {
  /** Gives back to a per minute bucket. A negative amount charges it. */
  give(bucket: Bucket, amount: number): Promise<void>;
  /** Ends a concurrency lease and wakes waiters. */
  giveLease(bucket: Bucket, leaseId: string): Promise<void>;
  renewLease(bucket: Bucket, leaseId: string): Promise<void>;
  /**
   * Takes one call's share from every bucket, or none of them. Also none once `giveUp` aborts, which
   * ends the wait at once. `leaseId` names this attempt alone, since a rollback of it may run late.
   */
  tryTakeAll(estimatedTokens: number, leaseId: string, giveUp: GiveUp): Promise<TakeAttempt>;
  /** Reads one bucket without writing. */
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

  async function give(bucket: Bucket, amount: number): Promise<void> {
    const keys = keysFor(bucket);
    await redis.eval(GIVE_SCRIPT, keys.length, ...keys, bucket.initialCapacity, amount);
  }

  async function giveLease(bucket: Bucket, leaseId: string): Promise<void> {
    await redis.eval(GIVE_LEASE_SCRIPT, 1, bucket.key, leaseId, wakeChannel);
  }

  const rollbacks = createRollbacks({
    log,
    async undo(bucket, leaseId) {
      if (bucket.rateMode === 'lease') return giveLease(bucket, leaseId);

      const keys = keysFor(bucket);
      await redis.eval(UNDO_TAKE_SCRIPT, keys.length, ...keys, bucket.initialCapacity, leaseId);
    },
  });

  /** At once rather than in turn, so one that stalls does not hold back the others. */
  async function undoAll(taken: Bucket[], leaseId: string): Promise<void> {
    await Promise.all(taken.map((bucket) => rollbacks.run(bucket, leaseId)));
  }

  /** Takes from one bucket and records the reply. */
  async function takeFrom(bucket: Bucket, estimatedTokens: number, leaseId: string) {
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
        : redis.eval(
            TAKE_SCRIPT,
            keysFor(bucket).length,
            ...keysFor(bucket),
            bucket.initialCapacity,
            amountFor(bucket, estimatedTokens),
            leaseId,
          );

    const result = parseTakeResult(await raw);
    snapshots.observe(bucket, result.avail, result.cap);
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

      try {
        for (const bucket of buckets) {
          giveUp.signal.throwIfAborted();
          sent.push(bucket);
          const take = giveUp.timed(takeFrom(bucket, estimatedTokens, leaseId));

          // The rollback below may reach Redis first when the client resends or reroutes a take, so
          // one that settles after the call gave up is undone again.
          const undoIfGivenUp = () => {
            if (giveUp.signal.aborted) void rollbacks.run(bucket, leaseId);
          };
          void take.then(undoIfGivenUp, undoIfGivenUp);

          const result = await giveUp.within(take);
          if (!result.ok) {
            // Redis did say there is no room, so a rollback that stalls is still a queue timeout.
            const undone = undoAll(sent.slice(0, -1), leaseId);
            await giveUp.within(giveUp.timed(undone, queueTimeout));
            return { ok: false, bucket, waitMs: result.waitMs };
          }
        }
        giveUp.signal.throwIfAborted();
      } catch (error) {
        // Every take sent, answered or not: a lost reply says nothing about what Redis did. Not
        // waited for, since the call already has its error.
        void undoAll(sent, leaseId);
        throw error;
      }

      return { ok: true };
    },

    async read(bucket) {
      const keys = keysFor(bucket);
      return parseStateResult(
        await redis.eval(
          STATE_SCRIPT,
          keys.length,
          ...keys,
          bucket.rateMode,
          bucket.initialCapacity,
        ),
      );
    },

    dispose: rollbacks.stop,
  };
}
