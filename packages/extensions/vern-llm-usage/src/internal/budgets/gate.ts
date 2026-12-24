import { LLMError, type WireCallRequest } from 'vern-llm';

import { isThenable, type MaybePromise } from '../maybePromise.utils.js';
import { toPublicAmount } from '../pricing/charge.utils.js';
import { waitAtMost, type WaitEnd } from '../waitAtMost.utils.js';
import { holdEstimate } from './holdEstimate.utils.js';
import { matchBudgets, scopeOf } from './scopes.utils.js';

import type { BudgetShare } from '../../logFields.js';
import type { Amount, ResolvedConfig, Scope, UsageStore } from '../../types/index.js';
import type { CallInfo } from '../callInfo.js';
import type { Guard } from '../guard.utils.js';
import type { PriceTable } from '../pricing/priceTable.js';

/** A hold on the scopes a call falls under, and the id the store knows it by. */
export interface Reservation {
  id: string;
  scopes: readonly Scope[];
  /** What was held, so an aborted stream can count it as spend. */
  held: Amount;
  /** How full each budget was after this hold. Empty when the store reported no figures. */
  shares: readonly BudgetShare[];
}

type ReserveOutcome = Awaited<ReturnType<UsageStore['reserve']>>;

/** A limit the store can never reach, so it holds and records a soft scope without refusing it. */
const UNREACHABLE_LIMIT = Number.MAX_SAFE_INTEGER;

/** Frees a reservation that is never settled, such as one held by a process that died. */
const RESERVATION_TTL_MS = 10 * 60 * 1000;

/**
 * Holds an estimate against a call's budgets before it is sent, and settles it with the real spend.
 */
/**
 * How a store write ended. `failed` threw, so a retry can still apply it. `missing` means the
 * store did not confirm it applied in full, such as a hold it no longer had, so no retry can.
 */
export type StoreWrite = 'stored' | 'failed' | 'missing';

export class BudgetGate {
  /** Commits and releases the store has not answered yet, which a call may have stopped waiting for. */
  private readonly unanswered = new Set<Promise<StoreWrite>>();

  constructor(
    private readonly config: Pick<
      ResolvedConfig,
      'budgets' | 'onStoreError' | 'storeTimeoutMs' | 'timeZone'
    >,
    private readonly store: UsageStore,
    private readonly table: PriceTable,
    private readonly guard: Guard,
  ) {}

  /** Whether any budget is configured. */
  get active(): boolean {
    return this.config.budgets.length > 0;
  }

  /**
   * Holds the estimate against every budget the call falls under, or throws `budget_exceeded`.
   * `fixed` replaces the estimate from `request`.
   */
  async reserve(
    request: Readonly<WireCallRequest>,
    ctx: Pick<CallInfo, 'context' | 'targets' | 'emit' | 'signal'>,
    fixed?: Amount,
  ): Promise<Reservation | undefined> {
    // A gate failure follows `onStoreError`, like a failing store.
    let scopes: Scope[];
    let matches: ReturnType<typeof matchBudgets>;
    let estimate: Amount;
    try {
      const nowMs = Date.now();
      matches = matchBudgets(this.config.budgets, ctx.context);
      scopes = matches.map((match) => scopeOf(match, nowMs, this.config.timeZone));
      if (scopes.length === 0) return undefined;
      estimate = fixed ?? holdEstimate(request, ctx, this.table, this.guard);
    } catch (error) {
      this.guard.report('reserve', error);
      if (this.config.onStoreError === 'deny') throw this.unavailable(error);
      return undefined;
    }

    let outcome: ReserveOutcome;
    try {
      // The store checks the limit it is given. A soft scope keeps its real limit for warnings.
      const forStore = scopes.map((scope) =>
        scope.mode === 'soft' ? { ...scope, limit: UNREACHABLE_LIMIT } : scope,
      );
      const reserving = this.store.reserve(forStore, estimate, RESERVATION_TTL_MS);
      outcome = isThenable(reserving) ? await this.answerOf(reserving, ctx.signal) : reserving;
    } catch (error) {
      // The caller gave up, so there is no call for `onStoreError` to decide about.
      if (ctx.signal?.aborted) throw new LLMError('LLM request aborted', 'aborted');
      this.guard.report('reserve', error);
      if (this.config.onStoreError === 'deny') throw this.unavailable(error);
      return undefined;
    }

    if (!outcome.ok) {
      const { scope } = outcome;
      ctx.emit('usage.budget_exceeded', {
        v: 1,
        scope: scope.label,
        unit: scope.unit,
        limit: toPublicAmount(scope.unit, scope.limit),
        remaining: toPublicAmount(scope.unit, outcome.remaining),
        mode: 'hard',
        blocked: true,
      });
      throw new LLMError(`Budget exceeded: ${outcome.scope.label}`, 'quota_exceeded', {
        code: 'budget_exceeded',
      });
    }
    const shares = this.sharesOf(matches, scopes, outcome.used);
    return { id: outcome.id, scopes, held: estimate, shares };
  }

