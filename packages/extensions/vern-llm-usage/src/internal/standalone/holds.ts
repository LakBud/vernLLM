import {
  createMiddlewareStateBag,
  type JsonValue,
  type MiddlewareStateBag,
  type WireCallRequest,
} from 'vern-llm';

import { usageStateKey } from '../../logFields.js';
import { isPlainObject } from '../options/validate.utils.js';
import { nanoToUsd, reportedNanoUsd } from '../pricing/charge.utils.js';
import { chargeUsage } from '../recorder/applyEvent.utils.js';
import { CallRecorder } from '../recorder/callRecorder.js';

import type {
  Amount,
  ReserveInput,
  UsageHold,
  UsageReport,
  UsageSettlement,
} from '../../types/index.js';
import type { BudgetGate } from '../budgets/gate.js';
import type { CallInfo } from '../callInfo.js';
import type { Guard } from '../guard.utils.js';
import type { MaybePromise } from '../maybePromise.utils.js';
import type { Call, CallFinisher, StoreOutcome } from '../middleware/callFinisher.utils.js';
import type { UsagePricer } from '../pricing/usagePricer.utils.js';

interface HoldState {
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

/** What an operation that changes nothing resolves to. */
const NOTHING_TO_STORE: UsageSettlement = Object.freeze({
  fields: Object.freeze({}),
  stored: true,
});

/** What asking again resolves to once the store can no longer apply the hold. */
const NEVER_STORED: UsageSettlement = Object.freeze({
  fields: Object.freeze({}),
  stored: false,
});

export interface StandaloneDeps {
  guard: Guard;
  gate: BudgetGate;
  finish: CallFinisher['finish'];
  priceUsage: UsagePricer;
}

/** The smallest hold, so a budget used up to its limit still blocks. `settle` replaces it. */
const SMALLEST: Amount = { nanoUsd: 1, tokens: 1 };

const isName = (value: unknown): boolean => typeof value === 'string' && value !== '';
const isAmount = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
/** A token count a store can add exactly. */
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const COUNT_RULE = 'a whole number of at least 0 in the safe integer range';

function fail(field: string, rule: string): never {
  throw new TypeError(`usage: ${field} must be ${rule}`);
}

const COUNTS = ['reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

/**
 * Rejects a report that would be counted as no spend, or that a store could not add exactly. The
 * message names the field, never its value.
 */
function checkReport(usage: UsageReport): void {
  if (!isPlainObject(usage)) fail('usage', 'an object');
  if (!isName(usage.model)) fail('usage.model', 'a non empty string');
  if (usage.provider !== undefined && !isName(usage.provider)) {
    fail('usage.provider', 'a non empty string');
  }
  for (const field of ['promptTokens', 'completionTokens'] as const) {
    if (!isCount(usage[field])) fail(`usage.${field}`, COUNT_RULE);
  }
  // The pair is what a token budget adds, so it has to fit too.
  if (!Number.isSafeInteger(usage.promptTokens + usage.completionTokens)) {
    fail('usage.promptTokens plus usage.completionTokens', 'in the safe integer range');
  }
  for (const field of COUNTS) {
    if (usage[field] !== undefined && !isCount(usage[field])) fail(`usage.${field}`, COUNT_RULE);
  }
  const byTtl = usage.cacheWriteTokensByTtl;
  if (byTtl !== undefined && (!isPlainObject(byTtl) || !Object.values(byTtl).every(isCount))) {
    fail('usage.cacheWriteTokensByTtl', `an object of counts, each ${COUNT_RULE}`);
  }
  if (usage.costUsd !== undefined && reportedNanoUsd(usage.costUsd) === undefined) {
    fail('usage.costUsd', 'a finite USD amount of at least 0');
  }
}

function checkReserve(input: ReserveInput): void {
  if (!isPlainObject(input)) fail('the input', 'an object');
  const { targets, context, request, estimate, onEvent } = input;
  if (!Array.isArray(targets) || targets.length === 0) fail('targets', 'a non empty array');
  for (const target of targets) {
    if (!isPlainObject(target) || !isName(target.name) || !isName(target.model)) {
      fail('targets', 'entries with a non empty name and model');
    }
  }
  if (context !== undefined && !isPlainObject(context)) fail('context', 'a plain object');
  if (
    request !== undefined &&
    (!isPlainObject(request) || !Array.isArray(request.messages) || !isCount(request.max_tokens))
  ) {
    fail('request', 'a request with messages and max_tokens');
  }
  if (estimate !== undefined) {
    if (!isPlainObject(estimate)) fail('estimate', 'an object');
    if (estimate.usd !== undefined && reportedNanoUsd(estimate.usd) === undefined) {
      fail('estimate.usd', 'a finite USD amount of at least 0');
    }
    if (
      estimate.tokens !== undefined &&
      !(isAmount(estimate.tokens) && Number.isSafeInteger(Math.ceil(estimate.tokens)))
    ) {
      fail('estimate.tokens', 'a number of at least 0 in the safe integer range');
    }
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') fail('onEvent', 'a function');
}

/**
 * Freezes `value` and everything in it, each object once. A clone keeps shared references and
 * cycles, so `seen` stops both from being walked again.
 */
function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'object' && value !== null && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

/**
 * A frozen copy of the context, so budgets, totals and attribution all read the one it had at
 * reserve time, even if the caller reuses the object for another call.
 */
function snapshotOf(context: ReserveInput['context']): ReserveInput['context'] {
  if (context === undefined) return undefined;
  try {
    return deepFreeze(structuredClone(context));
  } catch {
    return fail('context', 'a plain JSON object');
  }
}

/** `estimate` as the integers a store holds. A field left out holds nothing. */
function amountOf(estimate: NonNullable<ReserveInput['estimate']>): Amount {
  return {
    nanoUsd: reportedNanoUsd(estimate.usd ?? 0) as number,
    tokens: Math.ceil(estimate.tokens ?? 0),
  };
}

/** A request with nothing to estimate, for a hold sized another way. */
const emptyRequest = (model: string): Readonly<WireCallRequest> => ({
  model,
  max_tokens: 0,
  messages: [],
});

/**
 * What the hold is sized from: the request, and the amount that replaces its estimate. Without a
 * request or an estimate there is nothing to size, so the smallest amount is held.
 */
function holdSizeOf(input: ReserveInput, model: string) {
  if (input.estimate) {
    return { request: input.request ?? emptyRequest(model), fixed: amountOf(input.estimate) };
  }
  if (input.request) return { request: input.request, fixed: undefined };
  return { request: emptyRequest(model), fixed: SMALLEST };
}

/** The `CallInfo` a VernLLM call would carry, and the state bag `finish` publishes the cost to. */
function callInfoOf(
  input: ReserveInput,
  context: ReserveInput['context'],
  guard: Guard,
): { ctx: CallInfo; state: MiddlewareStateBag } {
  const primary = input.targets[0] as ReserveInput['targets'][number];
  const state = createMiddlewareStateBag();
  const ctx: CallInfo = {
    context,
    targets: input.targets,
    primaryProvider: primary.name,
    primaryModel: primary.model,
    // Never throws, like a VernLLM call's `emit`. Usage always sends data with its events.
    emit: (name, data) =>
      guard(
        'onEvent',
        () => {
          const result: unknown = input.onEvent?.(name, data as JsonValue);
          // An async handler rejects later, so that is reported too, without waiting for it.
          const then = (result as { then?: unknown } | null | undefined)?.then;
          if (typeof then === 'function') {
            then.call(result, undefined, (error: unknown) => guard.report('onEvent', error));
          }
        },
        undefined,
      ),
    state,
  };
  return { ctx, state };
}

/** `price`, `reserve`, `settle` and `release`, for calls made outside VernLLM. */
export function createStandalone(deps: StandaloneDeps) {
  const { guard, gate, finish, priceUsage } = deps;
  // Per instance, so a hold only ever settles against the store and totals it was reserved in.
  const holds = new WeakMap<UsageHold, HoldState>();

  /** The nano dollar charge of a readable report, never one a store could not add exactly. */
  const chargeOf = (usage: UsageReport): number | undefined => {
    checkReport(usage);
    const nanoUsd = reportedNanoUsd(usage.costUsd) ?? priceUsage(usage);
    if (nanoUsd !== undefined && !Number.isSafeInteger(nanoUsd)) {
      fail('usage', 'counts small enough to price exactly');
    }
    return nanoUsd;
  };

  const price = (usage: UsageReport): number | undefined => {
    const nanoUsd = chargeOf(usage);
    return nanoUsd === undefined ? undefined : nanoToUsd(nanoUsd);
  };

  const reserve = async (input: ReserveInput): Promise<UsageHold> => {
    checkReserve(input);
    const { ctx, state } = callInfoOf(input, snapshotOf(input.context), guard);
    const { request, fixed } = holdSizeOf(input, ctx.primaryModel);
    // Throws `budget_exceeded` like a call would, and then there is no hold to settle.
    const reservation = gate.active ? await gate.reserve(request, ctx, fixed) : undefined;

    const hold: UsageHold = Object.freeze({
      scopes: Object.freeze(reservation?.scopes.map((scope) => scope.label) ?? []),
    });
    const call = { recorder: new CallRecorder(), request, ctx, reservation };
    holds.set(hold, { call, state, done: false, stored: false });
    return hold;
  };

  /**
   * Runs one store write for the hold, or joins the one in flight. Its outcome is written to the
   * hold before it is cleared, so a caller that comes later reads it from the hold.
   */
  const writeOnce = (
    entry: HoldState,
    write: () => MaybePromise<StoreOutcome>,
  ): Promise<StoreOutcome> => {
    entry.pending ??= Promise.resolve(write())
      .then((outcome) => {
        entry.stored = outcome.stored;
        entry.retry = outcome.retry;
        return outcome;
      })
      .finally(() => {
        entry.pending = undefined;
      });
    return entry.pending;
  };

  /** Retries a store write that failed, else reports a hold from elsewhere. */
  const again = async (hold: UsageHold, operation: string): Promise<UsageSettlement> => {
    const entry = holds.get(hold);
    if (!entry) {
      guard.report(operation, new TypeError('usage: hold must come from this instance'));
      return { fields: {}, stored: false };
    }
    // A write in flight, the first or a retry, answers for this call too.
    if (entry.pending) return { fields: {}, stored: (await entry.pending).stored };
    if (!entry.retry) return entry.stored ? NOTHING_TO_STORE : NEVER_STORED;
    const outcome = await writeOnce(entry, entry.retry);
    return { fields: {}, stored: outcome.stored };
  };

  /** Ends the call like a VernLLM call ends, and reads back the cost it published. */
  const end = async (entry: HoldState, unknownSpend: boolean): Promise<UsageSettlement> => {
    entry.done = true;
    const outcome = await writeOnce(entry, () => finish(entry.call, undefined, unknownSpend));
    return { fields: { ...entry.state.get(usageStateKey) }, stored: outcome.stored };
  };

  const settle = async (hold: UsageHold, usage?: UsageReport): Promise<UsageSettlement> => {
    const entry = holds.get(hold);
    if (!entry || entry.done) return again(hold, 'settle');
    // No report means the spend is unknown, which is not the same as a measured zero.
    if (usage === undefined) return end(entry, true);

    // Checked, copied and charged as one, so nothing the report does can escape or charge twice.
    const charged = guard(
      'settle',
      () => {
        // Each field read once, inherited ones too. Only a missing provider gets the default, before
        // pricing, so a provider's own price applies; an explicit null is checked as it is.
        const provider = usage.provider;
        const report: UsageReport = {
          model: usage.model,
          provider: provider === undefined ? entry.call.ctx.primaryProvider : provider,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          reasoningTokens: usage.reasoningTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          cacheWriteTokensByTtl: usage.cacheWriteTokensByTtl,
          costUsd: usage.costUsd,
        };
        const nanoUsd = chargeOf(report);
        chargeUsage(entry.call.recorder, report, () => nanoUsd, false);
        return true;
      },
      false,
    );
    // A report that cannot be read keeps the hold as spend, like an aborted stream.
    return end(entry, !charged);
  };

  const release = async (hold: UsageHold): Promise<UsageSettlement> => {
    const entry = holds.get(hold);
    return !entry || entry.done ? again(hold, 'release') : end(entry, false);
  };

  return { price, reserve, settle, release };
}
