import type { StreamChunk } from '../../../types/stream.js';
import type { UsageHooks } from '../../../types/usage.js';

/**
 * The shared work a caller started, or `undefined` once it has settled or been cancelled because
 * no caller is left waiting on it.
 */
export type SharedCallProbe = () => Promise<unknown> | undefined;

/**
 * Parameters for the caching core behind `cachedCall()`. Internal, so it can't leak into the public
 * types. `fn` runs only on a miss and receives the shared signal, which fires once every coalesced
 * caller has left; `signal` ends only this caller's wait.
 */
export interface InternalCacheParams<T> extends UsageHooks {
  cacheKey: string;
  ttl: number;
  fn: (sharedSignal: AbortSignal) => Promise<T>;
  signal?: AbortSignal;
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
  ttl: number;
  openStream: (
    sharedSignal: AbortSignal,
  ) => Promise<{ chunks: AsyncIterable<StreamChunk>; finalResult: Promise<T> }>;
  signal?: AbortSignal;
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
