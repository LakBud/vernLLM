import { LLMError } from '../../../types/errors.js';

import type { StreamChunk } from '../../../types/stream.js';

/**
 * Identity, not a message: never read for its text, only compared by
 * reference in `stampAbort`, so it can't collide with a reason a
 * caller's own `AbortController` happens to use.
 */
export const DEADLINE_REASON = Symbol('deadlineExceeded');

/** Largest delay `setTimeout` honors (2^31 - 1 ms, about 24.8 days). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** The signal `call()` should actually use, and the timer to clear when done. */
export interface DeadlineSetup {
  signal: AbortSignal | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Joins `deadlineMs` into one signal the rest of `call()` treats like the caller's own. Without a
 * deadline the caller's signal passes through and no timer is created.
 */
export function setupDeadline(
  deadlineMs: number | undefined,
  callerSignal: AbortSignal | undefined,
): DeadlineSetup {
  // setTimeout clamps anything above MAX_TIMER_DELAY_MS (and NaN) to about
  // 1ms, so an unbounded or out of range deadline would abort almost
  // immediately. Infinity and anything past the timer range mean no
  // deadline; NaN is treated the same as omitting it.
  if (deadlineMs === undefined || Number.isNaN(deadlineMs) || deadlineMs > MAX_TIMER_DELAY_MS) {
    return { signal: callerSignal, timer: undefined };
  }

  const controller = new AbortController();

  // A deadline of 0 (or negative) means the budget is already spent. A
  // `setTimeout(fn, 0)` still queues a macrotask, so it wouldn't reliably
  // beat dispatch, the abort has to happen synchronously here instead, the
  // same way an already-aborted caller signal is treated as a fail-fast
  // case rather than raced.
  if (deadlineMs <= 0) {
    controller.abort(DEADLINE_REASON);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal;
    return { signal, timer: undefined };
  }

  const timer = setTimeout(() => controller.abort(DEADLINE_REASON), deadlineMs);
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;

  return { signal, timer };
}

/**
 * Says on an aborted error what ended the call: `code: 'deadline_exceeded'` for the deadline, or
 * else `signal`'s reason as its `cause`. Neither replaces one the error already has. An `AbortError`
 * is skipped: it's what `abort()` gives without a reason, so it says nothing.
 */
export function stampAbort(error: unknown, signal: AbortSignal | undefined): unknown {
  if (!(error instanceof LLMError) || error.type !== 'aborted' || !signal?.aborted) return error;

  const reason = signal.reason as { name?: unknown } | null | typeof DEADLINE_REASON;
  if (reason === DEADLINE_REASON) error.code ??= 'deadline_exceeded';
  // A `wrap` can throw the reason itself, which must not become its own cause.
  else if (reason !== error && reason?.name !== 'AbortError') error.cause ??= reason;

  return error;
}

/**
 * `stream` with `stampAbort` on whatever `signal` ends it with. Its other fields stay, and its
 * iterator can do what the source's can.
 */
export function stampStreamAbort<
  T,
  S extends { chunks: AsyncIterable<StreamChunk>; finalResult: Promise<T> },
>(stream: S, signal: AbortSignal | undefined): S {
  const rethrow = (error: unknown): never => {
    throw stampAbort(error, signal);
  };

  const finalResult = stream.finalResult.catch(rethrow);
  // Observed for a caller that only reads `chunks`.
  finalResult.catch(() => {});

  const chunks: AsyncIterable<StreamChunk> = {
    [Symbol.asyncIterator]() {
      const source = stream.chunks[Symbol.asyncIterator]() as AsyncIterator<StreamChunk> &
        Partial<AsyncIterable<StreamChunk>>;
      const iterator: AsyncIterator<StreamChunk> & Partial<AsyncIterable<StreamChunk>> = {
        // Awaited, since a `wrap` may supply chunks whose `next` answers without a promise.
        next: async () => {
          try {
            return await source.next();
          } catch (error) {
            return rethrow(error);
          }
        },
      };

      if (source.return) iterator.return = source.return.bind(source);
      if (source.throw) iterator.throw = source.throw.bind(source);
      if (source[Symbol.asyncIterator]) {
        iterator[Symbol.asyncIterator] = () => iterator as AsyncIterator<StreamChunk>;
      }

      return iterator;
    },
  };

  return { ...stream, chunks, finalResult };
}
