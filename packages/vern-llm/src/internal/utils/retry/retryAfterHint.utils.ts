/** A side table, so the provider's own error object stays untouched, frozen ones included. */
const RETRY_AFTER_HINTS = new WeakMap<object, number>();

export function recordRetryAfterHint(error: object, delayMs: number): void {
  RETRY_AFTER_HINTS.set(error, delayMs);
}

export function readRetryAfterHint(error: unknown): number | undefined {
  return error !== null && typeof error === 'object' ? RETRY_AFTER_HINTS.get(error) : undefined;
}
