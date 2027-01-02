import { throwMissingForcedJsonSchemaTool } from '../internal/forcedJsonSchemaTool.js';
import { assertStreamFinished } from '../internal/streamEnd.js';
import {
  claudeFinishReason,
  FINISHED_STOP_REASONS,
  promptTokens,
  promptTokensDetails,
  REFUSAL_STOP_REASONS,
} from './response.js';

import type { ThinkingBlock, WireStreamChunk } from '../../types/index.js';
import type { WireFinishReason } from '../internal/finishReason.js';
import type { AnthropicStreamEvent, AnthropicUsage } from './types.js';

type StreamEvent<T extends AnthropicStreamEvent['type']> = Extract<
  AnthropicStreamEvent,
  { type: T }
>;

/** What the stream loop remembers between events. */
interface StreamState {
  /** The forced json-schema tool, whose input is the structured output. */
  toolName: string | undefined;
  /**
   * Deltas only carry a block index, so each block's kind is kept. A
   * `json-tool` block's input is re-emitted as text, the streaming
   * counterpart of `create` unwrapping the forced tool.
   */
  blockKinds: Map<number, 'text' | 'tool_use' | 'json-tool'>;
  /** Reasoning is only usable once whole, so it is gathered per block until its stop event. */
  thinkingBlocks: Map<number, ThinkingBlock>;
  /** `message_start`'s usage, completed by `message_delta`'s cumulative input counts. */
  startUsage: AnthropicUsage | undefined;
  sawJsonTool: boolean;
  /**
   * The forced tool's input, held back while it may still be an empty object, which only the stop
   * reason can judge. `undefined` once passed on.
   */
  heldInput: string | undefined;
  /** A refusal stop was seen. */
  refused: boolean;
  /** The stop reason, once seen: the stream then ended where the provider meant it to. */
  finish: WireFinishReason | undefined;
  /** The answer was cut off by the token limit or the context window. */
  cutOff: boolean;
  /** Text other than whitespace was passed on. */
  sawText: boolean;
  /** A tool call was passed on. The forced tool is not one. */
  sawToolCall: boolean;
}

function* onBlockStart(
  state: StreamState,
  event: StreamEvent<'content_block_start'>,
): Generator<WireStreamChunk> {
  const block = event.content_block;

  switch (block.type) {
    case 'tool_use': {
      // Only the first call of the forced tool is the answer, as on a plain call.
      const kind = block.name === state.toolName && !state.sawJsonTool ? 'json-tool' : 'tool_use';
      state.blockKinds.set(event.index, kind);

      if (kind === 'json-tool') {
        state.sawJsonTool = true;
      } else if (!state.toolName) {
        // With a forced tool in play, any other tool_use block is
        // unexpected and would corrupt the JSON the caller expects.
        state.sawToolCall = true;
        yield { type: 'tool_call_delta', index: event.index, id: block.id, name: block.name };
      }
      return;
    }
    case 'thinking':
      state.thinkingBlocks.set(event.index, {
        type: 'thinking',
        thinking: block.thinking ?? '',
        signature: block.signature ?? '',
      });
      return;
    case 'redacted_thinking':
      state.thinkingBlocks.set(event.index, { type: 'redacted_thinking', data: block.data ?? '' });
      return;
    default:
      state.blockKinds.set(event.index, 'text');
  }
}

function* onBlockDelta(
  state: StreamState,
  event: StreamEvent<'content_block_delta'>,
): Generator<WireStreamChunk> {
  const { delta } = event;

  switch (delta.type) {
    case 'text_delta':
      // Text next to a forced json-schema tool would corrupt its JSON
      // payload in the same buffer, so it is dropped then. A dropped delta still pings, so it
      // counts against the idle timeout as the live stream it is.
      if (delta.text?.trim()) state.sawText = true;
      yield state.toolName ? { type: 'ping' } : { type: 'text-delta', delta: delta.text };
      return;
    case 'thinking_delta': {
      const block = state.thinkingBlocks.get(event.index);
      if (block?.type === 'thinking') block.thinking += delta.thinking;
      // Reasoning reaches the caller only at content_block_stop, so a ping
      // keeps a long thinking block from idling out.
      yield { type: 'ping' };
      return;
    }
    case 'signature_delta': {
      const block = state.thinkingBlocks.get(event.index);
      if (block?.type === 'thinking') block.signature += delta.signature;
      yield { type: 'ping' };
      return;
    }
    case 'input_json_delta':
      if (state.blockKinds.get(event.index) === 'json-tool') {
        yield* toolInput(state, delta.partial_json);
      } else if (!state.toolName) {
        yield { type: 'tool_call_delta', index: event.index, argumentsDelta: delta.partial_json };
      } else {
        yield { type: 'ping' };
      }
  }
}

function* onBlockStop(
  state: StreamState,
  event: StreamEvent<'content_block_stop'>,
): Generator<WireStreamChunk> {
  const block = state.thinkingBlocks.get(event.index);

  if (block) {
    state.thinkingBlocks.delete(event.index);
    yield { type: 'thinking_block', block };
  }
}

const CUMULATIVE_INPUT_KEYS = [
  'input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
] as const;

