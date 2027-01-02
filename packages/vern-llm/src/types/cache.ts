import { isFaithfullyCloneable } from '../internal/utils/cache/clone.utils.js';

export interface CacheAdapter<T = unknown> {
  get(key: string): Promise<{ hit: boolean; value: T | null }>;
  set(key: string, value: T, ttl: number): Promise<void>;
  delete?(key: string): Promise<void>;
  resolveKey?(key: string): Promise<string>;
}

/**
 * Which entry `InMemoryCacheAdapter` evicts once `maxSize` is exceeded.
 * `'fifo'` (default) drops the oldest inserted entry. `'lru'` drops the
 * least recently read or written entry.
 */
export type EvictionOption = 'fifo' | 'lru';

/** Not exported. `onAccess`/`onInsert` mark recency, `getEvictee` picks the next victim. */
interface Eviction {
  onAccess(store: Map<string, unknown>, key: string): void;
  onInsert(store: Map<string, unknown>, key: string): void;
  getEvictee(store: Map<string, unknown>): string | undefined;
}

const FIFO: Eviction = {
  onAccess() {},
  onInsert() {},
  getEvictee: (store) => store.keys().next().value,
};

/** Moves `key` to the end of `store`'s iteration order. No-op if `key` isn't present. */
function touch(store: Map<string, unknown>, key: string): void {
  // Defensive: both call sites (onAccess in get(), onInsert in set())
  // only invoke this after confirming the key is already in the store,
  // so this guard never actually trips today. Kept in case a future
  // eviction policy calls touch() from a context that can't make the
  // same guarantee.
  /* v8 ignore next */
  if (!store.has(key)) return;

  const value = store.get(key);
  store.delete(key);
  store.set(key, value);
}

const LRU: Eviction = {
  onAccess: touch,
  onInsert: touch,
  getEvictee: (store) => store.keys().next().value,
};

/** Not exported. Resolves the shorthand into the shared `Eviction` instance. */
function buildEviction(option: EvictionOption): Eviction {
  return option === 'lru' ? LRU : FIFO;
}

/**
 * True for a ttl that can actually expire an entry. `undefined` and NaN
 * would otherwise produce a NaN expiry that never compares as due, and a
 * zero or negative ttl is already expired on arrival.
 */
function isLiveTtl(ttl: number): boolean {
  return typeof ttl === 'number' && ttl > 0;
}

/**
 * The default in-process cache. Not shared across processes; use a shared backend in production.
 * Values are copied on `set` and `get`, so mutating a result never changes the next hit. A value
 * that can't be copied faithfully, or a missing, NaN, zero or negative `ttl`, is not stored and
 * drops any existing entry. `maxSize` is the most entries kept: 0 stores nothing and `Infinity` sets
 * no limit. Throws `RangeError` for any other value that isn't a non-negative integer.
 */
export class InMemoryCacheAdapter<T = unknown> implements CacheAdapter<T> {
  private store = new Map<string, { value: T; expiresAt: number }>();
  private readonly eviction: Eviction;

  constructor(
    private readonly maxSize = 1000,
    eviction: EvictionOption = 'fifo',
  ) {
    if (maxSize !== Infinity && (!Number.isInteger(maxSize) || maxSize < 0)) {
      throw new RangeError(
        `cache.maxSize must be a non-negative integer or Infinity, got ${String(maxSize)}`,
      );
    }
    this.eviction = buildEviction(eviction);
  }

  async get(key: string): Promise<{ hit: boolean; value: T | null }> {
    const entry = this.store.get(key);

    if (!entry) return { hit: false, value: null };

    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return { hit: false, value: null };
    }

    this.eviction.onAccess(this.store, key);
    // Only faithfully cloneable values are ever stored, see `set`.
    return { hit: true, value: structuredClone(entry.value) };
  }

  async set(key: string, value: T, ttl: number): Promise<void> {
    this.cleanupExpiredEntries();

    if (!isLiveTtl(ttl) || !isFaithfullyCloneable(value)) {
      // The caller asked to replace this key, so an older value must not survive.
      this.store.delete(key);
      return;
    }

    this.store.set(key, {
      value: structuredClone(value),
      expiresAt: Date.now() + ttl * 1000,
    });
    this.eviction.onInsert(this.store, key);

    this.enforceSizeLimit();
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  private cleanupExpiredEntries(): void {
    const now = Date.now();

    for (const [key, entry] of this.store) {
      if (now >= entry.expiresAt) {
        this.store.delete(key);
      }
    }
  }

  private enforceSizeLimit(): void {
    // `maxSize` is never negative, so a store over it has an entry to evict.
    while (this.store.size > this.maxSize) {
      this.store.delete(this.eviction.getEvictee(this.store)!);
    }
  }
}

