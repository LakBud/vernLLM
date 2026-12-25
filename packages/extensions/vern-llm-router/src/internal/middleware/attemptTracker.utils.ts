import {
  createStateKey,
  isLLMError,
  isStreamResult,
  type AttemptContext,
  type CallResult,
  type LLMError,
  type MiddlewareStateBag,
  type PreDispatchContext,
} from 'vern-llm';

import type { TargetState } from '../targetState.js';

/** A stream that opened and has not settled, so its attempt still counts as in flight. */
interface OpenStream {
  target: string;
  chain: number;
  end(): void;
}

/** One call's open streams, and how many `wrap` runs are still following them. */
interface CallStreams {
  following: number;
  open: Set<OpenStream>;
}

/** What `dispatch` reports once the attempt's `next()` has settled. */
export interface Attempt {
  failed(error: unknown): void;
  answered(): void;
}

/**
 * Keeps each attempt counted until it is really over, and starts the cooldown for a provider 429.
 * `dispatch` sees every provider answer up to a stream's first content, so a local limiter
 * rejection never gets here. What a stream does after that is read off its `finalResult`.
 */
export function createAttemptTracker(state: TargetState) {
  const key = createStateKey<CallStreams>('router.streams');

  const streamsOf = (bag: MiddlewareStateBag): CallStreams => {
    const found = bag.get(key);
    if (found) return found;
    const created: CallStreams = { following: 0, open: new Set() };
    bag.set(key, created);
    return created;
  };

  const isRateLimit = (error: unknown): error is LLMError =>
    isLLMError(error) && error.code === 'provider_rate_limited';

  const cool = (target: string, error: unknown): void => {
    if (isRateLimit(error)) {
      state.rateLimited(target, error.retryAfterMs, Date.now());
    }
  };

  const endChain = (streams: CallStreams, chain: number, error?: unknown): void => {
    for (const stream of streams.open) {
      if (stream.chain !== chain) continue;
      cool(stream.target, error);
      stream.end();
    }
  };

  return {
    attempt(ctx: AttemptContext): Attempt {
      const target = ctx.requestedProvider;
      const counted = state.attemptStarted(target);
      const end = (): void => {
        if (counted) state.attemptEnded(target, Date.now());
      };

      return {
        failed: (error) => {
          cool(target, error);
          end();
        },
        answered: () => {
          if (!ctx.streaming) return end();
          const streams = streamsOf(ctx.state);
          // Nothing left to follow it, or a chain already cancelled: it is over now.
          if (streams.following === 0 || ctx.signal?.aborted) return end();

          const stream: OpenStream = {
            target,
            chain: ctx.chain ?? 0,
            end: () => {
              ctx.signal?.removeEventListener('abort', stream.end);
              streams.open.delete(stream);
              end();
            },
          };
          streams.open.add(stream);
          // A dropped hedge or a reader that left aborts the attempt, with nothing else to say so.
          ctx.signal?.addEventListener('abort', stream.end, { once: true });
        },
      };
    },

    /** A retry or fallback follows, so a stream that opened on this chain has failed. */
    movedOn(bag: MiddlewareStateBag, chain: number): void {
      endChain(streamsOf(bag), chain);
    },

    /** Called as a `wrap` starts. Call the returned function once with what `next()` gave. */
    follow(ctx: PreDispatchContext): (result: CallResult | undefined) => void {
      const streams = streamsOf(ctx.state);
      streams.following += 1;

      const close = (): void => {
        streams.following -= 1;
        if (streams.following === 0) for (const stream of streams.open) stream.end();
      };

      // A `cachedCall` stream goes on for its joiners after this caller has left.
      const settled = (): void => {
        const shared = ctx.streaming ? ctx.sharedCall?.() : undefined;
        if (!shared) return close();
        void shared.then(close, (error: unknown) => {
          endChain(streams, ctx.chain ?? 0, error);
          close();
        });
      };

      return (result) => {
        const value = result?.value;
        if (!isStreamResult(value)) return settled();

        const chain = result?.meta?.chain ?? 0;
        const over = (error?: unknown): void => {
          // A rerun is never shared, so its stream is over even while `sharedCall` still runs. A 429
          // after the first content reaches neither `dispatch` nor an event, so it is read here.
          if (chain > 0 || isRateLimit(error)) endChain(streams, chain, error);
          settled();
        };
        void value.finalResult.then(() => over(), over);
      };
    },
  };
}
