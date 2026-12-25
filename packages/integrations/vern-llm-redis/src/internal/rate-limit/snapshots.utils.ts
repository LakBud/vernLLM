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

/** What this process last saw of each bucket, for the synchronous `getState`. */
export interface Snapshots {
  /**
   * Call as a command reading `bucket` is sent, and pass its reply to the result. A reply older
   * than one already applied is dropped, and local changes made since it was sent are kept.
   */
  sending(bucket: Bucket): (avail: number, cap: number) => void;
  /** Applies this process's own change before the next take. */
  adjust(bucket: Bucket, delta: number): void;
  /** Every bucket, per minute ones refilled forward to now. */
  view(): RateLimitState;
}

export function createSnapshots(buckets: Bucket[]): Snapshots {
  // Seeded full, for a process that has made no call yet.
  const snapshots = new Map(
    buckets.map(({ key, initialCapacity: cap }) => [
      key,
      { avail: cap, cap, at: performance.now(), seq: 0, adjusted: 0 },
    ]),
  );
  let sent = 0;

  return {
    sending(bucket) {
      const snap = snapshots.get(bucket.key)!;
      const seq = ++sent;
      const { adjusted } = snap;

      return (avail, cap) => {
        if (seq < snap.seq) return;
        snap.seq = seq;
        snap.avail = Math.min(cap, avail + snap.adjusted - adjusted);
        snap.cap = cap;
        snap.at = performance.now();
      };
    },

    adjust(bucket, delta) {
      const snap = snapshots.get(bucket.key)!;
      snap.adjusted += delta;
      snap.avail = Math.min(snap.cap, snap.avail + delta);
    },

    view() {
      const state: RateLimitState = {};
      const now = performance.now();

      for (const bucket of buckets) {
        const snap = snapshots.get(bucket.key)!;
        const avail =
          bucket.rateMode === 'permin'
            ? Math.min(snap.cap, snap.avail + ((now - snap.at) * snap.cap) / 60_000)
            : snap.avail;
        setStateField(state, bucket, avail, snap.cap);
      }

      return state;
    },
  };
}
