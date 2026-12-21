import { fillToolCallIds } from './toolCallIds.js';
import { normalizeUsage } from './usage.js';

import type { WireStreamChunk } from '../../types/index.js';
import type { OpenAIStreamChunk } from './types.js';

type StreamToolCall = NonNullable<
  NonNullable<NonNullable<OpenAIStreamChunk['choices']>[number]['delta']>['tool_calls']
>[number];

/** The tool calls seen so far in one stream, keyed by the index sent onward. */
export interface ToolCallIndexState {
  /** What each call's deltas have carried so far. */
  calls: Map<number, { id?: string; name?: string }>;
  /** The index sent onward for each `index` the provider sent. */
  provided: Map<number, number>;
  /** The index of the call the last delta went to. */
  open?: number;
  /** The lowest index no call has used yet. */
  next: number;
}

export function createToolCallIndexState(): ToolCallIndexState {
  return { calls: new Map(), provided: new Map(), next: 0 };
}

/**
 * The provider's `index` when it sends one, moved to a free index if a call
 * without one already took it. Without an index, a new `id`, or a `name` when
 * the open call already has one, starts the next call, and anything else, such
 * as an argument fragment or a call's late id or name, continues the open call.
 * Without this, every call missing an index would share one accumulator entry.
 */
function resolveToolCallIndex(
  toolCall: StreamToolCall,
  id: string | undefined,
  name: string | undefined,
  state: ToolCallIndexState,
): number {
  const open = state.open === undefined ? undefined : state.calls.get(state.open)!;
  let index: number;
  if (typeof toolCall.index === 'number') {
    index =
      state.provided.get(toolCall.index) ??
      (state.calls.has(toolCall.index) ? state.next : toolCall.index);
    state.provided.set(toolCall.index, index);
  } else if (
    open === undefined ||
    // A delta that repeats the open call's own id belongs to that call.
    ((id === undefined || id !== open.id) &&
      ((id !== undefined && open.id !== undefined) ||
        (name !== undefined && open.name !== undefined)))
  ) {
    index = state.next;
  } else {
    index = state.open!;
  }

  const call = state.calls.get(index) ?? {};
  call.id ??= id;
  call.name ??= name;
  state.calls.set(index, call);
  state.open = index;
  state.next = Math.max(state.next, index + 1);
  return index;
}

/**
 * One closing delta per streamed call the provider sent no id for, carrying the
 * same fallback id a plain response would give it. Sent once the stream ends,
 * since a provider can send a call's id on any of its deltas and every id in
 * the response must be known to keep the fallback unique.
 */
export function* finishToolCallIds(state: ToolCallIndexState): Generator<WireStreamChunk> {
  const indexes = [...state.calls.keys()].sort((a, b) => a - b);
  const calls = indexes.map((index) => state.calls.get(index)!);
  const ids = fillToolCallIds(calls);
  for (const [position, index] of indexes.entries()) {
    if (calls[position]!.id === undefined) {
      yield { type: 'tool_call_delta', index, id: ids[position]! };
    }
  }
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
      // Gemini can send an empty id or name, which says nothing about the call.
      const id = toolCall.id || undefined;
      const name = toolCall.function?.name || undefined;
      yield {
        type: 'tool_call_delta',
        index: resolveToolCallIndex(toolCall, id, name, state),
        // Only an id the provider sent. A call with none gets one from
        // `finishToolCallIds` once the stream ends.
        id,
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
