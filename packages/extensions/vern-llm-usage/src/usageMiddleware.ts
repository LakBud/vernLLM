import {
  createMiddlewareRef,
  createStateKey,
  isStreamResult,
  type CallResult,
  type MiddlewareStateBag,
  type VernLLMMiddleware,
} from 'vern-llm';

import { BudgetGate, type Reservation } from './internal/budgets/gate.js';
import { createRemaining } from './internal/budgets/remaining.utils.js';
import { BudgetWarnings } from './internal/budgets/warnings.js';
import { createGuard } from './internal/guard.utils.js';
import { createCallFinisher } from './internal/middleware/callFinisher.utils.js';
import { normalizeOptions } from './internal/options/normalizeOptions.utils.js';
import { createCostFor } from './internal/pricing/costFor.utils.js';
import { PriceTable } from './internal/pricing/priceTable.js';
import { createSavedSpend } from './internal/pricing/savedSpend.utils.js';
import { warnIfPricesStale } from './internal/pricing/stalePrices.utils.js';
import { createUsagePricer } from './internal/pricing/usagePricer.utils.js';
import { applyEvent, isFinalUsage } from './internal/recorder/applyEvent.utils.js';
import { CallRecorder } from './internal/recorder/callRecorder.js';
import { createStandalone } from './internal/standalone/holds.js';
import { TotalsRegistry } from './internal/totals/totalsRegistry.js';
import { usageBudgetKey } from './logFields.js';
import { memoryUsageStore } from './stores/memoryUsageStore.js';

import type {
  AttributionFilter,
  BudgetStatus,
  CostFor,
  ReserveInput,
  TotalsOptions,
  UsageHold,
  UsageMiddlewareOptions,
  UsageReport,
  UsageSettlement,
  UsageTotals,
} from './types/index.js';

/** One module level ref, so registering two instances hits the core's duplicate ref check. */
export const usageMiddlewareRef = createMiddlewareRef('usage');

/** The middleware to register, and the reads that belong to this instance. */
export interface UsageMiddleware extends VernLLMMiddleware {
  /**
   * What the calls in the current window spent, summed over those that match `filter`: attributed
   * context keys and their values. Synchronous, from in process counters, so with a shared store
   * it covers this process only.
   */
  totals(filter?: AttributionFilter, options?: TotalsOptions): UsageTotals;

  /**
   * The most `request` could cost on `target`, in USD: the figure a budget holds before the call.
   * `undefined` when the target's model has no price. For a router to weigh targets by cost.
   */
  costFor: CostFor;

  /**
   * Each budget that applies to `filter` with what is left of it. Asynchronous, since budgets live
   * in the store. A budget whose key `filter` lacks does not appear.
   */
  remaining(filter: AttributionFilter): Promise<BudgetStatus[]>;

  /** USD for one usage report, or `undefined` when its model has no price. */
  price(usage: UsageReport): number | undefined;

  /** Holds an estimate for a call made outside VernLLM. Throws `budget_exceeded` like a call. */
  reserve(input: ReserveInput): Promise<UsageHold>;

  /**
   * Replaces the hold with the spend, or keeps it without `usage`, and counts the call. Never
   * throws. Call again with the same hold to retry a store write that failed.
   */
  settle(hold: UsageHold, usage?: UsageReport): Promise<UsageSettlement>;

  /** Frees the hold with no spend, and still counts the call. Never throws, and retries like `settle`. */
  release(hold: UsageHold): Promise<UsageSettlement>;

  /**
   * Waits for the budget writes that calls stopped waiting for after `storeTimeoutMs`. Await it
   * before the process exits, or that spend can be lost. Never throws, and a write that fails is
   * logged. It waits as long as the store takes, so give it a limit of your own.
   */
  flush(): Promise<void>;
}

