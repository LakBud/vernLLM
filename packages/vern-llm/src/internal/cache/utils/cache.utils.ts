import type { CallMeta } from '../../../types/index.js';
import type { StreamChunk } from '../../../types/stream.js';
import type { UsageHooks } from '../../../types/usage.js';

/** Where the inner call writes its `CallMeta`, one per shared call and read by everyone on it. */
export type MetaHolder = { current?: CallMeta };

/**
 * The shared work a caller started, or `undefined` once it has settled or been cancelled because
 * no caller is left waiting on it.
 */
export type SharedCallProbe = () => Promise<unknown> | undefined;

/**
 * Parameters for the caching core behind `cachedCall()`. Internal, so it can't leak into the public
 * types. `cacheKey` is already resolved. `fn` runs only for the caller that starts the shared work
 * and receives the shared signal, which fires once every coalesced caller has left; `signal` ends
 * only this caller's wait.
 */
export interface InternalCacheParams<T> extends UsageHooks {
  cacheKey: string;
  /** `resolveKey` gave no key, so `cacheKey` is the raw one: nothing is read or written. */
  unresolved?: boolean;
  ttl: number;
  fn: (sharedSignal: AbortSignal, meta: MetaHolder) => Promise<T>;
  signal?: AbortSignal;
  /** Only callers with an equal `join` share running work. Empty or omitted: everyone on the key. */
  join?: string;
  /** Asked before this caller's own answer is written. Omitted: it is. See `cacheScopeKey`. */
  mayStore?: () => boolean;
  /** Told when this caller is bound to shared work, with the holder its `CallMeta` goes to. */
  onShared?: (meta: MetaHolder) => void;
  /** Told once, before any value is returned, when this caller ran no call of its own. */
  onOutcome?: (outcome: 'hit' | 'join') => void;
  /** Told when this caller's miss starts the shared work, which may outlive its wait. */
  onStart?: (shared: SharedCallProbe) => void;
  /**
   * Throws when this caller's own call could never be served. Runs before usage is reserved, and
   * never on a hit or join, which start no call.
   */
  assertCanRun?: () => void;
}

/**
 * Streaming counterpart to `InternalCacheParams`: `openStream` opens a live stream instead of
 * returning one value.
 */
export interface InternalCacheStreamParams<T> extends UsageHooks {
  cacheKey: string;
  /** As in `InternalCacheParams`. */
  unresolved?: boolean;
  ttl: number;
  openStream: (
    sharedSignal: AbortSignal,
    meta: MetaHolder,
  ) => Promise<{ chunks: AsyncIterable<StreamChunk>; finalResult: Promise<T> }>;
  signal?: AbortSignal;
  /** Only callers with an equal `join` share running work. Empty or omitted: everyone on the key. */
  join?: string;
  /** Asked before this caller's own answer is written. Omitted: it is. See `cacheScopeKey`. */
  mayStore?: () => boolean;
  /** Told when this caller is bound to shared work, with the holder its `CallMeta` goes to. */
  onShared?: (meta: MetaHolder) => void;
  /** Told once, before the stream is returned, when this caller ran no call of its own. */
  onOutcome?: (outcome: 'hit' | 'join') => void;
  /** Told when this caller's miss starts the shared work, which may outlive its wait. */
  onStart?: (shared: SharedCallProbe) => void;
  /**
   * Throws when this caller's own call could never be served. Runs before usage is reserved, and
   * never on a hit or join, which start no call.
   */
  assertCanRun?: () => void;
}
