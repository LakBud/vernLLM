import {
  createMiddlewareStateBag,
  type JsonValue,
  type MiddlewareStateBag,
  type WireCallRequest,
} from 'vern-llm';

import { usageStateKey, type UsageLogFields } from '../../logFields.js';
import { isPlainObject } from '../options/validate.utils.js';
import { nanoToUsd, reportedNanoUsd } from '../pricing/charge.utils.js';
import { chargeUsage } from '../recorder/applyEvent.utils.js';
import { CallRecorder } from '../recorder/callRecorder.js';

import type { Amount, ReserveInput, UsageHold, UsageReport } from '../../types/index.js';
import type { BudgetGate } from '../budgets/gate.js';
import type { CallInfo } from '../callInfo.js';
import type { Guard } from '../guard.utils.js';
import type { Call, CallFinisher } from '../middleware/callFinisher.utils.js';
import type { UsagePricer } from '../pricing/usagePricer.utils.js';

interface HoldState {
  call: Call;
  /** Where `finish` publishes the call's cost, read back for the caller. */
  state: MiddlewareStateBag;
  done: boolean;
}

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

function fail(field: string, rule: string): never {
  throw new TypeError(`usage: ${field} must be ${rule}`);
}

const COUNTS = ['reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

/** Rejects a report that would be counted as no spend. The message names the field, never its value. */
function checkReport(usage: UsageReport): void {
  if (!isPlainObject(usage)) fail('usage', 'an object');
  if (!isName(usage.model)) fail('usage.model', 'a non empty string');
  if (usage.provider !== undefined && !isName(usage.provider)) {
    fail('usage.provider', 'a non empty string');
  }
  for (const field of ['promptTokens', 'completionTokens'] as const) {
    if (!isAmount(usage[field])) fail(`usage.${field}`, 'a finite number of at least 0');
  }
  for (const field of COUNTS) {
    if (usage[field] !== undefined && !isAmount(usage[field])) {
      fail(`usage.${field}`, 'a finite number of at least 0');
    }
  }
  const byTtl = usage.cacheWriteTokensByTtl;
  if (byTtl !== undefined && (!isPlainObject(byTtl) || !Object.values(byTtl).every(isAmount))) {
    fail('usage.cacheWriteTokensByTtl', 'an object of finite numbers of at least 0');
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
    (!isPlainObject(request) || !Array.isArray(request.messages) || !isAmount(request.max_tokens))
  ) {
    fail('request', 'a request with messages and max_tokens');
  }
  if (estimate !== undefined) {
    if (!isPlainObject(estimate)) fail('estimate', 'an object');
    if (estimate.usd !== undefined && reportedNanoUsd(estimate.usd) === undefined) {
      fail('estimate.usd', 'a finite USD amount of at least 0');
    }
    if (estimate.tokens !== undefined && !isAmount(estimate.tokens)) {
      fail('estimate.tokens', 'a finite number of at least 0');
    }
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') fail('onEvent', 'a function');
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
  guard: Guard,
): { ctx: CallInfo; state: MiddlewareStateBag } {
  const primary = input.targets[0] as ReserveInput['targets'][number];
  const state = createMiddlewareStateBag();
  const ctx: CallInfo = {
    context: input.context,
    targets: input.targets,
    primaryProvider: primary.name,
    primaryModel: primary.model,
    // Never throws, like a VernLLM call's `emit`. Usage always sends data with its events.
    emit: (name, data) =>
      guard('onEvent', () => input.onEvent?.(name, data as JsonValue), undefined),
    state,
  };
  return { ctx, state };
}

/** `price`, `reserve`, `settle` and `release`, for calls made outside VernLLM. */
export function createStandalone(deps: StandaloneDeps) {
  const { guard, gate, finish, priceUsage } = deps;
  // Per instance, so a hold only ever settles against the store and totals it was reserved in.
  const holds = new WeakMap<UsageHold, HoldState>();

  const price = (usage: UsageReport): number | undefined => {
    checkReport(usage);
    const nanoUsd = reportedNanoUsd(usage.costUsd) ?? priceUsage(usage);
    return nanoUsd === undefined ? undefined : nanoToUsd(nanoUsd);
  };

  const reserve = async (input: ReserveInput): Promise<UsageHold> => {
    checkReserve(input);
    const { ctx, state } = callInfoOf(input, guard);
    const { request, fixed } = holdSizeOf(input, ctx.primaryModel);
    // Throws `budget_exceeded` like a call would, and then there is no hold to settle.
    const reservation = gate.active ? await gate.reserve(request, ctx, fixed) : undefined;

    const hold: UsageHold = Object.freeze({
      scopes: Object.freeze(reservation?.scopes.map((scope) => scope.label) ?? []),
    });
    const call = { recorder: new CallRecorder(), request, ctx, reservation };
    holds.set(hold, { call, state, done: false });
    return hold;
  };

  /** The hold's state the first time it is ended, else `undefined`. */
  const take = (hold: UsageHold, operation: string): HoldState | undefined => {
    const entry = holds.get(hold);
    if (!entry) {
      guard.report(operation, new TypeError('usage: hold must come from this instance'));
      return undefined;
    }
    if (entry.done) return undefined;
    entry.done = true;
    return entry;
  };

  /** Ends the call like a VernLLM call ends, and reads back the cost it published. */
  const end = async (entry: HoldState, unknownSpend: boolean): Promise<Partial<UsageLogFields>> => {
    await finish(entry.call, undefined, unknownSpend);
    return { ...entry.state.get(usageStateKey) };
  };

  const settle = async (hold: UsageHold, usage: UsageReport): Promise<Partial<UsageLogFields>> => {
    const entry = take(hold, 'settle');
    if (!entry) return {};

    const valid = guard('settle', () => (checkReport(usage), true), false);
    if (valid) {
      const provider = usage.provider ?? entry.call.ctx.primaryProvider;
      chargeUsage(entry.call.recorder, { ...usage, provider }, priceUsage, false);
    }
    // A report that cannot be read keeps the hold as spend, like an aborted stream.
    return end(entry, !valid);
  };

  const release = async (hold: UsageHold): Promise<Partial<UsageLogFields>> => {
    const entry = take(hold, 'release');
    return entry ? end(entry, false) : {};
  };

  return { price, reserve, settle, release };
}
