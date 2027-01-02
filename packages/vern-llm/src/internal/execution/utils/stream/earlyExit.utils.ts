/**
 * Wraps `chunks` so that stopping before the end calls `onExit` once the
 * last active reader has left: a `break` out of `for await`, an exception
 * thrown in the loop body, or a direct `return()`. A reader is active from
 * its first pull until it reaches the end, its pull rejects, or it
 * returns. An early exit while another reader is still active doesn't
 * fire, since that reader still needs the stream. Reaching the end, or a
 * pull rejecting because the stream itself failed, never fires. The inner
 * iterator is closed either way.
 */
export function onEarlyExit<T>(chunks: AsyncIterable<T>, onExit: () => void): AsyncIterable<T> {
  let activeReaders = 0;

  return {
    [Symbol.asyncIterator]() {
      const iterator = chunks[Symbol.asyncIterator]();
      let active = false;
      let ended = false;

      // Runs once per reader, whichever way it ends.
      const end = (): void => {
        ended = true;
        if (active) {
          active = false;
          activeReaders--;
        }
      };

      return {
        async next(): Promise<IteratorResult<T>> {
          if (!active && !ended) {
            active = true;
            activeReaders++;
          }

          try {
            const result = await iterator.next();
            if (result.done) end();
            return result;
          } catch (error) {
            end();
            throw error;
          }
        },
        async return(): Promise<IteratorResult<T>> {
          if (!ended) {
            end();
            if (activeReaders === 0) onExit();
          }

          await iterator.return?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

/** How to drop a stream without aborting what `cancelOnBreak`'s `controller` covers. */
const droppers = new WeakMap<object, () => void>();

/**
 * Gives up a stream nobody will be handed, as leaving `chunks` early does: it keeps running while
 * a reader is still on it, or another `cachedCall` caller waits for it.
 */
export function dropStream(stream: { chunks: AsyncIterable<unknown> }): void {
  const drop = droppers.get(stream) ?? (() => leave(stream.chunks));
  drop();
}

/**
 * Leaves in this tick, which `cancelOnBreak`'s `dropping` flag relies on. The call has already
 * failed, so a cleanup that throws or rejects is swallowed.
 */
function leave(chunks: AsyncIterable<unknown>): void {
  try {
    void Promise.resolve(chunks[Symbol.asyncIterator]().return?.()).catch(() => {});
  } catch {
    // Thrown before it returned a promise.
  }
}

/**
 * Aborts `controller` when the last active reader of `chunks` stops early. `dropStream` aborts
 * `own` instead, which ends this stream only. A no-op without them (`cachedCall()`'s inner call).
 */
export function cancelOnBreak<T, R>(
  stream: { chunks: AsyncIterable<T>; finalResult: Promise<R> },
  controller: AbortController | undefined,
  own: AbortController | undefined,
): { chunks: AsyncIterable<T>; finalResult: Promise<R> } {
  if (!controller || !own) return stream;

  // Once settled there is nothing to cancel, and aborting would only flip
  // the signal middleware still holds.
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  void stream.finalResult.then(markSettled, markSettled);

  let dropping = false;
  const wrapped = {
    chunks: onEarlyExit(stream.chunks, () => {
      if (!settled) (dropping ? own : controller).abort();
    }),
    finalResult: stream.finalResult,
  };

  // `onEarlyExit` decides before its first await, so the flag covers exactly this exit.
  droppers.set(wrapped, () => {
    dropping = true;
    leave(wrapped.chunks);
    dropping = false;
  });

  return wrapped;
}
