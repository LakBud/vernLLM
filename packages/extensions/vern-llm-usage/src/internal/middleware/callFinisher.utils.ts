import { usageStateKey } from '../../logFields.js';
import { isThenable, type MaybePromise } from '../maybePromise.utils.js';
import { nanoToUsd } from '../pricing/charge.utils.js';
import { isCutOff, type CallRecorder, type CallSummary } from '../recorder/callRecorder.js';
import { attributionOf } from '../totals/attribution.utils.js';

import type { Amount } from '../../types/index.js';
import type { BudgetGate, Reservation, StoreWrite } from '../budgets/gate.js';
import type { BudgetWarnings } from '../budgets/warnings.js';
import type { CallInfo } from '../callInfo.js';
import type { Guard } from '../guard.utils.js';
import type { SavedSpend } from '../pricing/savedSpend.utils.js';
import type { TotalsRegistry } from '../totals/totalsRegistry.js';
import type { WireCallRequest } from 'vern-llm';

/** Everything `finish` needs to end one call. */
export interface Call {
  recorder: CallRecorder;
  request: Readonly<WireCallRequest>;
  ctx: CallInfo;
  /** `undefined` when no budget applies, or the store failed and the call went unmetered. */
  reservation: Reservation | undefined;
}

/** Whether the store applied the call's hold. When a retry could still apply it, `retry` does. */
export interface StoreOutcome {
  stored: boolean;
  /** Retries only the store write, with the amount of the first attempt. */
  retry?: () => MaybePromise<StoreOutcome>;
}

/** Nothing left to write: the store applied it, or there was no hold. */
const STORED: StoreOutcome = Object.freeze({ stored: true });

/** The store did not confirm it applied in full, so no retry can. */
const MISSING: StoreOutcome = Object.freeze({ stored: false });

export interface CallFinisher {
  /**
   * Ends the call once: publishes its cost, adds it to the totals, settles the hold and warns.
   * Never throws. The totals are counted once, whatever the store does.
   */
  finish(
    call: Call,
    cache: 'hit' | 'join' | undefined,
    unknownSpend: boolean,
    answer?: unknown,
  ): MaybePromise<StoreOutcome>;
  /**
   * Like `finish`, but when a `cachedCall` request this call started still runs for other callers,
   * ends it only once that request has, so its usage is counted. The spend then stays unknown only
   * if that request was cut off too.
   */
  finishAfterShared(...args: Parameters<CallFinisher['finish']>): MaybePromise<unknown>;
  /** Ends a stream's call when `finalResult` settles, observed on the side. */
  observeStream(
    call: Call,
    cache: 'hit' | 'join' | undefined,
    stream: { finalResult: PromiseLike<unknown> },
  ): void;
}

export interface CallFinisherDeps {
  guard: Guard;
  gate: BudgetGate;
  warnings: BudgetWarnings;
  registry: TotalsRegistry;
  savedSpend: SavedSpend;
  attribute: readonly string[];
}

/** What a store write leaves to do. Only a failed write can still be retried. */
function outcomeOf(result: StoreWrite, retry: () => MaybePromise<StoreOutcome>): StoreOutcome {
  switch (result) {
    case 'stored':
      return STORED;
    case 'failed':
      return { stored: false, retry };
    case 'missing':
      return MISSING;
  }
}

/** Publishes the call's cost for other middleware, with how full its budgets were. */
function publish({ ctx, reservation }: Call, summary: CallSummary, savedNanoUsd?: number): void {
  const budgetShare = reservation?.shares.reduce<number | undefined>(
    (highest, entry) => (highest === undefined ? entry.share : Math.max(highest, entry.share)),
    undefined,
  );
  ctx.state.set(usageStateKey, {
    ...summary,
    ...(budgetShare === undefined ? {} : { budgetShare }),
    ...(savedNanoUsd === undefined ? {} : { estimatedSavedUsd: nanoToUsd(savedNanoUsd) }),
  });
}

/** The larger of two amounts, per field. */
function atLeast(actual: Amount, floor: Amount): Amount {
  return {
    nanoUsd: Math.max(actual.nanoUsd, floor.nanoUsd),
    tokens: Math.max(actual.tokens, floor.tokens),
  };
}

