import {
  createMiddlewareStateBag,
  type JsonValue,
  type MiddlewareStateBag,
  type WireCallRequest,
} from 'vern-llm';

import { isPlainObject } from '../options/validate.utils.js';
import { reportedNanoUsd } from '../pricing/charge.utils.js';
import { fail, isAmount, isCount, isName } from './checks.utils.js';

import type { Amount, ReserveInput } from '../../types/index.js';
import type { CallInfo } from '../callInfo.js';
import type { Guard } from '../guard.utils.js';

/** The smallest hold, so a budget used up to its limit still blocks. `settle` replaces it. */
const SMALLEST: Amount = { nanoUsd: 1, tokens: 1 };

function checkTargets(targets: unknown): void {
  if (!Array.isArray(targets) || targets.length === 0) fail('targets', 'a non empty array');
  for (const target of targets) {
    if (!isPlainObject(target) || !isName(target.name) || !isName(target.model)) {
      fail('targets', 'entries with a non empty name and model');
    }
  }
}

function checkEstimate(estimate: ReserveInput['estimate']): void {
  if (estimate === undefined) return;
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

export function checkReserve(input: ReserveInput): void {
  if (!isPlainObject(input)) fail('the input', 'an object');
  const { targets, context, request, estimate, onEvent } = input;
  checkTargets(targets);
  if (context !== undefined && !isPlainObject(context)) fail('context', 'a plain object');
  if (
    request !== undefined &&
    (!isPlainObject(request) || !Array.isArray(request.messages) || !isCount(request.max_tokens))
  ) {
    fail('request', 'a request with messages and max_tokens');
  }
  checkEstimate(estimate);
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

/** A request with nothing to estimate, for a hold sized another way. */
const emptyRequest = (model: string): Readonly<WireCallRequest> => ({
  model,
  max_tokens: 0,
  messages: [],
});

/**
 * What the hold is sized from: the request, and the amount that replaces its estimate. Without a
 * request or an estimate there is nothing to size, so the smallest amount is held. A field left
 * out of `estimate` holds nothing.
 */
export function holdSizeOf(
  input: ReserveInput,
  model: string,
): { request: Readonly<WireCallRequest>; fixed: Amount | undefined } {
  const { estimate, request } = input;
  if (estimate) {
    const fixed = {
      nanoUsd: reportedNanoUsd(estimate.usd ?? 0) as number,
      tokens: Math.ceil(estimate.tokens ?? 0),
    };
    return { request: request ?? emptyRequest(model), fixed };
  }
  return request
    ? { request, fixed: undefined }
    : { request: emptyRequest(model), fixed: SMALLEST };
}

/** A handler that never throws, like a VernLLM call's `emit`, async rejections reported too. */
function emitterOf(onEvent: ReserveInput['onEvent'], guard: Guard): CallInfo['emit'] {
  return (name, data) =>
    guard(
      'onEvent',
      () => {
        // Usage always sends data with its events.
        const result: unknown = onEvent?.(name, data as JsonValue);
        const then = (result as { then?: unknown } | null | undefined)?.then;
        if (typeof then === 'function') {
          then.call(result, undefined, (error: unknown) => guard.report('onEvent', error));
        }
      },
      undefined,
    );
}

/** The `CallInfo` a VernLLM call would carry, and the state bag `finish` publishes the cost to. */
export function callInfoOf(
  input: ReserveInput,
  guard: Guard,
): { ctx: CallInfo; state: MiddlewareStateBag } {
  const primary = input.targets[0] as ReserveInput['targets'][number];
  const state = createMiddlewareStateBag();
  const ctx: CallInfo = {
    context: snapshotOf(input.context),
    targets: input.targets,
    primaryProvider: primary.name,
    primaryModel: primary.model,
    emit: emitterOf(input.onEvent, guard),
    state,
  };
  return { ctx, state };
}
