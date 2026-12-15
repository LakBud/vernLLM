import { LLMError } from '../../../types/errors.js';

import type { LLMClient, WireToolCall } from '../../../types/client.js';
import type { ToolCall, ToolCallMetadata, ToolDefinition } from '../../../types/tools.js';

const REPLAY_NAMESPACES: ReadonlySet<string> = new Set<keyof ToolCallMetadata>(['gemini']);

/** Only the called adapter's own namespace, so one provider's data never reaches another. */
function selectReplayMetadata(
  metadata: ToolCallMetadata | undefined,
  adapterName: string | undefined,
): { providerMetadata?: ToolCallMetadata } {
  if (!metadata || adapterName === undefined || !REPLAY_NAMESPACES.has(adapterName)) return {};

  const namespace = metadata[adapterName as keyof ToolCallMetadata];

  // History may come from untyped storage.
  return namespace && typeof namespace === 'object'
    ? { providerMetadata: { [adapterName]: { ...namespace } } }
    : {};
}

/** Translates app-facing `ToolDefinition[]` into the OpenAI-shaped wire tools array. */
export function toWireTools(
  tools: ToolDefinition[],
): NonNullable<Parameters<LLMClient['chat']['completions']['create']>[0]['tools']> {
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/** Translates app-facing `ToolCall[]` (e.g. from a replayed assistant turn) into wire tool_calls. */
export function toWireToolCalls(toolCalls: ToolCall[], adapterName?: string): WireToolCall[] {
  return toolCalls.map((tc) => ({
    id: tc.id,
    type: 'function' as const,
    function: {
      name: tc.name,
      arguments: JSON.stringify(tc.arguments ?? {}),
    },
    ...selectReplayMetadata(tc.providerMetadata, adapterName),
  }));
}

/**
 * Parses the provider's wire-shaped `tool_calls` back into VernLLM's
 * `ToolCall[]`. Malformed argument JSON is a `'parse'` error, same
 * convention as malformed JSON response bodies elsewhere in VernLLM.
 */
export function parseWireToolCalls(wireToolCalls: WireToolCall[]): ToolCall[] {
  return wireToolCalls.map((wc) => {
    let parsedArgs: unknown;

    try {
      parsedArgs = wc.function.arguments.trim() ? JSON.parse(wc.function.arguments) : {};
    } catch {
      throw new LLMError(`Invalid JSON arguments for tool call "${wc.function.name}"`, 'parse', {
        code: 'tool_arguments_parse_failed',
      });
    }

    return {
      id: wc.id,
      name: wc.function.name,
      arguments: parsedArgs,
      ...(wc.providerMetadata ? { providerMetadata: wc.providerMetadata } : {}),
    };
  });
}

function hasReplayMetadata(call: unknown): call is { providerMetadata: unknown } {
  return (call as { providerMetadata?: unknown } | null)?.providerMetadata !== undefined;
}

function replayedToolCalls(message: unknown): unknown[] | undefined {
  const toolCalls = (message as { tool_calls?: unknown } | null)?.tool_calls;

  return Array.isArray(toolCalls) && toolCalls.some(hasReplayMetadata) ? toolCalls : undefined;
}

/** A copy of `request` without `providerMetadata`, for request snapshots. Never mutates it. */
export function withoutReplayMetadata<R>(request: R): R {
  const messages = (request as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages) || !messages.some(replayedToolCalls)) return request;

  return {
    ...request,
    messages: messages.map((message: unknown) => {
      const toolCalls = replayedToolCalls(message);
      if (!toolCalls) return message;

      return {
        ...(message as object),
        tool_calls: toolCalls.map((call) => {
          if (!hasReplayMetadata(call)) return call;

          const { providerMetadata: _omitted, ...rest } = call;
          return rest;
        }),
      };
    }),
  };
}
