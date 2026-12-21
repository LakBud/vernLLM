import { fillToolCallIds } from './toolCallIds.js';
import { normalizeUsage } from './usage.js';

import type { WireStreamChunk } from '../../types/index.js';
import type { OpenAIStreamChunk } from './types.js';

type StreamToolCall = NonNullable<
  NonNullable<NonNullable<OpenAIStreamChunk['choices']>[number]['delta']>['tool_calls']
>[number];

/** One streamed tool call, with what its deltas have carried so far. */
interface StreamCall {
  /** The index sent onward for this call. */
  index: number;
  id?: string;
  name?: string;
}

/** The tool calls seen so far in one stream. */
export interface ToolCallIndexState {
  /** Each call, keyed by the index sent onward. */
  calls: Map<number, StreamCall>;
  /** The index sent onward for each `index` the provider sent. */
  provided: Map<number, number>;
  /** The index of the call each provider id belongs to. */
  ids: Map<string, number>;
  /** The call the last delta went to. */
  open?: StreamCall;
  /** The lowest index no call has used yet. */
  next: number;
}

export function createToolCallIndexState(): ToolCallIndexState {
  return { calls: new Map(), provided: new Map(), ids: new Map(), next: 0 };
}

/**
 * The index a delta belongs to, recording what it carried. Without this, every
 * call missing an index would share one accumulator entry.
 */
function resolveToolCallIndex(
  toolCall: StreamToolCall,
  id: string | undefined,
  name: string | undefined,
  state: ToolCallIndexState,
): number {
  const index = chooseIndex(toolCall.index, id, name, state);
  recordDelta(index, id, name, state);
  return index;
}

/**
 * A delta whose id an earlier call has belongs to that call, since a provider
 * id names one call. Otherwise the provider's `index` decides when it sends
 * one, and the open call when it does not.
 */
function chooseIndex(
  provided: number | undefined,
  id: string | undefined,
  name: string | undefined,
  state: ToolCallIndexState,
): number {
  const known = id === undefined ? undefined : state.ids.get(id);
  if (typeof provided === 'number') return indexForProvided(provided, known, state);
  if (known !== undefined) return known;
  const open = state.open;
  return open === undefined || startsAnotherCall(open, id, name) ? state.next : open.index;
}

/**
 * The provider's `index`, moved to a free index if a call without one already
 * took it, and kept so its later deltas go to the same call.
 */
function indexForProvided(
  provided: number,
  known: number | undefined,
  state: ToolCallIndexState,
): number {
  const index =
    state.provided.get(provided) ?? known ?? (state.calls.has(provided) ? state.next : provided);
  state.provided.set(provided, index);
  return index;
}

/**
 * Without an index, a second id or a second name means another call. Anything
 * else, such as an argument fragment or a call's late id or name, continues the
 * open call.
 */
function startsAnotherCall(
  open: StreamCall,
  id: string | undefined,
  name: string | undefined,
): boolean {
  return (
    (id !== undefined && open.id !== undefined) || (name !== undefined && open.name !== undefined)
  );
}

/** Merges what a delta carried into its call, and makes that call the open one. */
function recordDelta(
  index: number,
  id: string | undefined,
  name: string | undefined,
  state: ToolCallIndexState,
): void {
  const call = state.calls.get(index) ?? { index };
  call.id ??= id;
  call.name ??= name;
  state.calls.set(index, call);
  if (id !== undefined && !state.ids.has(id)) state.ids.set(id, index);
  state.open = call;
  state.next = Math.max(state.next, index + 1);
}

/**
 * One closing delta per streamed call the provider sent no id for, carrying the
 * same fallback id a plain response would give it. Sent once the stream ends,
 * since a provider can send a call's id on any of its deltas and every id in
 * the response must be known to keep the fallback unique.
 */
export function* finishToolCallIds(state: ToolCallIndexState): Generator<WireStreamChunk> {
  const calls = [...state.calls.values()].sort((a, b) => a.index - b.index);
  const ids = fillToolCallIds(calls);
  for (const [position, call] of calls.entries()) {
    if (call.id === undefined) {
      yield { type: 'tool_call_delta', index: call.index, id: ids[position]! };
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
