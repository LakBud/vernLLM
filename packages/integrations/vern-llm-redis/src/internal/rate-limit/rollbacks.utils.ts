import { unrefTimer, type TimerHandle } from '../shared/timing/timers.utils.js';

import type { AdapterLogger } from '../shared/logger.utils.js';
import type { Bucket } from './buckets.utils.js';
import type { TAKE_RECORD_MS } from './scripts.js';

/** Pause between tries while Redis is failing. */
const RETRY_MS = 1000;

/** How long one try may go unanswered. A hung command rejects nothing, and may never have been sent. */
const ANSWER_MS = 1000;

/**
 * How long a rate limit take is remembered. Typed by the scripts' own constant, so the two cannot
 * drift, without bundling the limiter's scripts into the usage store.
 */
const TAKE_KEPT_MS: typeof TAKE_RECORD_MS = 60_000;

/**
 * Rollbacks of takes or holds no call has. Each may run any number of times, since Redis undoes one
 * once.
 */
export interface Rollbacks<T = Bucket> {
  /**
   * Undoes `id` on `target`. Settles after the first try and never rejects. One that fails or goes
   * unanswered is retried in the background, for up to `keepMs`.
   */
  run(target: T, id: string, keepMs?: number): Promise<void>;
  /** Drops the retries still waiting. */
  stop(): void;
}

export function createRollbacks<T = Bucket>(deps: {
  undo(target: T, id: string): Promise<unknown>;
  log?: AdapterLogger;
}): Rollbacks<T> {
  const { undo, log } = deps;

  interface Failed {
    target: T;
    id: string;
    /** Past this Redis has dropped it by itself, so a retry would do nothing. */
    expiresAt: number;
  }
  const failed = new Set<Failed>();
  let timer: TimerHandle | undefined;
  let retrying = false;
  let stopped = false;

  /** One try, failed once it goes unanswered. A late answer is harmless, since Redis undoes it once. */
  function attempt(target: T, id: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const unanswered = setTimeout(() => reject(new Error('no reply in time')), ANSWER_MS);
      unrefTimer(unanswered);

      void undo(target, id)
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
        await attempt(entry.target, entry.id);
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
    async run(target, id, keepMs = TAKE_KEPT_MS) {
      try {
        await attempt(target, id);
      } catch (error) {
        if (stopped) return;
        // Once per outage, not once per call it fails.
        if (failed.size === 0) log?.failure('rollback', error);
        failed.add({ target, id, expiresAt: Date.now() + keepMs });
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
