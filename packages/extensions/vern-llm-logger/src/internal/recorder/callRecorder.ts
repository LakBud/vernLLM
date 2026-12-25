import { elapsedMs, nowMs } from '../clock.utils.js';
import { attachTallies, type AttemptTally } from '../stats/attemptTally.utils.js';
import { buildRecord } from './buildRecord.utils.js';
import {
  closeLastTarget,
  closeTargetAsFailed,
  enterTarget,
  leaveTarget,
  pathEntryOf,
  type OpenAttempt,
  type PathState,
} from './callPath.utils.js';
import { timingsOf } from './callTimings.utils.js';
import { pickContext, runEnrichers } from './inputs.utils.js';
import {
  classifyOutcome,
  isLocalRejection,
  isQualityFailure,
  lastAttemptErrorOf,
  type RecorderOutcome,
} from './outcome.utils.js';

import type {
  BreakerChange,
  CallLogRecord,
  JsonValue,
  MiddlewareNote,
  ResolvedConfig,
} from '../../types/index.js';
import type { Guard } from '../guard.utils.js';
import type { AttemptContext, CallMeta, PreDispatchContext, TokenUsage } from 'vern-llm';

/** What one chain of the call has done. A call with no reruns has only chain 0. */
interface ChainState {
  current: OpenAttempt | undefined;
  path: PathState[];
}

/**
 * All the state for one logical call. An attempt stays open after `dispatch` resolves, since
 * validation can still fail and retry, and is closed by the next retry, fallback or the end.
 *
 * Attempts, the path and usage are kept per chain, because chains run at the same time. The record
 * takes its path, timings and usage from the chain whose answer was kept, and counts the attempts
 * of every chain.
 */
export class CallRecorder {
  private readonly startedAtMs = nowMs();
  private ended = false;
  private streaming = false;
  private attemptCount = 0;
  private readonly chains = new Map<number, ChainState>();
  private retries = 0;
  private retryDelayMs = 0;
  private queueWaitMs = 0;
  private readonly usages = new Map<number, { usage: TokenUsage; failed: boolean }>();
  private shortCircuitedBy: string | undefined;
  private readonly breaker: BreakerChange[] = [];
  private readonly middleware: MiddlewareNote[] = [];
  private readonly custom = new Map<string, JsonValue[]>();
  private readonly tallies = new Map<PathState, AttemptTally>();

  private constructor(
    private readonly ctx: PreDispatchContext,
    private readonly config: ResolvedConfig,
    private readonly guard: Guard,
  ) {}

  static start(ctx: PreDispatchContext, config: ResolvedConfig, guard: Guard): CallRecorder {
    return new CallRecorder(ctx, config, guard);
  }

  /** `dispatch` entered: one request is about to go to one target. */
  openAttempt(ctx: AttemptContext): void {
    if (this.ended) return;

    // A new attempt while one is still open in the same chain means a closing signal was missed,
    // so how that attempt ended is unknown. It still counts, but its outcome is never guessed.
    const chain = this.chainState(ctx.chain ?? 0);
    chain.current = undefined;
    this.attemptCount++;

    const entry = enterTarget(chain.path, ctx);
    chain.current = { startedAtMs: nowMs(), respondedAtMs: undefined, path: entry };
  }

  /** `dispatch` resolved. The attempt stays open, see the class comment. */
  responded(chain = 0): void {
    const attempt = this.chains.get(chain)?.current;
    if (attempt) attempt.respondedAtMs = nowMs();
  }

  /** `dispatch` rejected: the adapter failed. */
  attemptFailed(error: unknown, chain = 0): void {
    const state = this.chains.get(chain);
    const attempt = state?.current;
    if (!state || !attempt) return;
    state.current = undefined;

    // Rejected before anything was sent, such as a capability the model does not have. That
    // never reached a provider, so it is not an attempt and leaves no trace of one.
    if (isLocalRejection(error)) {
      this.attemptCount--;
      leaveTarget(state.path, attempt);
      return;
    }

    this.settle(attempt, { error });
  }

  /** A retry follows: the open attempt failed with `error`. */
  retried(delayMs: number, error: unknown, chain = 0): void {
    if (this.ended) return;
    this.settleOpen(this.chainState(chain), { error });
    this.retries++;
    if (Number.isFinite(delayMs) && delayMs > 0) this.retryDelayMs += delayMs;
  }

  /** The call moves on to the next target: the open attempt and its target are finished. */
  fellBack(elapsedMsOnTarget: number, error: unknown, chain = 0): void {
    if (this.ended) return;
    const state = this.chainState(chain);
    this.settleOpen(state, { error });
    closeTargetAsFailed(state.path, elapsedMsOnTarget, error);
  }

  queued(waitedMs: number): void {
    if (!this.ended && Number.isFinite(waitedMs) && waitedMs > 0) this.queueWaitMs += waitedMs;
  }

  setUsage(usage: TokenUsage, failed: boolean, chain = 0): void {
    if (this.ended) return;
    this.usages.set(chain, { usage, failed });
  }

