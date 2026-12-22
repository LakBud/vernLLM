import { createToolCallId } from '../internal/toolCallIds.js';

import type { WireToolCall } from '../../types/index.js';

/**
 * The id of every call in one response, in order. A call the provider sent no
 * id for, as Gemini's compatible endpoint can, gets a new one. Ids the provider
 * sent are kept.
 */
export function fillToolCallIds(calls: readonly { id?: string; name?: string }[]): string[] {
  return calls.map((call) => call.id || createToolCallId(call.name));
}

/** `response` with an id on every tool call. Copies only when one is missing. */
export function withToolCallIds<
  R extends { choices?: Array<{ message?: { tool_calls?: WireToolCall[] } }> } | undefined,
>(response: R): R {
  const toolCalls = response?.choices?.[0]?.message?.tool_calls;
  if (!toolCalls?.some((call) => !call.id)) return response;

  const ids = fillToolCallIds(toolCalls.map((call) => ({ id: call.id, name: call.function.name })));
  const [first, ...rest] = response!.choices!;
  return {
    ...response,
    choices: [
      {
        ...first,
        message: {
          ...first!.message,
          tool_calls: toolCalls.map((call, position) => ({ ...call, id: ids[position]! })),
        },
      },
      ...rest,
    ],
  } as R;
}
