import { LLMError } from '../../../types/errors.js';
import { raceAbort } from '../../cache/utils/sharedAbort.utils.js';
import { finalizeResponse } from '../responseFinalizer.js';
import { buildStreamResult, closeIterator } from '../streamAccumulator.js';
import { normalizeError } from '../utils/errors.utils.js';
import { isSchemaFailure } from '../utils/response/finishReason.utils.js';
import {
  incompleteError,
  refusalError,
  schemaEnforcementError,
} from '../utils/response/responseShape.utils.js';
import { toTokenUsage } from '../utils/response/usage.utils.js';
import { withChunkIdleTimeout, withTimeout } from '../utils/retry/retry.utils.js';
import {
  countsTowardBreaker,
  finalizeDependencies,
  prepareTargetAttempt,
  type AttemptArgs,
  type AttemptEnvironment,
} from './attemptEnvironment.js';
import { dispatchToProvider, reactToRateLimitError } from './providerDispatch.js';

import type { Logger } from '../../../logger.js';
import type { RateLimiterAdapter } from '../../../rateLimit.js';
import type { CallWithToolsResult, StreamChunk, WireStreamChunk } from '../../../types/index.js';

type WireUsageChunk = Extract<WireStreamChunk, { type: 'usage' }>['usage'];

/**
 * Opens a stream for one attempt. The timeout covers `createStream` and the
 * first `next()` together, since a generator does no work until pulled.
 *
 * The attempt succeeds once the first content chunk arrives, so a failure
 * before that is retried and can fall back. A stream holds its connection for
 * its whole life, so capacity is released on completion, not on open.
 */