/** Upper bound on remembered resolved keys, so a long running process can't grow the set forever. */
const MAX_RESOLVED_KEYS = 10_000;

/**
 * Normalizes keys to avoid duplicates from formatting that can't change a prompt's meaning: Unicode
 * composition, line endings and outer whitespace. Case, punctuation and inner whitespace are kept,
 * since `"2+2"` and `"2-2"` must never share an answer.
 */
export class NormalizedCacheAdapter<T = unknown> implements CacheAdapter<T> {
  /** Keys the inner `resolveKey` gave that normalizing would change, oldest first. */
  private readonly resolvedKeys = new Set<string>();

  constructor(private readonly inner: CacheAdapter<T> = new InMemoryCacheAdapter<T>()) {}

  private normalize(key: string): string {
    return key.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  }

  /** The key for the inner adapter. One that adapter resolved goes back to it unchanged. */
  private innerKey(key: string): string {
    return this.resolvedKeys.has(key) ? key : this.normalize(key);
  }

  /** Normalizes, then asks the inner adapter's `resolveKey` if it has one. */
  async resolveKey(key: string): Promise<string> {
    const normalized = this.normalize(key);
    if (!this.inner.resolveKey) return normalized;

    const resolved = await this.inner.resolveKey(normalized);
    // A broken adapter can give no string, which the caller handles.
    if (typeof resolved === 'string' && this.normalize(resolved) !== resolved) {
      this.resolvedKeys.delete(resolved);
      this.resolvedKeys.add(resolved);
      if (this.resolvedKeys.size > MAX_RESOLVED_KEYS) {
        this.resolvedKeys.delete(this.resolvedKeys.values().next().value!);
      }
    }
    return resolved;
  }

  async get(key: string): Promise<{ hit: boolean; value: T | null }> {
    return this.inner.get(this.innerKey(key));
  }

  async set(key: string, value: T, ttl: number): Promise<void> {
    await this.inner.set(this.innerKey(key), value, ttl);
  }

  async delete(key: string): Promise<void> {
    await this.inner.delete?.(this.innerKey(key));
  }
}

/** Upper bound on tracked L2 expiries, so a long running process can't grow the map forever. */
const MAX_TRACKED_EXPIRIES = 10_000;

/** A call's key. `resolved` stays undefined until a tier's `resolveKey` has answered. */
interface TieredKey {
  raw: string;
  asked?: boolean;
  resolved?: string;
}

/** An L2 read under way, with the writes that overlapped it. */
interface TieredRead {
  key: TieredKey;
  /** Writes not yet known to be for this key or another one. */
  overlapping: Set<TieredKey>;
  /** Set once an overlapping write turns out to be for this key. */
  outdated: boolean;
}

/**
 * Two tier cache: fast local L1, shared L2, with L2 hits promoted to L1. An L1 entry never outlives
 * an L2 entry this adapter wrote. A promoted entry another process wrote keeps `l1Ttl`, since L2
 * doesn't report remaining ttl. An L2 hit is not promoted when this adapter wrote or deleted the key,
 * as `resolveKey` sees it, while it was being read. Nor is it while `resolveKey` has yet to say
 * whether an overlapping write was for that key. A failed L1 `get` still asks L2, without promoting,
 * and a failed promotion does not lose the L2 hit.
 */
export class TieredCacheAdapter<T = unknown> implements CacheAdapter<T> {
  /** L2 expiry (epoch ms) per key this adapter wrote, oldest write first. */
  private readonly l2ExpiresAt = new Map<string, number>();

  /** L2 reads not yet settled. */
  private readonly reads = new Set<TieredRead>();

  /** `set` and `delete` calls not yet settled. */
  private readonly writes = new Set<TieredKey>();

