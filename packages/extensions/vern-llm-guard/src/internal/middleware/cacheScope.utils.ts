import { createHmac, randomUUID } from 'node:crypto';
import { cacheScopeKey, type MiddlewareStateBag } from 'vern-llm';

import type { CheckError } from '../../types/index.js';
import type { CompiledCheck, CompiledChecks } from '../../types/resolvedConfig.js';
import type { CallState } from './state.js';

/**
 * Whether a check can keep something from a target or a caller: it is enforced, it redacts or
 * blocks, and it reads the request. One that runs alongside the call only refuses the answer.
 */
function keepsIn(check: CompiledCheck): boolean {
  return (
    !check.audit &&
    !check.parallel &&
    check.action !== 'label' &&
    // `sources` holds request roles, `output`, or both.
    [...check.sources].some((source) => source !== 'output')
  );
}

/** Whether the guard failed itself, or a check that keeps something in did and fails open. */
export function failedOpen(compiled: CompiledChecks, errors: readonly CheckError[]): boolean {
  return errors.some(
    ({ check: id }) =>
      id === undefined || compiled.checks.some((check) => check.id === id && keepsIn(check)),
  );
}

/**
 * The guarded values a request has to have in common with another for the two to share one running
 * call, when a target can be given one. Empty when anyone may share. A keyed hash, so it tells
 * nothing about the values.
 */
function joinOf({ compiled, tokens }: CallState, key: Uint8Array): string {
  const canBeSentRaw =
    !compiled.failClosed ||
    compiled.checks.some(
      (check) => keepsIn(check) && (check.redactFor !== undefined || !check.failClosed),
    );
  if (!canBeSentRaw || tokens.byValue.size === 0) return '';

  return createHmac('sha256', key)
    .update(JSON.stringify([...tokens.byValue.keys()].sort()))
    .digest('base64url');
}

/** The scope of a call the guard could not scan: nobody shares it, and nothing is stored. */
export function closeScope(state: MiddlewareStateBag): void {
  const join = randomUUID();
  state.set(cacheScopeKey, () => ({ join, store: false }));
}

/** The scope of a scanned call. It reads `state` when asked, so it knows of every attempt since. */
export function openScope(bag: MiddlewareStateBag, state: CallState, key: Uint8Array): void {
  // A scan that let something through cannot say which values the request holds.
  const join = state.exposed ? randomUUID() : joinOf(state, key);
  bag.set(cacheScopeKey, () => ({ join, store: !state.exposed }));
}