/**
 * `message_start`'s usage with `message_delta`'s input counts laid over it. Those are cumulative
 * whole message totals, omitted when they don't apply, so, as in Anthropic's own stream
 * accumulator, a present value overwrites and is never added.
 */
function withCumulativeInput(
  start: AnthropicUsage | undefined,
  delta: StreamEvent<'message_delta'>['usage'],
): AnthropicUsage {
  const merged: AnthropicUsage = { ...start };

  for (const key of CUMULATIVE_INPUT_KEYS) {
    const value = delta?.[key];
    if (value !== undefined && value !== null) merged[key] = value;
  }

  return merged;
}

/** The start of an empty object, or all of one, which is also what no input looks like. */
const MAY_BE_EMPTY_OBJECT = /^\s*(\{\s*(\}\s*)?)?$/;
/** No input, or a whole empty object. */
const IS_EMPTY_INPUT = /^\s*(\{\s*\}\s*)?$/;

/** Passes on a forced tool's input, holding it while it may still be an empty object. */
function* toolInput(state: StreamState, part: string): Generator<WireStreamChunk> {
  if (state.heldInput === undefined) {
    yield { type: 'text-delta', delta: part };
    return;
  }

  state.heldInput += part;

  if (MAY_BE_EMPTY_OBJECT.test(state.heldInput)) {
    // Held input still resets the idle timeout.
    yield { type: 'ping' };
    return;
  }

  yield { type: 'text-delta', delta: state.heldInput };
  state.heldInput = undefined;
}

/**
 * Settles input still held at the stop reason. An empty object, sent or implied by no input, is
 * `{}` only if the answer finished, as on a plain call. A call that was cut off or refused leaves
 * no answer. Anything else unfinished is passed on as it is.
 */
function* heldToolInput(state: StreamState, stopReason: string): Generator<WireStreamChunk> {
  if (!state.sawJsonTool || state.heldInput === undefined) return;

  const empty = IS_EMPTY_INPUT.test(state.heldInput);
  if (empty && !FINISHED_STOP_REASONS.has(stopReason)) return;

  yield { type: 'text-delta', delta: empty ? '{}' : state.heldInput };
  state.heldInput = undefined;
}

function usageChunk(state: StreamState, event: StreamEvent<'message_delta'>): WireStreamChunk {
  const usage = withCumulativeInput(state.startUsage, event.usage);
  const inputTokens = promptTokens(usage) ?? 0;
  const outputTokens = event.usage?.output_tokens ?? 0;
  const thinkingTokens = event.usage?.output_tokens_details?.thinking_tokens;

  return {
    type: 'usage',
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      prompt_tokens_details: promptTokensDetails(usage),
      ...(thinkingTokens !== undefined
        ? { completion_tokens_details: { reasoning_tokens: thinkingTokens } }
        : {}),
    },
  };
}

/**
 * Translates Anthropic stream events into wire chunks. With `toolName` set,
 * only the forced json-schema tool's input comes through, as text.
 */
export async function* toWireStreamChunks(
  stream: AsyncIterable<AnthropicStreamEvent>,
  toolName: string | undefined,
  structured = false,
): AsyncGenerator<WireStreamChunk> {
  const state: StreamState = {
    toolName,
    blockKinds: new Map(),
    thinkingBlocks: new Map(),
    startUsage: undefined,
    sawJsonTool: false,
    heldInput: '',
    refused: false,
    finish: undefined,
    cutOff: false,
    sawText: false,
    sawToolCall: false,
  };

  for await (const event of stream) {
    switch (event.type) {
      case 'message_start':
        state.startUsage = event.message.usage;
        break;
      case 'content_block_start':
        yield* onBlockStart(state, event);
        break;
      case 'content_block_delta':
        yield* onBlockDelta(state, event);
        break;
      case 'content_block_stop':
        yield* onBlockStop(state, event);
        break;
      case 'message_delta':
        if (event.delta?.stop_reason && REFUSAL_STOP_REASONS.has(event.delta.stop_reason)) {
          state.refused = true;
          yield { type: 'refusal' };
        }
        if (event.delta?.stop_reason) {
          state.finish = claudeFinishReason(event.delta.stop_reason)!;
          const contextFull = event.delta.stop_reason === 'model_context_window_exceeded';
          state.cutOff = state.finish === 'length' || contextFull;
          // Core can't see a full context window, since the finish reason is `other`.
          const incomplete = toolName
            ? state.cutOff
            : contextFull && !state.sawToolCall && (structured || !state.sawText);
          yield* heldToolInput(state, event.delta.stop_reason);
          yield {
            type: 'finish',
            reason: state.finish,
            ...(incomplete ? { incomplete } : {}),
          };
        }
        yield usageChunk(state, event);
        break;
      case 'ping':
        // Resets the idle-timeout clock.
        yield { type: 'ping' };
    }
  }

  assertStreamFinished(state.finish !== undefined);

  // Core fails a refusal, a schema failure or a cut off answer itself, so a missing tool is no news.
  const explained = state.refused || state.finish === 'schema_enforcement_failed' || state.cutOff;

  if (toolName && !state.sawJsonTool && !explained) {
    throwMissingForcedJsonSchemaTool('Anthropic', toolName);
  }
}
