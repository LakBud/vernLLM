import { LLMError, type WireStreamChunk } from 'vern-llm';

import { bytesToBase64 } from './bytes.js';
import { bedrockFinishReason, FINISHED_STOP_REASONS, isRefusalStop } from './response.js';
import { throwMissingForcedJsonSchemaTool } from './structuredOutput.js';
import { toWireUsage } from './usage.js';

import type { ConverseStreamOutput } from '@aws-sdk/client-bedrock-runtime';

/** Maps an in-band stream exception onto the error the retry loop expects. */
function streamExceptionError(event: ConverseStreamOutput): LLMError | undefined {
  if (event.throttlingException) {
    return new LLMError(
      event.throttlingException.message || 'Bedrock throttled the request mid-stream',
      'api',
      { status: 429, code: 'provider_rate_limited' },
    );
  }

  if (event.validationException) {
    return new LLMError(
      event.validationException.message || 'Bedrock rejected the request mid-stream',
      // The same as the 400 of a plain call, so a fallback chain goes on either way.
      'api',
      { status: 400 },
    );
  }

  const failure =
    event.internalServerException ??
    event.serviceUnavailableException ??
    event.modelStreamErrorException;
  if (!failure) return undefined;

  const status =
    event.modelStreamErrorException?.originalStatusCode ||
    (event.serviceUnavailableException ? 503 : 500);

  return new LLMError(failure.message || 'Bedrock reported a mid-stream error', 'api', {
    status,
    code: status >= 500 ? 'server_error' : undefined,
  });
}

/** The stream exceptions the AWS SDK throws, by `error.name`, to the event member each one is. */
const THROWN_EXCEPTIONS: ReadonlyMap<unknown, string> = new Map([
  ['ThrottlingException', 'throttlingException'],
  ['ValidationException', 'validationException'],
  ['InternalServerException', 'internalServerException'],
  ['ServiceUnavailableException', 'serviceUnavailableException'],
  ['ModelStreamErrorException', 'modelStreamErrorException'],
]);

/**
 * `stream`, with a thrown exception mapped as its event would be. The real SDK throws these
 * instead of yielding them, which would lose their status. Anything else is left as it is.
 */
async function* mapThrownExceptions(
  stream: AsyncIterable<ConverseStreamOutput>,
): AsyncGenerator<ConverseStreamOutput> {
  try {
    yield* stream;
  } catch (error) {
    const member = THROWN_EXCEPTIONS.get((error as Error | undefined)?.name);
    if (!member) throw error;

    // Every member named above has a mapping.
    const failure = streamExceptionError({ [member]: error } as unknown as ConverseStreamOutput)!;

    failure.cause = error;
    throw failure;
  }
}

type BlockStart = NonNullable<ConverseStreamOutput['contentBlockStart']>;
type BlockDelta = NonNullable<ConverseStreamOutput['contentBlockDelta']>;
type BlockStop = NonNullable<ConverseStreamOutput['contentBlockStop']>;
type Usage = NonNullable<NonNullable<ConverseStreamOutput['metadata']>['usage']>;

/** What the stream loop remembers between events. */
interface StreamState {
  /** The forced json-schema tool, whose input is the structured output. */
  toolName: string | undefined;
  /** Deltas only carry a block index, so each block's kind is kept. */
  blockKinds: Map<number, 'text' | 'tool_use' | 'json-tool'>;
  /** Reasoning is only usable once whole, so it is gathered per block until its stop event. */
  reasoning: Map<number, { text: string; signature: string; redacted?: Uint8Array }>;
  sawJsonTool: boolean;
  /**
   * The forced tool's input, held back while it may still be an empty object, which only the stop
   * reason can judge. `undefined` once passed on.
   */
  heldInput: string | undefined;
  /** A refusal stop was seen. */
  refused: boolean;
  /** The stop event was seen, so the answer is complete. */
  finished: boolean;
  finish: ReturnType<typeof bedrockFinishReason>;
  /** The answer was cut off by the token limit or the context window. */
  cutOff: boolean;
  /** Text other than whitespace was passed on. */
  sawText: boolean;
  /** A tool call was passed on. The forced tool is not one. */
  sawToolCall: boolean;
}

function* onBlockStart(state: StreamState, event: BlockStart): Generator<WireStreamChunk> {
  const { contentBlockIndex = 0, start } = event;

  if (!start?.toolUse) {
    state.blockKinds.set(contentBlockIndex, 'text');
    return;
  }

  // Only the first call of the forced tool is the answer, as on a plain call.
  const kind =
    start.toolUse.name === state.toolName && !state.sawJsonTool ? 'json-tool' : 'tool_use';
  state.blockKinds.set(contentBlockIndex, kind);

  if (kind === 'json-tool') {
    state.sawJsonTool = true;
  } else if (!state.toolName) {
    state.sawToolCall = true;
    yield {
      type: 'tool_call_delta',
      index: contentBlockIndex,
      id: start.toolUse.toolUseId,
      name: start.toolUse.name,
    };
  }
}

