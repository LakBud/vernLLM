import { pickContext } from './inputs.utils.js';
import {
  classifyOutcome,
  errorCodeOf,
  isQualityFailure,
  type ClassifiedOutcome,
} from './outcome.utils.js';
import { roundMs } from './recordMetrics.utils.js';

import type {
  CallLogRecord,
  FinishedCall,
  LogLevel,
  PathEntry,
  ResolvedConfig,
} from '../../types/index.js';
import type { AttemptTally } from '../stats/attemptTally.utils.js';
import type { RecordInput } from './recordInput.types.js';
import type { FinishReason } from 'vern-llm';

const LEVEL_OF: Readonly<Record<CallLogRecord['outcome'], LogLevel>> = {
  ok: 'info',
  aborted: 'info',
  rejected: 'warn',
  error: 'error',
};

const OUTCOMES: ReadonlySet<unknown> = new Set(Object.keys(LEVEL_OF));

// A `Record` so a reason added to the core's `FinishReason` fails to compile until it is listed.
const FINISH_REASONS: ReadonlySet<unknown> = new Set(
  Object.keys({
    stop: 1,
    length: 1,
    tool_calls: 1,
    refusal: 1,
    guardrail: 1,
    content_filter: 1,
    other: 1,
  } satisfies Record<FinishReason, 1>),
);

/** What only VernLLM's own events fill in, so an outside call never has it. Fresh per call. */
function noCoreEvents() {
  return {
    cache: undefined,
    shortCircuitedBy: undefined,
    retryDelayMs: 0,
    chains: undefined,
    usageFailed: false,
    breaker: [],
    middleware: [],
    custom: new Map(),
  } satisfies Partial<RecordInput>;
}

const isName = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isDuration = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isCount = (value: unknown, min: number): value is number =>
  Number.isInteger(value) && (value as number) >= min;
const isPlainObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Rejects what would corrupt the stats. The message names the field, never its value. */
function validate(call: FinishedCall): void {
  const fail = (field: string, rule: string): never => {
    throw new TypeError(`record: ${field} must be ${rule}`);
  };

  if (typeof call !== 'object' || call === null) fail('the call', 'an object');
  if (!isName(call.provider)) fail('provider', 'a non empty string');
  if (!isName(call.model)) fail('model', 'a non empty string');
  if (!isDuration(call.durationMs)) fail('durationMs', 'a finite number of at least 0');
  if (call.outcome !== undefined && !OUTCOMES.has(call.outcome)) fail('outcome', 'a known outcome');
  if (call.requestId !== undefined && !isName(call.requestId))
    fail('requestId', 'a non empty string');
  if (call.streaming !== undefined && typeof call.streaming !== 'boolean')
    fail('streaming', 'a boolean');
  if (call.finishReason !== undefined && !FINISH_REASONS.has(call.finishReason))
    fail('finishReason', 'a known finish reason');
  for (const field of ['context', 'fields'] as const) {
    if (call[field] !== undefined && !isPlainObject(call[field])) fail(field, 'a plain object');
  }
  if (call.attempts !== undefined && !isCount(call.attempts, 1))
    fail('attempts', 'an integer of at least 1');
  if (call.retries !== undefined && !isCount(call.retries, 0))
    fail('retries', 'an integer of at least 0');
  for (const field of ['queueWaitMs', 'ttftMs'] as const) {
    if (call[field] !== undefined && !isDuration(call[field])) {
      fail(field, 'a finite number of at least 0');
    }
  }
  if (
    call.endedAt !== undefined &&
    !(call.endedAt instanceof Date && Number.isFinite(call.endedAt.getTime()))
  ) {
    fail('endedAt', 'a valid Date');
  }
  if (call.usage !== undefined) {
    for (const field of ['promptTokens', 'completionTokens', 'totalTokens'] as const) {
      if (!isCount(call.usage?.[field], 0)) fail(`usage.${field}`, 'an integer of at least 0');
    }
  }
}