export function createCallFinisher(deps: CallFinisherDeps): CallFinisher {
  const { guard, gate, warnings, registry, savedSpend, attribute } = deps;

  const finish: CallFinisher['finish'] = (call, cache, cutOff, answer) => {
    const { recorder, request, ctx, reservation } = call;
    if (recorder.done) return STORED;
    const unknownSpend = cutOff || recorder.costUnknown;

    guard(
      'commit',
      () => {
        // Not done yet, so this settles it.
        const fields = recorder.commit()!;

        // A hit or join made no provider call: estimate what it spared.
        const savedNanoUsd = cache ? savedSpend(request, answer, ctx) : undefined;
        publish(call, fields, savedNanoUsd);
        registry.add(
          {
            savedNanoUsd,
            snapshot: recorder.snapshot(),
            fallbackProvider: ctx.primaryProvider,
            fallbackModel: ctx.primaryModel,
            attribution: attributionOf(attribute, ctx.context),
            cache,
            unknownSpend,
          },
          Date.now(),
        );
      },
      undefined,
    );

    if (!reservation) return STORED;

    // No usage frees the hold, but a request cut off keeps it as spend. Synchronous with a
    // synchronous store, so a stream's warning lands before the logger's record.
    const { tableCharges, reportedCharges, unpricedCharges } = recorder.snapshot();
    const reported = tableCharges + reportedCharges + unpricedCharges > 0;
    const spent = unknownSpend ? atLeast(recorder.amount(), reservation.held) : recorder.amount();
    const write = (): MaybePromise<StoreOutcome> => {
      const written =
        reported || unknownSpend ? gate.settle(reservation, spent) : gate.release(reservation);
      // Set once the store has answered this write.
      let outcome: StoreOutcome | undefined;
      // Ends after the warning check, so its events land before an outer logger's record.
      const after = (result: StoreWrite): MaybePromise<StoreOutcome> => {
        outcome = outcomeOf(result, write);
        const warned = warnings.check(reservation.scopes, ctx);
        const answered = outcome;
        return isThenable(warned) ? Promise.resolve(warned).then(() => answered) : answered;
      };
      const ended = isThenable(written)
        ? (written as Promise<StoreWrite>).then(after)
        : after(written);
      return isThenable(ended) ? bounded(ended as Promise<StoreOutcome>) : ended;

      // While this write is unsettled a retry waits on it, since a second one would run beside it.
      function retryThis(pending: Promise<StoreOutcome>): MaybePromise<StoreOutcome> {
        if (!outcome) return bounded(pending);
        return outcome.retry ? outcome.retry() : outcome;
      }

      // A slow store must not hold back the call. The write and the check still run to their end.
      function bounded(pending: Promise<StoreOutcome>): Promise<StoreOutcome> {
        return gate.wait(pending, ctx.signal).then((end) => {
          if (end === 'timeout') {
            // Once the write has its outcome, only the warning check is left to wait for.
            const operation = reported || unknownSpend ? 'commit' : 'release';
            guard.report(
              outcome ? 'warning' : operation,
              new Error('usage store has not answered yet'),
            );
          }
          return outcome ?? { stored: false, retry: () => retryThis(pending) };
        });
      }
    };
    return write();
  };

  /** A stream that opened and then was cut off never reports the rest of its usage. */
  const cutStream = (call: Call, error: unknown): boolean =>
    call.recorder.streamed && isCutOff(error);

  const finishAfterShared: CallFinisher['finishAfterShared'] = (
    call,
    cache,
    unknownSpend,
    answer,
  ) => {
    const shared = call.ctx.sharedCall?.();
    if (!shared) return finish(call, cache, unknownSpend, answer);

    // What is known by now, for a log record written before the shared request ends.
    guard('publish', () => publish(call, call.recorder.summary()), undefined);
    void shared.then(
      () => finish(call, cache, false, answer),
      (error: unknown) => finish(call, cache, cutStream(call, error), answer),
    );
    return undefined;
  };

  const observeStream: CallFinisher['observeStream'] = (call, cache, stream) => {
    void stream.finalResult.then(
      (answer) => finishAfterShared(call, cache, false, answer),
      (error: unknown) => finishAfterShared(call, cache, cutStream(call, error)),
    );
  };

  return { finish, finishAfterShared, observeStream };
}