function* onBlockDelta(state: StreamState, event: BlockDelta): Generator<WireStreamChunk> {
  const { contentBlockIndex = 0, delta } = event;

  // Text next to a forced json-schema tool would corrupt its JSON payload
  // in the same buffer, so it is dropped then. A dropped delta still pings, so it counts against
  // the idle timeout as the live stream it is.
  if (delta?.text !== undefined) {
    if (delta.text?.trim()) state.sawText = true;
    yield state.toolName ? { type: 'ping' } : { type: 'text-delta', delta: delta.text };
    return;
  }

  if (delta?.reasoningContent) {
    const part = delta.reasoningContent;
    const block = state.reasoning.get(contentBlockIndex) ?? { text: '', signature: '' };

    block.text += part.text ?? '';
    block.signature += part.signature ?? '';
    if (part.redactedContent) block.redacted = part.redactedContent;
    state.reasoning.set(contentBlockIndex, block);
    // Reasoning reaches the caller only at contentBlockStop, so a ping
    // keeps a long reasoning block from idling out.
    yield { type: 'ping' };
    return;
  }

  if (delta?.toolUse?.input === undefined) return;

  if (state.blockKinds.get(contentBlockIndex) === 'json-tool') {
    yield* toolInput(state, delta.toolUse.input);
  } else if (!state.toolName) {
    yield {
      type: 'tool_call_delta',
      index: contentBlockIndex,
      argumentsDelta: delta.toolUse.input,
    };
  } else {
    yield { type: 'ping' };
  }
}

function* onBlockStop(state: StreamState, event: BlockStop): Generator<WireStreamChunk> {
  const index = event.contentBlockIndex ?? 0;
  const block = state.reasoning.get(index);
  if (!block) return;

  state.reasoning.delete(index);
  yield {
    type: 'thinking_block',
    block: block.redacted
      ? { type: 'redacted_thinking', data: bytesToBase64(block.redacted) }
      : { type: 'thinking', thinking: block.text, signature: block.signature },
  };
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

function usageChunk(usage: Usage): WireStreamChunk {
  return {
    type: 'usage',
    usage: toWireUsage(usage),
  };
}

/**
 * Translates Converse stream events into wire chunks. With `toolName` set,
 * only the forced json-schema tool's input comes through, as text.
 */
export async function* toWireStreamChunks(
  stream: AsyncIterable<ConverseStreamOutput>,
  toolName: string | undefined,
  structured = false,
): AsyncGenerator<WireStreamChunk> {
  const state: StreamState = {
    toolName,
    blockKinds: new Map(),
    reasoning: new Map(),
    sawJsonTool: false,
    heldInput: '',
    refused: false,
    finished: false,
    finish: undefined,
    cutOff: false,
    sawText: false,
    sawToolCall: false,
  };

  // Events are narrowed one member at a time. Anything else, such as the
  // SDK's generated $unknown member for event kinds added after this SDK
  // version, is skipped rather than misrouted.
  for await (const event of mapThrownExceptions(stream)) {
    const failure = streamExceptionError(event);
    if (failure) throw failure;

    if (event.contentBlockStart) yield* onBlockStart(state, event.contentBlockStart);
    else if (event.contentBlockDelta) yield* onBlockDelta(state, event.contentBlockDelta);
    else if (event.contentBlockStop) yield* onBlockStop(state, event.contentBlockStop);
    else if (event.messageStop) {
      state.finished = true;
      const stopReason = event.messageStop.stopReason;

      if (isRefusalStop(stopReason)) {
        state.refused = true;
        yield { type: 'refusal' };
      }

      state.finish = bedrockFinishReason(stopReason);
      const contextFull = stopReason === 'model_context_window_exceeded';
      state.cutOff = state.finish === 'length' || contextFull;
      // Core can't see a full context window, since the finish reason is `other`.
      const incomplete = toolName
        ? state.cutOff
        : contextFull && !state.sawToolCall && (structured || !state.sawText);
      yield* heldToolInput(state, stopReason ?? '');
      if (state.finish) {
        yield {
          type: 'finish',
          reason: state.finish,
          ...(incomplete ? { incomplete } : {}),
        };
      }
    } else if (event.metadata?.usage) yield usageChunk(event.metadata.usage);
  }

  // A dropped connection can end the stream without an error, and the text so far would pass for
  // the whole answer.
  if (!state.finished) {
    throw new LLMError('The stream ended before Bedrock finished its answer.', 'network', {
      code: 'stream_incomplete',
    });
  }

  // Core fails a refusal, a schema failure or a cut off answer itself, so a missing tool is no news.
  const explained = state.refused || state.finish === 'schema_enforcement_failed' || state.cutOff;

  if (toolName && !state.sawJsonTool && !explained) {
    throwMissingForcedJsonSchemaTool(toolName);
  }
}
