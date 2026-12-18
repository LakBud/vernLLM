import { usageStateKey } from '../../logFields.js';

import type { UsageSettlement } from '../../types/index.js';
import type { MaybePromise } from '../maybePromise.utils.js';
import type { Call, CallFinisher, StoreOutcome } from '../middleware/callFinisher.utils.js';
import type { MiddlewareStateBag } from 'vern-llm';

export interface HoldState {
  call: Call;
  /** Where `finish` publishes the call's cost, read back for the caller. */
  state: MiddlewareStateBag;
  done: boolean;
  /** Whether the store has applied the end of the hold. */
  stored: boolean;
  /** Set while a retry could still apply it. */
  retry?: StoreOutcome['retry'];
  /** The store write in flight. Every caller awaits this one, so a hold never writes twice at once. */
  pending?: Promise<StoreOutcome>;
}

/** What asking again resolves to once the store has applied the hold. */
const NOTHING_TO_STORE: UsageSettlement = Object.freeze({
  fields: Object.freeze({}),
  stored: true,
});

/** What asking again resolves to once the store can no longer apply the hold. */
export const NEVER_STORED: UsageSettlement = Object.freeze({
  fields: Object.freeze({}),
  stored: false,
});

/**
 * Runs the hold's store write and keeps it as `pending` until it ends, so callers meanwhile join
 * it. Its outcome is written to the hold before it is cleared, so a later caller reads it there.
 * Only called with nothing in flight: `endHold` runs once, and `retryHold` joins `pending` first.
 */
function startWrite(
  entry: HoldState,
  write: () => MaybePromise<StoreOutcome>,
): Promise<StoreOutcome> {
  entry.pending = Promise.resolve(write())
    .then((outcome) => {
      entry.stored = outcome.stored;
      entry.retry = outcome.retry;
      return outcome;
    })
    .finally(() => {
      entry.pending = undefined;
    });
  return entry.pending;
}

/** Ends the call like a VernLLM call ends, and reads back the cost it published. */
export async function endHold(
  entry: HoldState,
  finish: CallFinisher['finish'],
  unknownSpend: boolean,
): Promise<UsageSettlement> {
  entry.done = true;
  const outcome = await startWrite(entry, () => finish(entry.call, undefined, unknownSpend));
  return { fields: { ...entry.state.get(usageStateKey) }, stored: outcome.stored };
}

/** Answers for a hold already ended: joins its write in flight, or retries one that failed. */
export async function retryHold(entry: HoldState): Promise<UsageSettlement> {
  if (entry.pending) return { fields: {}, stored: (await entry.pending).stored };
  if (!entry.retry) return entry.stored ? NOTHING_TO_STORE : NEVER_STORED;
  const outcome = await startWrite(entry, entry.retry);
  return { fields: {}, stored: outcome.stored };
}