/** The outcome `error` implies, unless the caller named one. An `ok` call keeps no error. */
function classify(call: FinishedCall): ClassifiedOutcome {
  const implied = classifyOutcome(
    call.error === undefined
      ? { kind: 'result', result: { value: undefined } }
      : { kind: 'error', error: call.error },
  );
  const outcome = call.outcome ?? implied.outcome;
  if (outcome === implied.outcome) return implied;

  const classified: ClassifiedOutcome = { outcome, level: LEVEL_OF[outcome] };
  if (outcome !== 'ok' && implied.error) classified.error = implied.error;
  return classified;
}

/** Durations an outside call implies. Each is left out when it cannot be known. */
function timingsOf(call: FinishedCall, ok: boolean, attempts: number, queueWaitMs: number) {
  const streaming = call.streaming ?? false;
  // The provider's own time, without the wait before the call.
  const elapsedMs = Math.max(0, call.durationMs - queueWaitMs);

  // `attemptMs` is how long the answering attempt took to respond. With retries that attempt's own
  // time is unknown, so it is left out, not guessed.
  const single = ok && attempts === 1;
  if (!streaming) {
    const attemptMs = single ? elapsedMs : undefined;
    return { streaming, elapsedMs, attemptMs, ttftMs: undefined, generationMs: attemptMs };
  }

  // A stream responds at its first chunk, like a VernLLM stream, so without `ttftMs` there is no
  // response time. Its tokens arrive after that chunk, so the rate window starts there too.
  const { ttftMs } = call;
  const known = ok && ttftMs !== undefined;
  return {
    streaming,
    elapsedMs,
    attemptMs: single && known ? Math.max(0, ttftMs - queueWaitMs) : undefined,
    ttftMs,
    generationMs: known ? Math.max(0, call.durationMs - ttftMs) : undefined,
  };
}

/** The one target an outside call went to. Rounded like a call's path entry. */
function pathEntryOf(
  call: FinishedCall,
  ok: boolean,
  attempts: number,
  elapsedMs: number,
): PathEntry {
  const entry: PathEntry = {
    provider: call.provider,
    model: call.model,
    attempts,
    outcome: ok ? 'ok' : 'error',
    elapsedMs: roundMs(elapsedMs),
  };
  if (!ok && call.error !== undefined) entry.errorCode = errorCodeOf(call.error);
  return entry;
}

/**
 * The attempt, for the quality failure rate. Only a single attempt call is tallied: with retries,
 * how the earlier attempts ended is unknown, and counting only the last would hide unusable
 * answers a retry repaired. An outage got no response, so it is neither good nor bad quality.
 */
function tallyOf(call: FinishedCall, ok: boolean, attempts: number): AttemptTally | undefined {
  if (attempts !== 1) return undefined;
  const failedQuality = !ok && isQualityFailure(call.error);
  if (!ok && !failedQuality) return undefined;
  return {
    provider: call.provider,
    model: call.model,
    responded: 1,
    qualityFailures: failedQuality ? 1 : 0,
  };
}

/** What the recorder would have built for this call, plus its tally. */
export function fromFinishedCall(
  call: FinishedCall,
  config: ResolvedConfig,
): { input: RecordInput; tally: AttemptTally | undefined } {
  validate(call);

  const classified = classify(call);
  const ok = classified.outcome === 'ok';
  const attempts = call.attempts ?? 1;
  const queueWaitMs = call.queueWaitMs ?? 0;
  const { elapsedMs, ...timings } = timingsOf(call, ok, attempts, queueWaitMs);

  const input: RecordInput = {
    ...noCoreEvents(),
    ...timings,
    requestId: call.requestId ?? globalThis.crypto.randomUUID(),
    endedAt: call.endedAt ?? new Date(),
    classified,
    // `-1` is the core's value for the primary target, and an outside call has only that one.
    answered: ok
      ? {
          provider: call.provider,
          model: call.model,
          fallbackIndex: -1,
          finishReason: call.finishReason,
        }
      : undefined,
    attempts,
    retries: call.retries ?? attempts - 1,
    durationMs: call.durationMs,
    queueWaitMs,
    path: [pathEntryOf(call, ok, attempts, elapsedMs)],
    usage: call.usage,
    context: pickContext(call.context, config.context),
    fields: call.fields && Object.keys(call.fields).length > 0 ? { ...call.fields } : undefined,
  };

  return { input, tally: tallyOf(call, ok, attempts) };
}
