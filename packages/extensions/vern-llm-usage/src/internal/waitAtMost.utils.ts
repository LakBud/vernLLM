/** The longest delay a timer takes. A longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

export type WaitEnd = 'ended' | 'timeout' | 'aborted';

/**
 * Waits until `pending` settles, `timeoutMs` passes or `signal` aborts, whichever is first. It never
 * rejects: `pending` keeps running, and what it settled with is read from it.
 */
export function waitAtMost(
  pending: Promise<unknown>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<WaitEnd> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (how: WaitEnd) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(how);
    };
    const onAbort = () => end('aborted');
    const onEnded = () => end('ended');

    void pending.then(onEnded, onEnded);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => end('timeout'), Math.min(timeoutMs, MAX_TIMER_MS));
  });
}
