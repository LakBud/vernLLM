import { snapshot } from '../../utils/cache/clone.utils.js';
import { createDeferred } from '../../utils/deferred.utils.js';

/** How long a write is waited on once started, so a dead cache pins nothing for longer. */
const MAX_HOLD_MS = 5_000;

/** What pending writes do to the cache. None of them may throw or reject except `set`. */
export interface PendingWritesTarget {
  set: (key: string, value: unknown, ttl: number) => Promise<void>;
  /** Removes `key`, where the cache can. */
  remove: (key: string) => Promise<void>;
  onError: (error: unknown) => void;
}

/** A cache write that is waited on. */
interface PendingWrite {
  /** The answer being written, while it may be served in place of the cache. */
  answer?: { value: unknown; servedUntil: number };
  /** The key was deleted or written again since, so this answer must not stay in the cache. */
  retired: boolean;
  /** Resolves when the write settles, or once it has been waited on long enough. */
  readonly settled: Promise<void>;
}

/** A timer that doesn't keep the process alive, where the runtime can tell them apart. */
function backgroundTimer(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/**
 * Cache writes nobody waits for, by key. Holds each answer until the cache has it, so a caller
 * arriving meanwhile doesn't pay for it again.
 */
export function createPendingWrites({ set, remove, onError }: PendingWritesTarget) {
  /** The newest write for each key, while it is waited on. */
  const pending = new Map<string, PendingWrite>();
  /** Every write the cache has not answered yet, also once it is no longer waited on. */
  const running = new Map<string, Set<PendingWrite>>();

  const retireRunning = (key: string) => {
    for (const entry of running.get(key) ?? []) entry.retired = true;
  };

  /**
   * Starts a write after any earlier one for `key`, so an older answer can't land on top of a newer
   * one. The answer is served for no longer than its `ttl`. Never waits for the write. The cache
   * gets its own copy, since the caller can change `value` while the write still runs.
   */
  function track(key: string, value: unknown, ttl: number): void {
    const previous = pending.get(key);
    const copy = snapshot(value);
    const { promise: settled, resolve } = createDeferred<void>();
    const entry: PendingWrite = { retired: false, settled };
    if (copy && ttl > 0) {
      const servedUntil = Date.now() + Math.min(ttl * 1000, MAX_HOLD_MS);
      entry.answer = { value: copy.value, servedUntil };
    }
    pending.set(key, entry);

    const done = () => {
      if (pending.get(key) === entry) pending.delete(key);
      resolve();
    };
    // A failed or overdue write stops being served, so the next caller runs the call again.
    const drop = () => {
      entry.answer = undefined;
      done();
    };

    const start = () => {
      retireRunning(key);
      const writes = running.get(key) ?? new Set();
      running.set(key, writes.add(entry));

      let overdue = false;
      const capTimer = backgroundTimer(() => {
        overdue = true;
        drop();
      }, MAX_HOLD_MS);
      const ended = () => {
        clearTimeout(capTimer);
        writes.delete(entry);
        if (writes.size === 0) running.delete(key);
        // Nobody waited for this one, so it may have landed on top of what replaced it.
        if (overdue && entry.retired) void remove(key);
      };

      void set(key, copy ? copy.value : value, ttl).then(
        () => {
          ended();
          done();
        },
        (error: unknown) => {
          onError(error);
          ended();
          drop();
        },
      );
    };

    if (!previous) return start();

    void previous.settled.then(() => {
      // A newer write has replaced this one, so there is nothing left to say.
      if (pending.get(key) === entry) start();
      else done();
    });
  }

  /**
   * Stops serving the answer for `key` and waits for its write, so the key can be deleted after it.
   * A write that outlasts the wait is removed again when it lands.
   */
  async function retire(key: string): Promise<void> {
    retireRunning(key);
    const entry = pending.get(key);
    if (!entry) return;

    entry.retired = true;
    entry.answer = undefined;
    await entry.settled;
  }

  /** What to call to get the answer for `key`, also once its write has finished meanwhile. */
  function reader(key: string): () => { value: unknown } | undefined {
    const before = pending.get(key);

    return () => {
      const answer = (pending.get(key) ?? before)?.answer;
      // Each caller gets its own copy.
      return answer && Date.now() < answer.servedUntil ? snapshot(answer.value) : undefined;
    };
  }

  return { track, retire, reader };
}
