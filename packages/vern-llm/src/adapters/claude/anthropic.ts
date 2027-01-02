import { MAX_TIMER_DELAY_MS } from '../../internal/execution/utils/deadline.utils.js';
import {
  attachRateLimitHint,
  parseAnthropicRateLimitHeaders,
} from '../../internal/utils/rate-limit/rateLimitHint.utils.js';
import { rateLimitHintChunk, sendWithHeaders } from '../internal/rateLimitHeaders.js';
import {
  resolveEffortTokenTable,
  type EffortTokenTable,
} from '../internal/reasoningBudget.utils.js';
import { readMaxRetries, sdkRetryWarning } from '../internal/sdkRetries.js';
import { ANTHROPIC_ERROR_STATUSES, withStreamErrorStatus } from '../internal/streamErrors.js';
import { buildAnthropicRequestBody } from './request.js';
import { toWireResponse } from './response.js';
import { toWireStreamChunks } from './stream.js';

import type { LLMClient } from '../../types/index.js';
import type { ModelCapabilityOverride } from '../internal/nativeStructuredOutput.js';
import type {
  AnthropicClient,
  AnthropicRequestBody,
  AnthropicResponse,
  AnthropicStreamEvent,
} from './types.js';

/** Optional configuration for `fromAnthropic`. */
export interface AnthropicAdapterOptions {
  /**
   * Models that support native structured output (`output_config.format`),
   * which can be combined with real `tools`. No default: other models
   * emulate `jsonSchema` as a forced tool call.
   */
  nativeStructuredOutputModels?: ModelCapabilityOverride;
  /** Overrides the token count each `reasoningEffort` tier maps onto. Omitted tiers keep the default. */
  reasoningEffortTokens?: Partial<EffortTokenTable>;
  /**
   * Adds models that only accept adaptive thinking, on top of the built in
   * rule (Claude 4.7 and later, in any family).
   */
  adaptiveOnlyModels?: ModelCapabilityOverride;
  /**
   * Replaces the built in list of models that reject a forced `tool_choice`
   * (Claude Fable and Mythos 5.1, Opus and Sonnet 5.5, and later, every Claude major 6
   * and later). On these, `toolChoice: 'required'` or `{ name }` throws
   * `unsupported_capability` before dispatch, and `jsonSchema` always uses
   * native structured output.
   */
  forcedToolChoiceUnsupportedModels?: ModelCapabilityOverride;
  /**
   * Sends `temperature`. Default `false`: API version `2026-10-21`, which every
   * `@anthropic-ai/sdk` 1.x client sends, rejects it on all models. Set `true`
   * only for a client pinned to an older API version. Claude 4.7 and later still
   * never get it, and neither does a request with thinking on.
   */
  sendTemperature?: boolean;
  /**
   * Whether `messages.create` supports `.withResponse()`, which AIMD's
   * proactive path needs. Default `false`, since a fake or thin wrapper
   * won't implement it.
   */
  supportsWithResponse?: boolean;
}

/**
 * Wraps an Anthropic SDK client as an `LLMClient`. `jsonSchema` uses native
 * structured output on covered models and a forced tool call elsewhere,
 * which can't be combined with `tools`. `json_object` throws, since
 * Anthropic can't guarantee it.
 */
export function fromAnthropic(
  anthropicClient: AnthropicClient,
  options?: AnthropicAdapterOptions,
): LLMClient {
  const effortTokenTable = resolveEffortTokenTable(options?.reasoningEffortTokens);
  const supportsWithResponse = options?.supportsWithResponse ?? false;
  const warnOnSdkRetries = sdkRetryWarning(
    'anthropic',
    () => readMaxRetries(anthropicClient),
    'Pass maxRetries: 0 to the client',
  );

  const buildBody = (params: Parameters<LLMClient['chat']['completions']['create']>[0]) =>
    buildAnthropicRequestBody(
      params,
      options?.nativeStructuredOutputModels,
      effortTokenTable,
      options?.adaptiveOnlyModels,
      options?.forcedToolChoiceUnsupportedModels,
      options?.sendTemperature,
    );

  // The body is widened since, with `stream: true`, the SDK takes an extra
  // field and returns an iterable of events the structural type doesn't cover.
  //
  // The SDK refuses a large `max_tokens` without a stream unless a timeout is set, before
  // anything is sent. That call goes again with the longest timer, so `timeoutMs` still ends it.
  // A client with its own timeout is never refused, so that one is kept. The SDK's own retries
  // are off for that second try, so a long request is only sent again by VernLLM.
  const send = <T>(body: unknown, signal: { signal: AbortSignal }) => {
    const attempt = (options: Parameters<AnthropicClient['messages']['create']>[1]) =>
      sendWithHeaders<T>(
        () => anthropicClient.messages.create(body as AnthropicRequestBody, options),
        supportsWithResponse,
      );

    return attempt(signal).catch((error: Error | undefined) => {
      if (!String(error?.message).startsWith('Streaming is required')) throw error;

      return attempt({ ...signal, timeout: MAX_TIMER_DELAY_MS, maxRetries: 0 });
    });
  };

  return {
    // Lets core send `schema` as a JSON Schema instead of requesting
    // json_object, which this adapter throws on.
    supportsJsonObjectMode: false,
    // Anthropic's input rate limit skips cache reads, so the limiter must too.
    cacheReadsCountTowardRateLimit: false,
    adapter: { name: 'anthropic', provider: 'anthropic' },
    setLogger: warnOnSdkRetries,
    chat: {
      completions: {
        async create(params, requestOptions) {
          const { body, toolName } = buildBody(params);
          const { data, headers } = await send<AnthropicResponse>(body, requestOptions);
          const result = toWireResponse(data, toolName, params.response_format !== undefined);

          if (headers) attachRateLimitHint(result, parseAnthropicRateLimitHeaders(headers));

          return result;
        },

        async *createStream(params, requestOptions) {
          const { body, toolName } = buildBody(params);
          const { data: stream, headers } = await send<AsyncIterable<AnthropicStreamEvent>>(
            { ...body, stream: true },
            requestOptions,
          );

          // Headers arrive before the body, so the hint precedes content.
          if (headers) {
            const hint = rateLimitHintChunk(parseAnthropicRateLimitHeaders(headers));
            if (hint) yield hint;
          }

          yield* toWireStreamChunks(
            withStreamErrorStatus(stream, ANTHROPIC_ERROR_STATUSES),
            toolName,
            params.response_format !== undefined,
          );
        },
      },
    },
  };
}
