import { mapFinishReason } from '../internal/finishReason.js';
import { refusalReason } from '../internal/refusalReason.js';
import { createToolCallId } from '../internal/toolCallIds.js';

import type { ToolCallMetadata, WireToolCall } from '../../types/index.js';
import type { GeminiResponse, GeminiUsage } from './types.js';

/** Copies a part's `thoughtSignature` as is; an unsigned part gets no `providerMetadata`. */
export function geminiReplayFields(part: { thoughtSignature?: unknown }): {
  providerMetadata?: ToolCallMetadata;
} {
  return typeof part.thoughtSignature === 'string'
    ? { providerMetadata: { gemini: { thoughtSignature: part.thoughtSignature } } }
    : {};
}

/**
 * Maps Gemini's usage metadata onto the wire usage shape. Gemini reports thinking apart from the
 * candidates but bills it as output, so both count as completion tokens.
 */
export function toWireUsage(usage: GeminiUsage | undefined) {
  const candidates = usage?.candidatesTokenCount;
  const thoughts = usage?.thoughtsTokenCount;

  return {
    prompt_tokens: usage?.promptTokenCount,
    completion_tokens: thoughts === undefined ? candidates : (candidates ?? 0) + thoughts,
    total_tokens: usage?.totalTokenCount,
    prompt_tokens_details: { cached_tokens: usage?.cachedContentTokenCount },
    ...(usage?.thoughtsTokenCount !== undefined
      ? { completion_tokens_details: { reasoning_tokens: usage.thoughtsTokenCount } }
      : {}),
  };
}

const FINISH_REASONS = {
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'content_filter',
  BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter',
  SPII: 'content_filter',
} as const;

/**
 * The shared finish reason for a candidate's `finishReason`. Gemini has none for tool calls and
 * says `STOP`, so that one reads as `tool_calls` when the answer called a function. A refused
 * answer keeps `stop`, which core reports as `refusal`.
 */
export function geminiFinishReason(reason: string | null | undefined, calledTools: boolean) {
  const mapped = mapFinishReason(reason, FINISH_REASONS);

  return mapped === 'stop' && calledTools ? 'tool_calls' : mapped;
}

/**
 * `finishReason`s where Gemini declined. `RECITATION`, `LANGUAGE` and `OTHER` stay `empty_response`,
 * since they depend on what was generated and a retry or another provider can succeed. A finish
 * reason added to the API later also falls through to `empty_response`, which retries, until it is
 * added here.
 */
const REFUSAL_FINISH_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
]);

/**
 * The wire `refusal` for a response or chunk. Any `promptFeedback.blockReason` counts as one,
 * `OTHER` included, unlike a candidate `finishReason` of `OTHER`: the block is on the prompt, so
 * every retry is blocked the same way.
 */
export function geminiRefusal(
  candidate: { finishReason?: string } | undefined,
  promptFeedback: { blockReason?: string } | undefined,
): { refusal?: string } {
  const blockReason = promptFeedback?.blockReason;

  if (blockReason && blockReason !== 'BLOCKED_REASON_UNSPECIFIED') return { refusal: blockReason };

  return refusalReason(candidate?.finishReason, REFUSAL_FINISH_REASONS);
}

/** Maps a Gemini response onto the wire response, naming each function call. */
export function toWireResponse(response: GeminiResponse) {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const text = parts.map((p) => p.text ?? '').join('');
  const functionCalls = parts.filter((p) => p.functionCall);

  let wireToolCalls: WireToolCall[] | undefined;
  const refusal = geminiRefusal(response.candidates?.[0], response.promptFeedback);
  const finish = geminiFinishReason(
    response.candidates?.[0]?.finishReason,
    functionCalls.length > 0 && !refusal.refusal,
  );

  if (functionCalls.length) {
    wireToolCalls = functionCalls.map((p) => {
      // INVARIANT: typed optional like the SDK, but Gemini always
      // names a function call part.
      const name = p.functionCall!.name!;
      const nativeId = p.functionCall!.id;

      return {
        // Gemini 3 and later send a native id; earlier models get
        // one synthesized.
        id: nativeId ?? createToolCallId(name),
        type: 'function' as const,
        function: {
          name,
          arguments: JSON.stringify(p.functionCall!.args ?? {}),
        },
        ...geminiReplayFields(p),
      };
    });
  }

  return {
    choices: [
      {
        message: {
          content: text,
          ...(wireToolCalls ? { tool_calls: wireToolCalls } : {}),
          ...refusal,
        },
        ...(finish ? { finish_reason: finish } : {}),
      },
    ],
    usage: toWireUsage(response.usageMetadata),
  };
}