export async function executeStreamCall<T>(
  env: AttemptEnvironment,
  args: AttemptArgs<T>,
  onOpened?: () => void,
  onContent?: () => void,
): Promise<{
  chunks: AsyncIterable<StreamChunk>;
  finalResult: Promise<T | CallWithToolsResult<T>>;
}> {
  const { params, requestId, attempt, gateway } = args;
  const completions = env.client.chat.completions;

  if (!completions.createStream) {
    throw new LLMError(
      'stream: true requires a client/adapter with createStream',
      'invalid_params',
      {
        code: 'unsupported_capability',
        issues: { capability: 'createStream' },
      },
    );
  }

  const createStream = completions.createStream.bind(completions);

  const {
    request,
    model,
    useJson,
    state,
    release: acquiredRelease,
    dispatch,
  } = await prepareTargetAttempt(env, args);
  let release = acquiredRelease;

  // One controller for the whole stream, threaded into the transport, so an
  // idle timeout mid-way also tears the connection down.
  const streamController = new AbortController();
  const combinedExternal = params.signal
    ? AbortSignal.any([params.signal, streamController.signal])
    : streamController.signal;

  /**
   * Reports the usage of a stream that failed before content, and frees its slot with it. Never as
   * terminal, since another attempt can follow.
   */
  const reportFailedOpen = (wireUsage: WireUsageChunk, error: unknown) => {
    const usage = toTokenUsage(wireUsage, {
      requestId,
      model,
      providerName: env.providerName,
      isFallback: env.isFallback,
    });
    const normalized = normalizeError(error, params.signal, undefined, env.maxRetryAfterMs);

    if (normalized.type !== 'aborted') {
      env.usageReporter.reportFailure(
        usage,
        normalized,
        attempt,
        gateway.buildAttemptContext(attempt, params.signal, state),
      );
    }

    release?.(env.usageReporter.actualTokensFor(usage));
    release = undefined;
  };

  try {
    const chunkIdleTimeoutMs = params.chunkIdleTimeoutMs ?? env.chunkIdleTimeoutMs;
    let opened!: OpenedRead;

    await dispatchToProvider(env, dispatch, params.signal, args.onProviderFailure, async () => {
      let streamIterator: AsyncIterator<WireStreamChunk> | undefined;

      const { iterator, first } = await withTimeout(
        async (attemptSignal) => {
          streamIterator = createStream(request, { signal: attemptSignal })[Symbol.asyncIterator]();
          let firstResult = await streamIterator.next();

          // A hint comes from headers, before any body. Counting it as the
          // open would skip retries and fallback on a failed first chunk.
          while (
            !attemptSignal.aborted &&
            !firstResult.done &&
            firstResult.value.type === 'rate_limit_hint'
          ) {
            env.limiter?.reactToRateLimitHint(firstResult.value.hint);
            firstResult = await streamIterator.next();
          }

          // A client that ignores the signal can open after the attempt was given up on.
          if (attemptSignal.aborted) closeIterator(streamIterator, streamController);

          return { iterator: streamIterator, first: firstResult };
        },
        env.timeoutMs,
        combinedExternal,
      ).catch((error: unknown) => {
        // Now too, for a stream whose `return` can end a `next` that never settles.
        if (streamIterator) closeIterator(streamIterator, streamController);
        throw error;
      });

      // A ping counts as open, so a thinking phase longer than `timeoutMs`
      // only needs pings to stay open.
      if (!first.done) onOpened?.();

      // Until content arrives nothing has reached the caller, so a failure is
      // still an ordinary attempt failure. The idle timeout bounds the wait.
      // Read inside `dispatch`, so its hooks see the attempt settle where it
      // succeeds or fails, not at a keep-alive ping.
      opened = await readUntilContent(
        iterator,
        first,
        chunkIdleTimeoutMs,
        streamController,
        params.signal,
        env.limiter,
        env.logger,
        reportFailedOpen,
      );

      // Said here, so a `dispatch` hook still working after `next()` does not count as waiting.
      if (!opened.head.done) onContent?.();

      // Some SDKs end an aborted stream without an error, so only a live call proves it was empty.
      if (opened.head.done && !params.signal?.aborted) {
        args.onProviderFailure?.(emptyStreamError());
      }
    });

    const { head, rest, emptyUsage } = opened;

    // Same error and report as an empty non-streaming response, so both are treated alike.
    if (head.done) {
      const error = emptyStreamError();
      if (emptyUsage) reportFailedOpen(emptyUsage, error);
      throw error;
    }

    // Snapshot: `release` is cleared below once ownership passes to the stream.
    const releaseAtOpen = release;

    const result = buildStreamResult(rest, head, {
      requestId,
      model,
      providerName: env.providerName,
      isFallback: env.isFallback,
      chunkIdleTimeoutMs,
      readerStallTimeoutMs: env.readerStallTimeoutMs,
      streamController,
      logger: env.logger,
      signal: params.signal,
      maxRetryAfterMs: env.maxRetryAfterMs,
      onRateLimitHint: (hint) => {
        env.limiter?.reactToRateLimitHint(hint);
      },
      onStreamSuccess: (_usage) => {
        // Nothing here: `finalize` decides success, since its shaping or
        // soft failure check can still reject the response.
      },
      onStreamFailure: (normalized, usage) => {
        // A 429 can also arrive after the stream opened.
        reactToRateLimitError(env.limiter, normalized);

        // Only an idle timeout trips the breaker mid-stream, or a provider
        // that hangs after one chunk would never open it.
        if (normalized.type === 'timeout') {
          gateway.recordFailure(attempt, params.signal, state, normalized.code);
        } else {
          gateway.releaseTrial(attempt, params.signal, state);
        }

        if (usage && normalized.type !== 'aborted') {
          env.usageReporter.reportFailure(
            usage,
            normalized,
            attempt,
            gateway.buildAttemptContext(attempt, params.signal, state),
            true,
          );
        }

        releaseAtOpen?.(env.usageReporter.actualTokensFor(usage));
      },
      finalize: (
        textAcc,
        wireToolCalls,
        usage,
        thinking,
        finishReason,
        schemaFailed,
        incomplete,
        refused,
      ) => {
        const actualTokens = env.usageReporter.actualTokensFor(usage);

        try {
          const finalized = finalizeResponse(
            textAcc,
            wireToolCalls,
            params,
            useJson,
            usage,
            requestId,
            attempt,
            state,
            { ...finalizeDependencies(env, gateway, model), afterContent: true },
            finishReason === 'length',
            thinking,
            // Only its presence is read, and the text is never shown.
            refused ? 'refused' : undefined,
            schemaFailed,
            incomplete,
          );

          releaseAtOpen?.(actualTokens, true);
          args.onFinish?.(finishReason);

          return finalized;
        } catch (error) {
          // Free the slot without growing AIMD for a rejected response.
          releaseAtOpen?.(actualTokens);

          // The retry loop already saw this attempt succeed when the stream
          // opened, so the breaker outcome is recorded here.
          if (error instanceof LLMError && countsTowardBreaker(error)) {
            gateway.recordFailure(attempt, params.signal, state, error.code);
          } else {
            gateway.releaseTrial(attempt, params.signal, state);
          }

          throw error;
        }
      },
    });

    release = undefined;

    return result;
  } finally {
    // Only reached with a live release when opening the stream threw.
    release?.();
  }
}

