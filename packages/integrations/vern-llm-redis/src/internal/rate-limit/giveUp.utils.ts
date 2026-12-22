import { LLMError } from 'vern-llm';

/**
 * How long one Redis command may go unanswered once `maxQueueMs` has run out, or from when it was
 * sent if that is later. A reply that is slow but arrives is not a stall.
 */
export const STALL_ALLOWANCE_MS = 1000;

/** Largest delay `setTimeout` honors. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function queueTimeout(): LLMError {
  return new LLMError('Rate limit queue timed out before capacity was available', 'rate_limited', {
    code: 'rate_limit_queue_timeout',
  });
}

/** When one `acquire` stops waiting: its caller's signal fires, or a command stalls. */
export interface GiveUp {
  /** Aborts with the error `acquire` fails with. */
  signal: AbortSignal;
  /** Gives the command just sent its stall allowance, past which `signal` aborts. */
  timed<T>(reply: Promise<T>): Promise<T>;
  /** `reply`, unless the wait ends first. A reply that lands later is ignored, failed or not. */
  within<T>(reply: Promise<T>): Promise<T>;
  /** Clears the timers and the listener. */
  done(): void;
}

/** `deadline` is when `maxQueueMs` runs out, or undefined to wait on Redis for as long as it takes. */
export function createGiveUp(
  deadline: number | undefined,
  caller: AbortSignal | undefined,
): GiveUp {
  const controller = new AbortController();
  const { signal } = controller;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const onAbort = () => controller.abort(new LLMError('Rate limit wait aborted', 'aborted'));
  if (caller?.aborted) onAbort();
  else caller?.addEventListener('abort', onAbort, { once: true });

  return {
    signal,

    timed(reply) {
      if (deadline === undefined || signal.aborted) return reply;

      const timer = setTimeout(
        () => controller.abort(queueTimeout()),
        Math.min(Math.max(0, deadline - Date.now()) + STALL_ALLOWANCE_MS, MAX_TIMER_DELAY_MS),
      );
      timers.add(timer);
      const answered = () => {
        clearTimeout(timer);
        timers.delete(timer);
      };
      void reply.then(answered, answered);

      return reply;
    },

    within(reply) {
      return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });

        // Attached either way, so a late rejection is never unhandled.
        void reply.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
      });
    },

    done() {
      for (const timer of timers) clearTimeout(timer);
      caller?.removeEventListener('abort', onAbort);
    },
  };
}
