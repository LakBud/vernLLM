import type { Bucket } from './buckets.utils.js';
import type { RateLimitState } from 'vern-llm';

/** Writes one bucket's reading into the matching RateLimitState field. */
export function setStateField(
  state: RateLimitState,
  bucket: Bucket,
  avail: number,
  cap: number,
): void {
  if (bucket.reason === 'rpm') state.requestsRemaining = avail;
  else if (bucket.reason === 'tpm') state.tokensRemaining = avail;
  else state.concurrentInFlight = Math.max(0, cap - avail);
}

/**
 * Ends a local change: pass when Redis ran the command that makes it, or nothing if that failed or
 * went unanswered. Only the first call counts.
 */
export type Settle = (ranAt?: number) => void;

/** This process's own change, kept until a reply is known to include it. */
interface Change {
  delta: number;
  ranAt: number;
  settledAt: number;
}

/** What this process last saw of each bucket, for the synchronous `getState`. */
export interface Snapshots {
  /**
   * Call as a command reading `bucket` is issued, and pass its reply to the result. A reply Redis
   * ran before the one already applied is dropped.
   */
  sending(bucket: Bucket): (avail: number, cap: number, ranAt: number) => void;
  /** Applies this process's own change at once, over every reply that may not include it. */
  adjust(bucket: Bucket, delta: number): Settle;
  /** Every bucket, per minute ones refilled forward to now. */
  view(): RateLimitState;
}

export function createSnapshots(buckets: Bucket[]): Snapshots {
  // Seeded full, for a process that has made no call yet.
  const snapshots = new Map(
    buckets.map(({ key, initialCapacity: cap }) => [
      key,
      {
        avail: cap,
        cap,
        at: performance.now(),
        ranAt: 0,
        appliedAt: 0,
        changes: new Set<Change>(),
      },
    ]),
  );
  /** Counts commands issued, replies applied and changes settled, to order them in this process. */
  let tick = 0;

  return {
    sending(bucket) {
      const snap = snapshots.get(bucket.key)!;
      const issuedAt = ++tick;

      return (avail, cap, ranAt) => {
        // A command issued after the applied reply arrived ran later, even if the server clock was
        // set back. Only commands that overlapped are ordered by that clock.
        if (issuedAt < snap.appliedAt && ranAt < snap.ranAt) return;
        snap.appliedAt = ++tick;
        snap.ranAt = ranAt;
        snap.avail = avail;
        snap.cap = cap;
        snap.at = performance.now();

        for (const change of snap.changes) {
          if (change.ranAt <= ranAt || change.settledAt < issuedAt) snap.changes.delete(change);
        }
      };
    },

    adjust(bucket, delta) {
      const snap = snapshots.get(bucket.key)!;
      const change: Change = { delta, ranAt: Infinity, settledAt: Infinity };
      snap.changes.add(change);

      return (ranAt = Infinity) => {
        if (change.settledAt !== Infinity) return;
        change.settledAt = ++tick;
        change.ranAt = ranAt;
        // The applied reply ran after the change did, and was only handled first. An equal time
        // proves nothing, as Redis can give two commands the same one, so the change is kept.
        if (ranAt < snap.ranAt) snap.changes.delete(change);
      };
    },

    view() {
      const state: RateLimitState = {};
      const now = performance.now();

      for (const bucket of buckets) {
        const snap = snapshots.get(bucket.key)!;
        let avail = snap.avail;
        for (const { delta } of snap.changes) avail = Math.min(snap.cap, avail + delta);
        if (bucket.rateMode === 'permin') {
          avail = Math.min(snap.cap, avail + ((now - snap.at) * snap.cap) / 60_000);
        }
        setStateField(state, bucket, avail, snap.cap);
      }

      return state;
    },
  };
}
