import { snapshot } from '../../utils/cache/clone.utils.js';
import { createDeferred } from '../../utils/deferred.utils.js';

/** How long a write is waited on once started, so a dead cache pins nothing for longer. */
const MAX_HOLD_MS = 5_000;

/** Turns of the microtask queue within which a write that finished at once shows it. */
const SETTLE_TICKS = 8;

/** A cache write in flight. */
export interface PendingWrite {
  /** The answer being written, while it may still be served in place of the cache. */
  answer?: { value: unknown };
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
export function createPendingWrites() {
  const pending = new Map<string, PendingWrite>();

  /**
   * Starts `write` after any earlier one for `key`, so an older answer can't land on top of a newer
   * one. The answer is served for no longer than its `ttl`. Resolves without waiting for the write,
   * once the answer is safe to hand out: a write still pending by then has its own copy.
   */
  async function track(
    key: string,
    value: unknown,
    ttl: number,
    write: (value: unknown) => Promise<void>,
    onError: (error: unknown) => void,
  ): Promise<void> {
    const previous = pending.get(key);
    const { promise: settled, resolve } = createDeferred<void>();
    const entry: PendingWrite = { answer: ttl > 0 ? { value } : undefined, settled };
    pending.set(key, entry);

    const stopServing = () => {
      entry.answer = undefined;
    };
    const serveTimer = entry.answer
      ? backgroundTimer(stopServing, Math.min(ttl * 1000, MAX_HOLD_MS))
      : undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;

    const done = () => {
      finished = true;
      clearTimeout(serveTimer);
      clearTimeout(capTimer);
      if (pending.get(key) === entry) pending.delete(key);
      resolve();
    };
    // A failed or overdue write stops being served, so the next caller runs the call again.
    const drop = () => {
      stopServing();
      done();
    };
    const start = (input: unknown) => {
      capTimer = backgroundTimer(drop, MAX_HOLD_MS);
      void write(input).then(done, (error: unknown) => {
        onError(error);
        drop();
      });
    };

    if (previous) {
      // Copied now, since the caller has the value long before this write starts.
      const copy = snapshot(value);
      if (entry.answer) entry.answer = copy;
      void previous.settled.then(() => {
        // A newer write has replaced this one, so there is nothing left to say.
        if (pending.get(key) !== entry) return done();
        start(copy ? copy.value : value);
      });
      return;
    }

    start(value);
    for (let tick = 0; tick < SETTLE_TICKS && !finished; tick++) await undefined;

    // The cache has a write that finished at once, so only a slower one needs a copy held.
    if (finished) stopServing();
    else if (entry.answer) entry.answer = snapshot(value);
  }

  return { get: (key: string) => pending.get(key), track };
}
