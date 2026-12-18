import type { Amount, Scope } from './budgets.js';

type MaybePromise<T> = T | Promise<T>;

/** Where budget spend and reservations live. The default is in memory, per process. */
export interface UsageStore {
  /**
   * Holds `amount` against every scope, or against none: if any scope would go over its limit
   * nothing is held and that scope comes back with what is left of it. On success `used` may
   * report, in the order of `scopes`, what each holds now, so a caller can tell how close it is to a
   * limit. `ttlMs` frees a reservation that is never settled.
   */
  reserve(
    scopes: readonly Scope[],
    amount: Amount,
    ttlMs: number,
  ): MaybePromise<
    | {
        ok: true;
        id: string;
        /** Each scope's spend plus holds after this reservation, in that scope's unit. */
        used?: readonly number[];
      }
    | { ok: false; scope: Scope; remaining: number }
  >;

  /**
   * Replaces the held estimate with what the call really spent. Return `false` when it cannot
   * confirm the spend reached every budget, such as a hold the store no longer has. Nothing, or
   * `true`, means it did, which a repeat of a commit that landed should still return.
   * A repeat for the same id must add nothing twice, since a failed write is retried with its id.
   */
  commit(id: string, actual: Amount): MaybePromise<void | boolean>;

  /** Frees a reservation without recording any spend. */
  release(id: string): MaybePromise<void>;

  /** What a scope has spent and has held for calls in flight. Zeros for a scope never used. */
  read(scope: Scope): MaybePromise<{ spent: Amount; reserved: Amount }>;
}
