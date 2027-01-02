import { isStreamResult } from '../../../types/stream.js';
import { createDeferred, type Deferred } from '../../utils/deferred.utils.js';

import type { CallMeta } from '../../../types/fallback.js';
import type { CallResult } from '../../../types/middleware.js';

/**
 * A stream returned on a keep alive ping is still getting to its answer, so `deadlineMs` runs past
 * the return until it has content. A stream is told apart by its `meta`, then by the stream object,
 * so a `wrap` can copy the result or replace either one.
 */
const arrivals = new WeakMap<object, Promise<void>>();
const gates = new WeakMap<object, Deferred<void>>();

/** Notes that the stream `key` stands for has content, or ended, once `arrived` resolves. */
export function noteContent(key: object, arrived: Promise<void>): void {
  arrivals.set(key, arrived);
}

/**
 * Notes a chain's stream object too, under what its `meta` says. A plain caller that joined a stream
 * has that `meta` with the answer itself, which may be no object, so it is left out.
 */
export function noteStream(result: CallResult): CallResult {
  const arrived = contentOf(result.meta);
  if (arrived && isStreamResult(result.value)) noteContent(result.value, arrived);

  return result;
}

/** `undefined` when neither `meta` nor `value` says which stream it is. */
export function contentOf(meta: CallMeta | undefined, value?: unknown): Promise<void> | undefined {
  // A `WeakMap` finds nothing for a key that is no object.
  return (meta && arrivals.get(meta)) ?? arrivals.get(value as object);
}

/** For callers joined to a shared stream, which the caller running it resolves. */
export function contentGate(key: object): Deferred<void> {
  let gate = gates.get(key);

  if (!gate) {
    gate = createDeferred<void>();
    gates.set(key, gate);
  }

  return gate;
}
