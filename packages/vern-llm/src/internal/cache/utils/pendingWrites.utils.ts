import { snapshot } from '../../utils/cache/clone.utils.js';
import { createDeferred } from '../../utils/deferred.utils.js';

/** How long a write is waited on once started, so a dead cache pins nothing for longer. */
const MAX_HOLD_MS = 5_000;

/** What pending writes do to the cache. None of them may throw or reject except `set`. */
export interface PendingWritesTarget {
  set: (key: string, value: unknown, ttl: number) => Promise<void>;
  /** Removes `key`. Resolves to whether the cache did. */
  remove: (key: string) => Promise<boolean>;
  onError: (error: unknown) => void;
}

/** One cache write, from when it is queued until the cache answers. */
interface PendingWrite {
  readonly key: string;
  /** What the cache is given: a copy, or the answer itself when it has none. */
  readonly value: unknown;
  readonly ttl: number;
  /** The answer being written, while it may be served in place of the cache. */
  answer?: { value: unknown; servedUntil: number };
  /** The key was deleted or written again since, so this answer must not stay in the cache. */
  retired: boolean;
  /** It ran past `MAX_HOLD_MS`, so nobody waits for it any more. */
  overdue: boolean;
  /** Resolves when the write settles, or once it has been waited on long enough. */
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

/** A call that will store its answer under one key, from when it starts until it has. */
export interface CallClaim {
  /** The key was deleted while the call ran, so it must not store its answer or be joined. */
  retired: boolean;
  /** Ends the claim, once the call has stored its answer or failed. */
  close: () => void;
}

/** Marks a key that may hold a retired answer, until that has expired at the latest. */
interface SuspectMark {
  until: number;
}

/** An answer written while an overdue removal still runs, which may erase it when it lands. */
interface AtRisk {
  readonly value: unknown;
  readonly ttl: number;
  readonly expiresAt: number;
  /** Set once the cache has the answer, to serve it if the removal erases it. */
  answer?: PendingWrite['answer'];
}

/** The removals for one key that ran past `MAX_HOLD_MS`, until the last one settles. */
interface OverdueRemovals {
  count: number;
  atRisk?: AtRisk;
}

/** What a cache read gave. */
interface CacheRead {
  hit: boolean;
  value?: unknown;
}

/** A timer that doesn't keep the process alive, where the runtime can tell them apart. */
function backgroundTimer(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/**
 * The cache gets its own copy, since the caller can change `value` while the write still runs. The
 * answer is served for no longer than its `ttl`.
 */
function createWrite(key: string, value: unknown, ttl: number): PendingWrite {
  const copy = snapshot(value);
  const { promise: settled, resolve: settle } = createDeferred<void>();
  const servedUntil = Date.now() + Math.min(ttl * 1000, MAX_HOLD_MS);

  return {
    key,
    value: copy ? copy.value : value,
    ttl,
    answer: copy && { value: copy.value, servedUntil },
    retired: false,
    overdue: false,
    settled,
    settle,
  };
}

/** A copy of the answer `holder` has, while it may be served. Each caller gets its own. */
function heldBy(holder: Pick<PendingWrite, 'answer'> | undefined): { value: unknown } | undefined {
  const answer = holder?.answer;
  return answer && Date.now() < answer.servedUntil ? snapshot(answer.value) : undefined;
}

/**
 * Cache writes nobody waits for, by key. Holds each answer until the cache has it, so a caller
 * arriving meanwhile doesn't pay for it again.
 */
export function createPendingWrites({ set, remove, onError }: PendingWritesTarget) {
  /** The newest write for each key, while it is waited on. */
  const pending = new Map<string, PendingWrite>();
  /** Every write the cache has not answered yet, also once it is no longer waited on. */
  const running = new Map<string, readonly PendingWrite[]>();
  /** Resolves once the removals running for a key are done, each waited on for `MAX_HOLD_MS`. */
  const removing = new Map<string, Promise<void>>();
  const overdueRemovals = new Map<string, OverdueRemovals>();
  const suspect = new Map<string, SuspectMark>();
  /** The calls still running for each key. */
  const calls = new Map<string, Set<CallClaim>>();

  /** Call when a call for `key` starts, and check `retired` before storing its answer. */
  function claim(key: string): CallClaim {
    const open = calls.get(key) ?? new Set<CallClaim>();
    calls.set(key, open);

    const entry: CallClaim = {
      retired: false,
      close: () => {
        open.delete(entry);
        if (open.size === 0 && calls.get(key) === open) calls.delete(key);
      },
    };
    open.add(entry);
    return entry;
  }

  const runningFor = (key: string) => running.get(key) ?? [];

  /**
   * Keeps every answer for `key` the cache was not given yet out of it: those of the calls now
   * running, and a queued write. A write the cache already has can't be stopped, so it goes on.
   */
  function suppress(key: string): void {
    for (const entry of calls.get(key) ?? []) entry.retired = true;

    const write = pending.get(key);
    if (write && !runningFor(key).includes(write)) retireWrite(write);
  }

  function retireWrite(write: PendingWrite): void {
    write.retired = true;
    write.answer = undefined;
  }

  /** Whether the cache may hold a retired answer for `key`: one still being written, or left there. */
  function isSuspect(key: string): boolean {
    if (runningFor(key).some((write) => write.retired)) return true;

    const mark = suspect.get(key);
    if (mark && Date.now() < mark.until) return true;
    suspect.delete(key);
    return false;
  }

  /** Trusts `key` again, unless another retired answer landed since `mark`. */
  function clearSuspect(key: string, mark: SuspectMark | undefined): void {
    if (suspect.get(key) === mark) suspect.delete(key);
  }

  function retireRunning(key: string): void {
    for (const write of runningFor(key)) write.retired = true;
  }

  function removeRunning(write: PendingWrite): void {
    const others = runningFor(write.key).filter((other) => other !== write);
    if (others.length > 0) running.set(write.key, others);
    else running.delete(write.key);
  }

  /** Lets whoever waits for `write` go on. */
  function release(write: PendingWrite): void {
    if (pending.get(write.key) === write) pending.delete(write.key);
    write.settle();
  }

  /** Counts a removal nobody waits for any more, so the answers written past it are kept. */
  function markOverdue(key: string): OverdueRemovals {
    const overdue = overdueRemovals.get(key) ?? { count: 0 };
    overdue.count++;
    overdueRemovals.set(key, overdue);
    return overdue;
  }

  /** Writes the answer an overdue removal may have erased again, now that it is done. */
  function restore(key: string, overdue: OverdueRemovals): void {
    const { atRisk } = overdue;
    overdue.atRisk = undefined;
    if (--overdue.count === 0) overdueRemovals.delete(key);

    const newest = pending.get(key);
    const newerIsQueued = newest && !runningFor(key).includes(newest);
    if (!atRisk || newerIsQueued) return;

    // Whole seconds, like most stores take, and rounded down so it never outlives its own `ttl`.
    const ttl = Math.min(atRisk.ttl, Math.floor((atRisk.expiresAt - Date.now()) / 1000));
    if (ttl > 0) track(key, atRisk.value, ttl);
  }

  /**
   * Calls `remove` at once, and has every write that starts later wait for it. A removal that
   * outlasts the wait can still erase such a write, which is then written again.
   */
  function removeInOrder(key: string): Promise<boolean> {
    const removed = remove(key);
    const { promise: waited, resolve } = createDeferred<void>();
    let overdue: OverdueRemovals | undefined;
    const capTimer = backgroundTimer(() => {
      overdue = markOverdue(key);
      resolve();
    }, MAX_HOLD_MS);
    void removed.then(() => {
      clearTimeout(capTimer);
      if (overdue) restore(key, overdue);
      resolve();
    });

    const done = Promise.all([removing.get(key), waited]).then(() => {
      if (removing.get(key) === done) removing.delete(key);
    });
    removing.set(key, done);
    return removed;
  }

  /** Removes a retired answer nobody waited for, which may have landed on what replaced it. */
  async function removeLate({ key, ttl }: PendingWrite): Promise<void> {
    const mark = { until: Date.now() + ttl * 1000 };
    suspect.set(key, mark);
    if (await removeInOrder(key)) clearSuspect(key, mark);
  }

  /** Hands `write` to the cache and follows it to its end, however late. Never rejects. */
  async function run(write: PendingWrite): Promise<void> {
    const { key, value, ttl } = write;
    retireRunning(key);
    running.set(key, [...runningFor(key), write]);
    // Storing this answer replaces whatever made the key suspect before it.
    const replaced = suspect.get(key);
    const overdue = overdueRemovals.get(key);
    const atRisk: AtRisk = { value, ttl, expiresAt: Date.now() + ttl * 1000 };
    if (overdue) overdue.atRisk = atRisk;
    // An overdue or failed answer stops being served, so the next caller runs the call again.
    const capTimer = backgroundTimer(() => {
      write.overdue = true;
      write.answer = undefined;
      release(write);
    }, MAX_HOLD_MS);

    try {
      await set(key, value, ttl);
      clearSuspect(key, replaced);
      atRisk.answer = write.answer && { ...write.answer, servedUntil: atRisk.expiresAt };
    } catch (error) {
      onError(error);
      write.answer = undefined;
      if (overdue?.atRisk === atRisk) overdue.atRisk = undefined;
    }

    clearTimeout(capTimer);
    removeRunning(write);
    if (write.overdue && write.retired) void removeLate(write);
    release(write);
  }

  /** Runs `write` after `previous` and any removal, unless it was replaced or deleted meanwhile. */
  async function runInTurn(write: PendingWrite, previous: PendingWrite | undefined): Promise<void> {
    await previous?.settled;
    // Checked again each time, since another removal can start while this one is waited for.
    while (removing.has(write.key)) await removing.get(write.key);

    if (pending.get(write.key) === write && !write.retired) void run(write);
    else release(write);
  }

  /**
   * Starts a write after any earlier one or removal for `key`, so an older answer can't land on top
   * of a newer one and a removal can't erase it. Never waits for the write.
   */
  function track(key: string, value: unknown, ttl: number): void {
    const previous = pending.get(key);
    const write = createWrite(key, value, ttl);
    pending.set(key, write);

    if (previous || removing.has(key)) void runInTurn(write, previous);
    else void run(write);
  }

  /**
   * Deletes `key`: retires the calls now running for it, stops serving its answer, and calls
   * `remove` once a write the cache already has was waited for. A write that outlasts the wait is
   * removed again when it lands.
   */
  async function retire(key: string): Promise<void> {
    suppress(key);
    retireRunning(key);
    const overdue = overdueRemovals.get(key);
    if (overdue?.atRisk) {
      // Cleared too, for a read that began before this and still refers to it.
      overdue.atRisk.answer = undefined;
      overdue.atRisk = undefined;
    }
    const write = pending.get(key);

    if (write) {
      retireWrite(write);
      await write.settled;
    }
    // In the same turn as the wait ends, so a write queued since waits for this removal.
    await removeInOrder(key);
  }

  /**
   * Call before a cache read, then pass the returned function what it gave. An answer still being
   * written wins, since the cache can only have an older one. One whose write finished during the
   * read, or that an overdue removal may have erased, fills in for a miss. A hit that may be a
   * retired answer becomes a miss.
   */
  function reader(key: string): (cached: CacheRead) => CacheRead {
    const before = pending.get(key);
    const atRiskBefore = overdueRemovals.get(key)?.atRisk;
    // Both checked, since the retired answer can be removed while a read that saw it is on its way.
    const suspectBefore = isSuspect(key);

    return (cached) => {
      const trusted = cached.hit && !suspectBefore && !isSuspect(key);
      const held =
        heldBy(pending.get(key)) ??
        (trusted
          ? undefined
          : (heldBy(before) ?? heldBy(overdueRemovals.get(key)?.atRisk) ?? heldBy(atRiskBefore)));
      if (held) return { hit: true, value: held.value };
      return trusted ? cached : { hit: false };
    };
  }

  return { claim, suppress, track, retire, reader };
}
