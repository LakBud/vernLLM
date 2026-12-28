import { MAX_TIMER_MS } from './timers.utils.js';

/**
 * Waits until `pending` settles or `timeoutMs` passes, whichever is first. The timer keeps the
 * process alive while it waits, and is cleared when `pending` settles.
 */
export function waitAtMost(pending: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(end, Math.min(timeoutMs, MAX_TIMER_MS));
    void pending.then(end, end);
  });
}
