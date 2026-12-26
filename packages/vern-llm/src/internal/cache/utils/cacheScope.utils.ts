import {
  cacheScopeKey,
  type CacheScope,
  type MiddlewareStateBag,
} from '../../../types/middleware.js';

/**
 * Reads what `cacheScopeKey` holds. One that cannot be read shares with nobody and stores nothing.
 * The error is not logged, since it can hold what the scope is there to protect.
 */
export function readCacheScope(state: MiddlewareStateBag, own: string): CacheScope {
  const read = state.get(cacheScopeKey);
  if (read === undefined) return { join: '', store: true };

  try {
    return read();
  } catch {
    return { join: own, store: false };
  }
}
