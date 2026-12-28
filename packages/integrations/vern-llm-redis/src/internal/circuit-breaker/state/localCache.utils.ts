import type { CircuitState } from 'vern-llm';

/** One key's local view of a circuit, which `assertClosed` reads synchronously. */
export interface LocalCircuitBucket {
  state: CircuitState;
  failures: number;
  openedAt: number;
  /** Half-open slots Redis confirmed this process won and it hasn't spent. A count, since overlapping checks can each win one. */
  trialsHeld: number;
  /** The epoch those slots belong to. */
  trialToken: string;
  /** Failures by error code. */
  breakdown: Record<string, number>;
  /** Redis's clock minus this process's, in ms. */
  serverOffset: number;
  /** The cooldown in force, in ms. */
  cooldownMs: number;
  /** Slots not yet handed out. */
  slots: number;
  /** When the latest slot was granted, on Redis's clock, or 0. */
  grantAt: number;
  /** The newest transition version applied, or 0. */
  version: number;
}

/**
 * The state to report. As in core's breaker, an open circuit past its cooldown is `'half-open'`,
 * though Redis only moves it once a call asks for a trial. Reported as open until then, anything
 * that skips open targets, such as the router, would never send that call. `baseCooldownMs` stands
 * in for a circuit whose hash has no cooldown. A stamp a full cooldown ahead means this process's
 * clock went backwards, so it counts as due too: the call that follows asks Redis.
 */
export function reportedState(bucket: LocalCircuitBucket, baseCooldownMs: number): CircuitState {
  if (bucket.state !== 'open') return bucket.state;

  const openForMs = Date.now() + bucket.serverOffset - bucket.openedAt;
  return Math.abs(openForMs) >= (bucket.cooldownMs || baseCooldownMs) ? 'half-open' : 'open';
}

/** A local mirror of every circuit, since `assertClosed` must decide synchronously. */
export interface LocalCircuitCache {
  /** The cached bucket, a fresh closed one on first read. */
  get(key: string): LocalCircuitBucket;
  /** Replaces the cached bucket. */
  set(key: string, bucket: LocalCircuitBucket): void;
  /** Every key ever read, the set the poll rechecks. */
  keys(): IterableIterator<string>;
  /** Whether `key` has never been written. */
  isPristine(key: string): boolean;
}

function freshBucket(): LocalCircuitBucket {
  return {
    state: 'closed',
    failures: 0,
    openedAt: 0,
    trialsHeld: 0,
    trialToken: '',
    breakdown: {},
    serverOffset: 0,
    cooldownMs: 0,
    slots: 0,
    grantAt: 0,
    version: 0,
  };
}

export function createLocalCircuitCache(): LocalCircuitCache {
  const cache = new Map<string, LocalCircuitBucket>();
  const written = new Set<string>();

  return {
    get(key) {
      let bucket = cache.get(key);
      if (!bucket) {
        bucket = freshBucket();
        cache.set(key, bucket);
      }
      return bucket;
    },

    set(key, bucket) {
      cache.set(key, bucket);
      written.add(key);
    },

    keys() {
      return cache.keys();
    },

    isPristine(key) {
      return !written.has(key);
    },
  };
}