  /** `false` once the record is built, so the change needs an entry of its own. */
  noteBreaker(change: BreakerChange): boolean {
    if (this.ended) return false;
    this.breaker.push(change);
    return true;
  }

  noteMiddleware(note: MiddlewareNote): void {
    if (this.ended) return;
    if (note.kind === 'wrap_short_circuit') this.shortCircuitedBy = note.name;
    this.middleware.push(note);
  }

  /** The caller decides whether the event is wanted. */
  addCustom(name: string, data: JsonValue | undefined): void {
    if (this.ended) return;
    const list = this.custom.get(name);
    // The core already caps custom events per call, so this list needs no cap of its own.
    if (list) list.push(data ?? null);
    else this.custom.set(name, [data ?? null]);
  }

  /** The call returned a stream, so the record is written when `finalResult` settles. */
  markStream(): void {
    if (!this.ended) this.streaming = true;
  }

  /** The only exit: builds the record once. Events after this are dropped. */
  finish(outcome: RecorderOutcome): CallLogRecord | undefined {
    if (this.ended) return undefined;
    this.ended = true;

    const endedAtMs = nowMs();
    const failure = outcome.kind === 'error' ? outcome.error : undefined;

    // The kept chain is the one whose answer came back, or the main chain when the call failed.
    // The other chains were cancelled, so how their open attempts ended is never guessed.
    const kept = outcome.kind === 'result' ? (outcome.result.meta?.chain ?? 0) : 0;
    const keptState = this.chains.get(kept);
    const keptPath = keptState?.path ?? [];

    // The attempt still open here answered, or failed for the reason the call failed.
    const open = keptState?.current;
    for (const state of this.chains.values()) state.current = undefined;
    if (open) {
      this.settle(
        open,
        outcome.kind === 'error' ? { error: lastAttemptErrorOf(failure) } : undefined,
      );
    }

    const timings = timingsOf({
      open,
      answered: outcome.kind === 'result',
      streaming: this.streaming,
      startedAtMs: this.startedAtMs,
      endedAtMs,
    });
    closeLastTarget(keptPath, endedAtMs, { failed: outcome.kind === 'error', error: failure });

    const meta: CallMeta | undefined = outcome.kind === 'result' ? outcome.result.meta : undefined;
    const classified = classifyOutcome(outcome);

    const record = buildRecord({
      requestId: this.ctx.requestId,
      endedAt: new Date(),
      classified,
      answered: meta && {
        provider: meta.provider,
        model: meta.model,
        fallbackIndex: meta.fallbackIndex,
        finishReason: meta.finishReason,
      },
      attempts: this.attemptCount,
      retries: this.retries,
      streaming: this.streaming,
      cache:
        classified.outcome === 'ok' && outcome.kind === 'result' ? outcome.result.cache : undefined,
      ttftMs: timings.ttftMs,
      shortCircuitedBy: this.shortCircuitedBy,
      durationMs: elapsedMs(this.startedAtMs, endedAtMs),
      queueWaitMs: this.queueWaitMs,
      retryDelayMs: this.retryDelayMs,
      attemptMs: timings.attemptMs,
      generationMs: timings.generationMs,
      chains: this.chains.size > 1 ? { count: this.chains.size, kept } : undefined,
      path: keptPath.map((entry) => pathEntryOf(entry)),
      usage: this.usages.get(kept)?.usage,
      usageFailed: this.usages.get(kept)?.failed ?? false,
      breaker: this.breaker,
      middleware: this.middleware,
      custom: this.custom,
      context: pickContext(this.ctx.context, this.config.context),
      fields: runEnrichers(this.config.enrich, this.ctx, this.guard),
    });

    attachTallies(record, [...this.tallies.values()]);
    return record;
  }

  /** The state of one chain, created when the chain first shows up. */
  private chainState(chain: number): ChainState {
    let state = this.chains.get(chain);
    if (!state) {
      state = { current: undefined, path: [] };
      this.chains.set(chain, state);
    }
    return state;
  }

  /** Settles a chain's open attempt, if any, and leaves none open. */
  private settleOpen(state: ChainState, failure: { error: unknown }): void {
    const attempt = state.current;
    state.current = undefined;
    if (attempt) this.settle(attempt, failure);
  }

  /**
   * Counts one finished attempt for the quality failure rate. A `failure` is the error that ended
   * it, absent when it answered. It got a response when `dispatch` resolved, or when its error
   * says the answer arrived and was unusable.
   */
  private settle(attempt: OpenAttempt, failure?: { error: unknown }): void {
    const failedQuality = failure !== undefined && isQualityFailure(failure.error);
    const responded = failure === undefined || failedQuality || attempt.respondedAtMs !== undefined;
    if (!responded) return;

    let tally = this.tallies.get(attempt.path);
    if (!tally) {
      tally = {
        provider: attempt.path.provider,
        model: attempt.path.model,
        responded: 0,
        qualityFailures: 0,
      };
      this.tallies.set(attempt.path, tally);
    }
    tally.responded++;
    if (failedQuality) tally.qualityFailures++;
  }
}