export function usageMiddleware(options: UsageMiddlewareOptions): UsageMiddleware {
  const config = normalizeOptions(options);
  const guard = createGuard(config.logger);
  const table = new PriceTable(config);
  const store =
    config.store ??
    memoryUsageStore({ onWarning: guard.warn, failClosed: config.onStoreError === 'deny' });
  const gate = new BudgetGate(config, store, table, guard);
  const warnings = new BudgetWarnings(config.warnAt, store, guard);
  const registry = new TotalsRegistry(config.maxSeries, config.timeZone, (message) =>
    guard.warn(message),
  );
  const priceUsage = createUsagePricer(table, guard);
  const { finish, finishAfterShared, observeStream } = createCallFinisher({
    guard,
    gate,
    warnings,
    registry,
    savedSpend: createSavedSpend(table, guard),
    attribute: config.attribute,
  });

  const standalone = createStandalone({ guard, gate, finish, priceUsage });

  warnIfPricesStale(config, guard);

  // Created per factory call, so it can never collide with another instance or a user key.
  const recorderKey = createStateKey<Map<number, CallRecorder>>('usage.recorder');

  // Chains share `state`, so each `wrap` keeps its own recorder. A chain started inside `wrap` has
  // none, and nothing says which chain started it, so it may belong to any call still running.
  const recordersFor = (state: MiddlewareStateBag, chain = 0): CallRecorder[] => {
    const recorders = state.get(recorderKey);
    if (!recorders) return [];
    const own = recorders.get(chain);
    return own ? [own] : [...recorders.values()].filter((recorder) => !recorder.done);
  };

  // No `enabled` on purpose: a function `enabled` makes the core deliver `onEvent`
  // asynchronously, and the charge relies on `usage` landing before the call finishes.
  return {
    name: 'usage',
    ref: usageMiddlewareRef,
    // Inside the logger (outermost), and outside any router at position 0.
    position: -50,

    wrap: async (request, next, ctx) => {
      const recorder = new CallRecorder();

      // Throws `budget_exceeded` before any provider is contacted.
      const reservation: Reservation | undefined = gate.active
        ? await gate.reserve(request, ctx)
        : undefined;
      // After the reserve, so a refused call is never reported to.
      guard(
        'registerRecorder',
        () => {
          const recorders = ctx.state.get(recorderKey) ?? new Map<number, CallRecorder>();
          ctx.state.set(recorderKey, recorders.set(ctx.chain ?? 0, recorder));
        },
        undefined,
      );
      // Before `next()`, so anything inside usage can see how full the call's budgets are.
      if (reservation && reservation.shares.length > 0) {
        guard('shareBudgets', () => ctx.state.set(usageBudgetKey, reservation.shares), undefined);
      }
      const call = { recorder, request, ctx, reservation };

      let result: CallResult;
      try {
        result = await next();
      } catch (error) {
        // A rejected call can still have spent tokens, reported as `usage_failure`.
        await finishAfterShared(call, undefined, false);
        // The exact error `next` threw, so callers see what they would without this entry.
        throw error;
      }

      // Spend of any other chain is reported apart, as spend on results that were not returned.
      guard('keepChain', () => recorder.keep(result.meta?.chain ?? 0), undefined);

      if (isStreamResult(result.value)) {
        // A stream's usage arrives while it is read, so the call ends when `finalResult` settles.
        // This runs before any outer middleware's observer, since this `wrap` returns first.
        observeStream(call, result.cache, result.value);
        return result;
      }

      await finishAfterShared(call, result.cache, false, result.value);
      return result;
    },

    // Runs once per provider request, after the limiter.
    dispatch: (_request, next, ctx) => {
      const recorders = guard('trackRequest', () => recordersFor(ctx.state, ctx.chain), []);
      // An attempt already aborted sends nothing.
      if (ctx.signal?.aborted) return next();
      // Followed by every call it may belong to, so a cut off keeps each hold that may be billed.
      return recorders.reduce(
        (send, recorder) => () => recorder.track(send, ctx.streaming === true, ctx.chain),
        next,
      )();
    },

    onEvent: (event, ctx) => {
      guard(
        'handleEvent',
        () => {
          if (!ctx) return;
          const recorders = recordersFor(ctx.state, ctx.chain);
          // Every call that followed the stream learns that its cost is known.
          if (isFinalUsage(event)) {
            for (const follower of recorders) follower.streamReported(ctx.chain);
          }
          // A cost is charged once: to the call that returned this chain, else the latest one.
          const recorder =
            recorders.find((candidate) => candidate.returned(ctx.chain)) ?? recorders.pop();
          if (recorder) applyEvent(recorder, event, priceUsage);
        },
        undefined,
      );
    },

    costFor: createCostFor(table, guard),

    totals: (filter = {}, totalsOptions = {}) => registry.read(filter, totalsOptions, Date.now()),

    remaining: createRemaining(config, store),

    flush: () => gate.flush(),

    ...standalone,
  };
}
