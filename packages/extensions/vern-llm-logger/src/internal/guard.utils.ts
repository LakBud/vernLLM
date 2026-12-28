import { ConsoleLogger, type Logger } from 'vern-llm';

/** Same shape as `VernLLMOptions.logger`. */
export type LoggerOption = Logger | 'silent';

/** Runs `fn`, and returns `fallback` after logging if it throws. */
export interface Guard {
  <T>(operation: string, fn: () => T, fallback: T): T;
  /** Logs a failure in the same shape without running anything. */
  report(operation: string, error: unknown): void;
  /** Like calling the guard, but each `operation` is logged once. For the user's callbacks. */
  once<T>(operation: string, fn: () => T, fallback: T): T;
  /**
   * Handles what a callback returned, since nothing waits for it and a rejection nobody handles
   * ends the process. A rejection is logged once per `operation`. `true` when it was a promise.
   */
  watch(operation: string, value: unknown): boolean;
  /** Resolves when nothing `watch` was given is pending any more. `undefined` if nothing is. */
  pending(): Promise<void> | undefined;
  /** Logs a configuration warning, not a failure. */
  warn(message: string): void;
}

export function createGuard(option: LoggerOption | undefined): Guard {
  const logger: Logger | undefined =
    option === 'silent' ? undefined : (option ?? new ConsoleLogger(false));

  const report = (operation: string, error: unknown): void => {
    if (!logger) return;

    try {
      logger.error(`[VernLLM] logger: ${operation} failed`, {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    } catch {
      // A logger that throws must not be able to break a call.
    }
  };

  const guard = (<T>(operation: string, fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (error) {
      report(operation, error);
      return fallback;
    }
  }) as Guard;

  // Bounded by the callbacks in the options, so it never grows with traffic.
  const reported = new Set<string>();
  const reportOnce = (operation: string, error: unknown): void => {
    if (reported.has(operation)) return;
    reported.add(operation);
    report(operation, error);
  };

  // A count, not the promises, so one that never settles is not kept in memory.
  let unsettled = 0;
  let idle: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  const settle = () => {
    if (--unsettled > 0) return;
    wake?.();
    idle = wake = undefined;
  };
  const drain = async () => {
    // Read again after each wake, since a new one can start before this resumes.
    while (unsettled > 0) await (idle ??= new Promise<void>((resolve) => (wake = resolve)));
  };

  guard.report = report;
  guard.pending = () => (unsettled > 0 ? drain() : undefined);
  guard.once = (operation, fn, fallback) => {
    try {
      return fn();
    } catch (error) {
      reportOnce(operation, error);
      return fallback;
    }
  };
  // Guarded, since a custom thenable can throw from its `then` getter or while the handler is
  // attached. `then` is read once, so a getter cannot answer differently the second time.
  guard.watch = (operation, value) =>
    guard.once(
      operation,
      () => {
        const then: unknown = (value as { then?: unknown } | null | undefined)?.then;
        if (typeof then !== 'function') return false;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          settle();
        };
        unsettled++;
        try {
          (then as PromiseLike<unknown>['then']).call(value, done, (error: unknown) => {
            done();
            reportOnce(operation, error);
          });
        } catch (error) {
          done();
          throw error;
        }
        return true;
      },
      true,
    );
  guard.warn = (message) => {
    if (!logger) return;
    try {
      logger.warn(`[VernLLM] logger: ${message}`);
    } catch {
      // Same as `report`: a throwing logger must not break a call.
    }
  };
  return guard;
}
