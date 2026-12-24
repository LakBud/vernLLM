import { unrefTimer, type TimerHandle } from '../shared/timing/timers.utils.js';
import { TAKE_RECORD_MS } from './scripts.js';

import type { AdapterLogger } from '../shared/logger.utils.js';
import type { Bucket } from './buckets.utils.js';

/** Pause between tries while Redis is failing. */
const RETRY_MS = 1000;

/** How long one try may go unanswered. A hung command rejects nothing, and may never have been sent. */
const ANSWER_MS = 1000;

/** Rollbacks of takes no call holds. Each may run any number of times, since Redis undoes a take once. */
export interface Rollbacks {
  /**
   * Undoes a take. Settles after the first try and never rejects. One that fails or goes unanswered
   * is retried in the background.
   */
  run(bucket: Bucket, leaseId: string): Promise<void>;
  /** Drops the retries still waiting. */
  stop(): void;
}

export function createRollbacks(deps: {
  undo(bucket: Bucket, leaseId: string): Promise<void>;
  log: AdapterLogger;
}): Rollbacks {
  const { undo, log } = deps;

  interface Failed {
    bucket: Bucket;
    leaseId: string;
    /** Past this Redis has forgotten the take, so a retry would do nothing. */
    expiresAt: number;
  }
  const failed = new Set<Failed>();
  let timer: TimerHandle | undefined;
  let retrying = false;
  let stopped = false;

  /** One try, failed once it goes unanswered. A late answer is harmless, since Redis undoes a take once. */
  function attempt(bucket: Bucket, leaseId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const unanswered = setTimeout(() => reject(new Error('no reply in time')), ANSWER_MS);
      unrefTimer(unanswered);

      void undo(bucket, leaseId)
        .then(resolve, reject)
        .finally(() => clearTimeout(unanswered));
    });
  }

  function schedule(): void {
    if (stopped || retrying || timer || failed.size === 0) return;
    timer = setTimeout(() => void retry(), RETRY_MS);
    unrefTimer(timer);
  }

  /** One at a time, stopping at the first failure, so an outage costs one command per try. */
  async function retry(): Promise<void> {
    timer = undefined;
    retrying = true;

    for (const entry of failed) {
      failed.delete(entry);
      if (Date.now() >= entry.expiresAt) continue;

      try {
        await attempt(entry.bucket, entry.leaseId);
      } catch {
        // To the back, so one bad key can't hold up the rest.
        if (!stopped) failed.add(entry);
        break;
      }
    }

    retrying = false;
    schedule();
  }

  return {
    async run(bucket, leaseId) {
      try {
        await attempt(bucket, leaseId);
      } catch (error) {
        if (stopped) return;
        // Once per outage, not once per call it fails.
        if (failed.size === 0) log.failure('rollback', error);
        failed.add({ bucket, leaseId, expiresAt: Date.now() + TAKE_RECORD_MS });
        schedule();
      }
    },

    stop() {
      stopped = true;
      clearTimeout(timer);
      failed.clear();
    },
  };
}
