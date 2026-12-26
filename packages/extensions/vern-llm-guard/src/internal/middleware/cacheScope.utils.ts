import { createHmac, randomUUID } from 'node:crypto';
import { cacheScopeKey, type MiddlewareStateBag } from 'vern-llm';

import { isImage } from '../segments/isImage.utils.js';
import { requestSegments } from '../segments/requestSegments.utils.js';
import { tokenizeKnown } from '../tokens/tokens.js';

import type { CheckError } from '../../types/index.js';
import type { CompiledCheck, CompiledChecks } from '../../types/resolvedConfig.js';
import type { InputSegment } from '../segments/types.js';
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
 * Whether a check that keeps something in is asked again for each attempt, so it may then find a
 * value it missed, or miss one it found.
 */
function asksAgain(compiled: CompiledChecks): boolean {
  return compiled.checks.some((check) => keepsIn(check) && check.callView);
}

/**
 * What a request has to have in common with another for the two to share one running call: the
 * guarded values, when a target can be given one, and all its text when they may not be known yet.
 * Empty when anyone may share. A keyed hash, so it tells nothing about what it was made from.
 */
function joinOf(
  { compiled, tokens }: CallState,
  key: Uint8Array,
  segments: readonly InputSegment[],
): string {
  const canBeSentRaw =
    !compiled.failClosed ||
    compiled.checks.some(
      (check) => keepsIn(check) && (check.redactFor !== undefined || !check.failClosed),
    );
  const values = canBeSentRaw ? [...tokens.byValue.keys()].sort() : [];
  const same = asksAgain(compiled) ? segments : values;
  if (same.length === 0) return '';

  return createHmac('sha256', key).update(JSON.stringify(same)).digest('base64url');
}

/**
 * Whether an attempt sent a value that a scan of this call found, before or since, or that a scan
 * still running may find. Only a check that is asked again, for an attempt or by a rerun, can miss
 * one.
 */
function mayHaveSentKnown({ compiled, runs: { known, scanning }, sent }: CallState): boolean {
  if (scanning > 0) return true;
  if (!asksAgain(compiled) && known.length === 1) return false;

  const kept = compiled.checks.filter(keepsIn);
  return sent.some((messages) =>
    requestSegments(messages).segments.some(
      (segment) =>
        !isImage(segment) &&
        kept.some((check) => check.sources.has(segment.source)) &&
        known.some((tokens) => tokenizeKnown(segment.text, tokens) !== segment.text),
    ),
  );
}

/** The scope of a call the guard could not scan: nobody shares it, and nothing is stored. */
export function closeScope(state: MiddlewareStateBag): void {
  const join = randomUUID();
  state.set(cacheScopeKey, () => ({ join, store: false }));
}

/** The scope of a scanned call. It reads `state` when asked, so it knows of every attempt since. */
export function openScope(
  bag: MiddlewareStateBag,
  state: CallState,
  key: Uint8Array,
  segments: readonly InputSegment[],
): void {
  // A scan that let something through cannot say which values the request holds.
  const join = state.exposed ? randomUUID() : joinOf(state, key, segments);
  bag.set(cacheScopeKey, () => ({ join, store: !state.exposed && !mayHaveSentKnown(state) }));
}
