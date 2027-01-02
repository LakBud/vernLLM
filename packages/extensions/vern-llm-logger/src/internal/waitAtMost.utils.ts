import { MAX_TIMER_MS } from './timers.utils.js';

import type { Guard } from './guard.utils.js';

/**
 * Waits until nothing `guard` watches is pending or `timeoutMs` passes, whichever is first. The
 * timer keeps the process alive while it waits. Once it ends, nothing of this wait is kept.
 */
export function waitAtMost(guard: Pick<Guard, 'onIdle'>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const forget = guard.onIdle(() => {
      clearTimeout(timer);
      resolve();
    });
    if (!forget) return resolve();

    timer = setTimeout(
      () => {
        forget();
        resolve();
      },
      Math.min(timeoutMs, MAX_TIMER_MS),
    );
  });
}