/** A stream that ended before any content. */
function emptyStreamError(): LLMError {
  return new LLMError('Empty LLM response', 'api', { code: 'empty_response' });
}

/** Where `readUntilContent` stopped. */
interface OpenedRead {
  head: IteratorResult<WireStreamChunk>;
  rest: AsyncIterator<WireStreamChunk>;
  /** The usage of a stream that ended with no content. */
  emptyUsage?: WireUsageChunk;
}

/**
 * Reads past pings and rate limit hints until the first content chunk or the
 * end. A usage chunk seen on the way is replayed ahead of that content. On
 * failure the stream is closed and any usage seen goes to `onFailedUsage`.
 * Runs inside `dispatchToProvider`, which feeds the error to AIMD.
 */
async function readUntilContent(
  iterator: AsyncIterator<WireStreamChunk>,
  first: IteratorResult<WireStreamChunk>,
  chunkIdleTimeoutMs: number | undefined,
  streamController: AbortController,
  signal: AbortSignal | undefined,
  limiter: RateLimiterAdapter | undefined,
  logger: Logger,
  onFailedUsage: (usage: WireUsageChunk, error: unknown) => void,
): Promise<OpenedRead> {
  const held: WireStreamChunk[] = [];
  let current = first;
  let refused = false;
  let schemaFailed = false;
  let cutOff = false;
  const lastUsage = (): WireUsageChunk | undefined =>
    held.reduce<WireUsageChunk | undefined>(
      (last, chunk) => (chunk.type === 'usage' ? chunk.usage : last),
      undefined,
    );

  try {
    while (!current.done && !isContentChunk(current.value)) {
      const chunk = current.value;

      if (chunk.type === 'rate_limit_hint') {
        limiter?.reactToRateLimitHint(chunk.hint);
      } else if (chunk.type !== 'ping') {
        // A refusal is held too, so one that comes before text is still seen by the accumulator.
        if (chunk.type === 'refusal') refused = true;
        if (chunk.type === 'finish') {
          schemaFailed = isSchemaFailure(chunk.reason);
          // With no content, hitting the token limit is a cutoff too.
          cutOff = chunk.incomplete === true || chunk.reason === 'length';
        }
        held.push(chunk);
      }

      current = await withChunkIdleTimeout(
        () => raceAbort(iterator.next(), signal),
        chunkIdleTimeoutMs,
        () => streamController.abort(),
        logger,
      );
    }

    // Read to the end first so the usage chunk after a refusal is reported. Content wins.
    if (current.done && refused) throw refusalError();
    if (current.done && schemaFailed) throw schemaEnforcementError();
    if (current.done && cutOff) throw incompleteError(undefined);
  } catch (error) {
    closeIterator(iterator, streamController);

    const usage = lastUsage();
    if (usage) onFailedUsage(usage, error);

    throw error;
  }

  if (current.done) return { head: current, rest: iterator, emptyUsage: lastUsage() };
  if (held.length === 0) return { head: current, rest: iterator };

  // Replays the held chunks, then the content chunk, then the live stream.
  const queue: WireStreamChunk[] = [...held.slice(1), current.value];
  const rest: AsyncIterator<WireStreamChunk> = {
    next: () => {
      const queued = queue.shift();
      return queued ? Promise.resolve({ done: false, value: queued }) : iterator.next();
    },
    return: async () => iterator.return?.() ?? { done: true, value: undefined },
  };

  return { head: { done: false, value: held[0]! }, rest };
}

/** A non empty text delta or a tool call delta. An empty text delta is not content. */
function isContentChunk(chunk: WireStreamChunk): boolean {
  return (chunk.type === 'text-delta' && chunk.delta !== '') || chunk.type === 'tool_call_delta';
}
