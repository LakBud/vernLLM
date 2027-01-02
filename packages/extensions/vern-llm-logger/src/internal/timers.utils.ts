/** A `setInterval` or `setTimeout` handle. */
export type TimerHandle = ReturnType<typeof setInterval>;

/** The longest delay a timer takes. A longer one would fire at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Lets a background timer not keep the process alive, where `unref` exists. */
export function unrefTimer(timer: TimerHandle): void {
  (timer as { unref?: () => void }).unref?.();
}