  /**
   * Expiries as a min heap, so a write only visits expired records. Stale heap entries are skipped
   * unless the map still holds that exact expiry.
   */
  private expiryHeap: Array<{ key: string; expiresAt: number }> = [];

  constructor(
    private readonly l1: CacheAdapter<T>,
    private readonly l2: CacheAdapter<T>,
    private readonly l1Ttl?: number,
  ) {}

  /**
   * Forwards to L1's `resolveKey` if it has one, otherwise L2's. L1 is
   * preferred since `get()` checks L1 first, so its notion of "the same
   * key" is the one that determines whether a lookup can skip L2 entirely.
   */
  async resolveKey(key: string): Promise<string> {
    if (this.l1.resolveKey) return this.l1.resolveKey(key);
    if (this.l2.resolveKey) return this.l2.resolveKey(key);
    return key;
  }

  async get(key: string): Promise<{ hit: boolean; value: T | null }> {
    let l1Result: { hit: boolean; value: T | null } | undefined;
    try {
      l1Result = await this.l1.get(key);
    } catch {
      // L1 may hold something newer than L2, so nothing is promoted over it.
      return this.l2.get(key);
    }
    if (l1Result?.hit) return l1Result;

    const read: TieredRead = {
      key: { raw: key },
      overlapping: new Set(this.writes),
      outdated: false,
    };
    this.reads.add(read);
    // Asked before L2 is, so the answers are usually in by the time it replies.
    this.checkOverlaps(read);

    try {
      const l2Result = await this.l2.get(key);

      if (l2Result?.hit && !this.checkOverlaps(read)) {
        // Neither a failed copy nor a failed removal may lose the hit.
        try {
          await this.l1.set(key, l2Result.value as T, this.promotionTtl(key));
        } catch {
          // It may have been applied all the same, so the check below still runs.
        }
        // A slow L1 can apply this after what replaced it. L2 still has the newer value.
        try {
          if (this.checkOverlaps(read)) await this.l1.delete?.(key);
        } catch {
          // The entry then stays until its L1 ttl ends.
        }
      }

      return l2Result;
    } finally {
      this.reads.delete(read);
    }
  }

  async set(key: string, value: T, ttl: number): Promise<void> {
    this.trackExpiry(key, ttl);

    // An L1 ttl above the L2 ttl would keep serving the value after L2 dropped it.
    const l1Ttl = this.l1Ttl === undefined ? ttl : Math.min(this.l1Ttl, ttl);

    await this.write(
      key,
      async () => this.l1.set(key, value, l1Ttl),
      async () => this.l2.set(key, value, ttl),
    );
  }

  async delete(key: string): Promise<void> {
    this.l2ExpiresAt.delete(key);
    await this.write(
      key,
      async () => this.l1.delete?.(key),
      async () => this.l2.delete?.(key),
    );
  }

  /** Writes both tiers, keeping every read that overlaps from promoting what it found. */
  private async write(key: string, ...tiers: Array<() => Promise<void>>): Promise<void> {
    const write: TieredKey = { raw: key };
    this.writes.add(write);
    for (const read of this.reads) {
      read.overlapping.add(write);
      this.checkOverlaps(read);
    }

    const done = () => {
      this.writes.delete(write);
    };
    // Started without waiting on `resolveKey`, so writes reach the tiers in the order they were made.
    const running = tiers.map((tier) => tier());

    try {
      await Promise.all(running);
    } catch (error) {
      // One tier failed while the other may still be writing.
      void Promise.allSettled(running).then(done);
      throw error;
    }
    done();
  }

  /**
   * True once a write for the read's key has overlapped it, or while one that might be for that key
   * is unresolved. Writes known to be for another key are dropped, so the set doesn't grow.
   */
  private checkOverlaps(read: TieredRead): boolean {
    for (const write of read.overlapping) {
      if (write.raw !== read.key.raw) {
        this.askResolved(write);
        this.askResolved(read.key);
        if (write.resolved === undefined || read.key.resolved === undefined) continue;
      }

      read.outdated ||= write.raw === read.key.raw || write.resolved === read.key.resolved;
      read.overlapping.delete(write);
    }

    return read.outdated || read.overlapping.size > 0;
  }

