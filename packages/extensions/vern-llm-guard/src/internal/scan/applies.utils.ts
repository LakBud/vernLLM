import type { CheckContext } from '../../types/index.js';
import type { CompiledCheck } from '../../types/resolvedConfig.js';
import type { CallCache } from './types.js';
import type { PreDispatchContext } from 'vern-llm';

/** What each `when` said, per call. By function, so an update that keeps it does not ask again. */
const decided = new WeakMap<object, Map<unknown, boolean>>();

/**
 * Whether a check applies to the call. Its `when` is asked once: a check that read the request but
 * not an attempt or a rerun would let through a value the guard had already found. Throws what
 * `when` throws.
 */
export function appliesTo(check: CompiledCheck, ctx: CheckContext, cache: CallCache): boolean {
  if (check.when === undefined) return true;

  // `state` lasts for the call and its reruns, `cache` for one of them. A dry run has no `state`.
  const call = (ctx as Partial<PreDispatchContext>).state ?? cache;
  const answers = decided.get(call) ?? new Map<unknown, boolean>();
  decided.set(call, answers);

  const applies = answers.get(check.when) ?? Boolean(check.when(ctx));
  answers.set(check.when, applies);
  return applies;
}
