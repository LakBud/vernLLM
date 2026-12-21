import { fallbackToolCallId } from './toolCallIds.js';
import { normalizeUsage } from './usage.js';

import type { WireStreamChunk } from '../../types/index.js';
import type { OpenAIStreamChunk } from './types.js';

type StreamToolCall = NonNullable<
  NonNullable<NonNullable<OpenAIStreamChunk['choices']>[number]['delta']>['tool_calls']
>[number];

/** Which tool call a delta without `index` belongs to, kept for one stream. */
export interface ToolCallIndexState {
  /** The call the last delta went to, with what its first delta carried. */
  open?: { index: number; id?: string; named: boolean };
  /** The lowest index no call has used yet. */
  next: number;
}

export function createToolCallIndexState(): ToolCallIndexState {
  return { next: 0 };
}

/**
 * The provider's `index` when it sends one. Without it, a new `id`, or a
 * `name` when the open call started with one, starts the next call, and
 * anything else continues the open call. Without this, every call missing an
 * index would share one accumulator entry and their arguments would be joined.
 */
function resolveToolCallIndex(toolCall: StreamToolCall, state: ToolCallIndexState): number {
  // Gemini can send an empty id, which says nothing about which call this is.
  const id = toolCall.id || undefined;
  const named = Boolean(toolCall.function?.name);
  const open = state.open;
  const index =
    toolCall.index ??
    (open === undefined || (id !== undefined ? id !== open.id : named && open.named)
      ? state.next
      : open.index);

  // Deltas with an index move the open call too, so a provider that sends it
  // only on each call's first delta keeps the rest of that call together.
  if (open?.index !== index) state.open = { index, id, named };
  state.next = Math.max(state.next, index + 1);
  return index;
}

/**
 * Translates one stream chunk. OpenAI's per-call `index` on tool call deltas
 * matches `tool_call_delta.index`, so it passes straight through. A provider
 * that leaves it out gets one from `state`, shared across the stream's chunks.
 */
export function* toWireStreamChunks(
  chunk: OpenAIStreamChunk,
  state: ToolCallIndexState,
): Generator<WireStreamChunk> {
  const delta = chunk.choices?.[0]?.delta;

  if (delta?.content) {
    yield { type: 'text-delta', delta: delta.content };
  }

  if (delta?.refusal) {
    yield { type: 'refusal', delta: delta.refusal };
  }

  if (delta?.tool_calls?.length) {
    for (const toolCall of delta.tool_calls) {
      const open = state.open;
      const index = resolveToolCallIndex(toolCall, state);
      const name = toolCall.function?.name;
      yield {
        type: 'tool_call_delta',
        index,
        // A call's first delta carries its name. Without an id there, the call
        // gets the same fallback id a plain response would give it.
        id:
          toolCall.id ||
          (name && state.open !== open ? fallbackToolCallId(name, index) : toolCall.id),
        name,
        argumentsDelta: toolCall.function?.arguments,
      };
    }
  }

  const finishReason = chunk.choices?.[0]?.finish_reason;
  if (finishReason) {
    yield { type: 'finish', reason: finishReason };
  }

  if (chunk.usage) {
    yield { type: 'usage', usage: normalizeUsage(chunk.usage) };
  }
}