  /**
   * A pending reserve's answer, or a throw once the wait ends without one. A hold that lands after
   * that is released, since no call will settle it.
   */
  private async answerOf(
    reserving: PromiseLike<ReserveOutcome>,
    signal: AbortSignal | undefined,
  ): Promise<ReserveOutcome> {
    // Once, since some thenables run their query again on every `then`.
    const pending = Promise.resolve(reserving);
    const end = await this.wait(pending, signal);
    if (end === 'ended') return pending;

    void pending.then(
      (late) => (late.ok ? this.safely('release', () => this.store.release(late.id)) : undefined),
      (error: unknown) => this.guard.report('reserve', error),
    );
    throw new Error(`usage store did not answer within ${this.config.storeTimeoutMs}ms`);
  }

  /** Waits for a store call, for at most `storeTimeoutMs` and no longer than `signal`. */
  wait(pending: Promise<unknown>, signal: AbortSignal | undefined): Promise<WaitEnd> {
    return waitAtMost(pending, this.config.storeTimeoutMs, signal);
  }

  /** Each budget's share of its real limit, or nothing when the store did not report figures. */
  private sharesOf(
    matches: ReturnType<typeof matchBudgets>,
    scopes: readonly Scope[],
    used: readonly number[] | undefined,
  ): BudgetShare[] {
    if (!used || used.length !== scopes.length) return [];
    const shares: BudgetShare[] = [];
    for (const [index, scope] of scopes.entries()) {
      const amount = used[index];
      if (typeof amount !== 'number' || !Number.isFinite(amount) || scope.limit <= 0) continue;
      shares.push({
        key: (matches[index] as (typeof matches)[number]).budget.key,
        mode: scope.mode,
        share: amount / scope.limit,
      });
    }
    return shares;
  }

  private unavailable(cause: unknown): LLMError {
    return new LLMError('Usage budget store unavailable', 'quota_exceeded', {
      code: 'budget_exceeded',
      cause,
    });
  }

  /** Replaces the held estimate with the real spend. Never throws. */
  settle(reservation: Reservation, actual: Amount): MaybePromise<StoreWrite> {
    return this.safely('commit', () => this.store.commit(reservation.id, actual));
  }

  /** Frees the held estimate. Never throws. */
  release(reservation: Reservation): MaybePromise<StoreWrite> {
    return this.safely('release', () => this.store.release(reservation.id));
  }

  /** Waits for the writes the store has not answered yet. Never throws, and has no limit. */
  async flush(): Promise<void> {
    await Promise.all(this.unanswered);
  }

  /** Runs a store write, reporting what did not apply. */
  private safely(
    operation: string,
    run: () => MaybePromise<void | boolean>,
  ): MaybePromise<StoreWrite> {
    const done = (applied: void | boolean): StoreWrite => {
      if (applied !== false) return 'stored';
      this.guard.report(
        operation,
        new Error('usage store did not confirm the hold was applied in full'),
      );
      return 'missing';
    };
    const failed = (error: unknown): StoreWrite => {
      this.guard.report(operation, error);
      return 'failed';
    };
    try {
      const result = run();
      if (!isThenable(result)) return done(result);

      const writing = Promise.resolve(result).then(done, failed);
      this.unanswered.add(writing);
      void writing.then(() => this.unanswered.delete(writing));
      return writing;
    } catch (error) {
      return failed(error);
    }
  }
}
