import { assertStreamFinished } from '../internal/streamEnd.js';
import { createToolCallId } from '../internal/toolCallIds.js';
import { geminiFinishReason, geminiRefusal, geminiReplayFields, toWireUsage } from './response.js';

import type { WireStreamChunk } from '../../types/index.js';
import type { GeminiStream, GeminiUsage } from './types.js';

/**
 * Translates Gemini's partial responses into wire chunks. Function calls
 * arrive whole, so each is one complete `tool_call_delta`.
 */
export async function* toWireStreamChunks(stream: GeminiStream): AsyncGenerator<WireStreamChunk> {
  let toolCallIndex = 0;
  let lastUsage: GeminiUsage | undefined;
  let finished = false;
  let refused = false;
  let reportedToolCalls = false;

  for await (const chunk of stream) {
    const parts = chunk.candidates?.[0]?.content?.parts ?? [];

    for (const part of parts) {
      if (part.text) {
        yield { type: 'text-delta', delta: part.text };
      }

      if (part.functionCall) {
        const name = part.functionCall.name;
        const nativeId = part.functionCall.id;

        yield {
          type: 'tool_call_delta',
          index: toolCallIndex,
          id: nativeId ?? (name ? createToolCallId(name) : undefined),
          name: part.functionCall.name,
          argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
          // INVARIANT: Gemini sends each call's args whole, never
          // incrementally. The "INVARIANT: hardcodes complete: true"
          // stream test guards this.
          complete: true,
          ...geminiReplayFields(part),
        } satisfies WireStreamChunk;
        toolCallIndex++;
      }
    }

    // After the parts, so content in the same chunk still counts.
    if (geminiRefusal(chunk.candidates?.[0], chunk.promptFeedback).refusal) {
      // A blocked prompt has no candidate, so no finish reason either.
      finished = true;
      refused = true;
      yield { type: 'refusal' };
      // A block that arrives after `tool_calls` still wins: core reads a later `stop` as refused.
      if (reportedToolCalls) yield { type: 'finish', reason: 'stop' };
    }

    const finish = geminiFinishReason(
      chunk.candidates?.[0]?.finishReason,
      toolCallIndex > 0 && !refused,
    );
    if (finish) {
      finished = true;
      reportedToolCalls = finish === 'tool_calls';
      yield { type: 'finish', reason: finish };
    }

    if (chunk.usageMetadata) {
      lastUsage = chunk.usageMetadata;
    }
  }

  // Gemini only reliably reports usage on the last chunk.
  if (lastUsage) {
    yield { type: 'usage', usage: toWireUsage(lastUsage) };
  }

  assertStreamFinished(finished);
}