  /**
   * Fills in `key.resolved`, once per key and only when a read and a write have to be compared,
   * since `resolveKey` can be costly. Never awaited: a slow or failing one must not hold up a call.
   */
  private askResolved(key: TieredKey): void {
    if (key.asked) return;
    key.asked = true;

    if (!this.l1.resolveKey && !this.l2.resolveKey) {
      key.resolved = key.raw;
      return;
    }

    void this.resolveKey(key.raw).then(
      (resolved) => {
        key.resolved = resolved;
      },
      // It stays unresolved, so the read it overlapped is not promoted.
      () => {},
    );
  }

  /** L1 ttl for a promoted entry, capped at the seconds L2 has left when that is known. */
  private promotionTtl(key: string): number {
    const fallback = this.l1Ttl ?? 60;
    const expiresAt = this.l2ExpiresAt.get(key);

    if (expiresAt === undefined) return fallback;

    // L2 still served a key whose tracked write has expired, so another
    // process rewrote it since. The record describes an entry that no
    // longer exists; treat the hit like any other external entry.
    if (expiresAt <= Date.now()) {
      this.l2ExpiresAt.delete(key);
      return fallback;
    }

    return Math.min(fallback, (expiresAt - Date.now()) / 1000);
  }

  private trackExpiry(key: string, ttl: number): void {
    const now = Date.now();

    this.pruneExpired(now);

    // Reinserted so the map's order stays oldest write first for the cap below.
    this.l2ExpiresAt.delete(key);

    // A ttl that isn't a number stays untracked, so promotion falls back to l1Ttl.
    if (typeof ttl !== 'number' || Number.isNaN(ttl)) return;

    const expiresAt = now + ttl * 1000;
    this.l2ExpiresAt.set(key, expiresAt);
    heapPush(this.expiryHeap, { key, expiresAt });

    while (this.l2ExpiresAt.size > MAX_TRACKED_EXPIRIES) {
      const oldest = this.l2ExpiresAt.keys().next().value;
      /* v8 ignore next */
      if (oldest === undefined) break;
      this.l2ExpiresAt.delete(oldest);
    }

    // Stale heap entries (rewrites, deletes, capped keys) would otherwise
    // pile up for keys that never expire soon. Rebuilding from the map is
    // O(n) and only runs once the heap holds twice what it needs.
    if (this.expiryHeap.length > 2 * this.l2ExpiresAt.size + 64) {
      this.expiryHeap = [];
      for (const [trackedKey, trackedExpiry] of this.l2ExpiresAt) {
        heapPush(this.expiryHeap, { key: trackedKey, expiresAt: trackedExpiry });
      }
    }
  }

  /** Drops every tracked record that has expired, visiting only those. */
  private pruneExpired(now: number): void {
    while (this.expiryHeap.length > 0 && this.expiryHeap[0]!.expiresAt <= now) {
      const { key, expiresAt } = heapPop(this.expiryHeap)!;
      if (this.l2ExpiresAt.get(key) === expiresAt) this.l2ExpiresAt.delete(key);
    }
  }
}

type ExpiryRecord = { key: string; expiresAt: number };

/** Adds `record` to a min-heap ordered by `expiresAt`. */
function heapPush(heap: ExpiryRecord[], record: ExpiryRecord): void {
  heap.push(record);
  let index = heap.length - 1;

  while (index > 0) {
    const parent = (index - 1) >> 1;
    if (heap[parent]!.expiresAt <= heap[index]!.expiresAt) break;
    [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
    index = parent;
  }
}

/** Removes and returns the soonest record of a min-heap ordered by `expiresAt`. */
function heapPop(heap: ExpiryRecord[]): ExpiryRecord | undefined {
  const top = heap[0];
  const last = heap.pop();
  if (top === undefined || last === undefined || heap.length === 0) return top;

  heap[0] = last;
  let index = 0;

  for (;;) {
    const left = 2 * index + 1;
    const right = left + 1;
    let smallest = index;

    if (left < heap.length && heap[left]!.expiresAt < heap[smallest]!.expiresAt) smallest = left;
    if (right < heap.length && heap[right]!.expiresAt < heap[smallest]!.expiresAt) smallest = right;
    if (smallest === index) return top;

    [heap[smallest], heap[index]] = [heap[index]!, heap[smallest]!];
    index = smallest;
  }
}
