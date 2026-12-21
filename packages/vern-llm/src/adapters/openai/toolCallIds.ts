import type { WireToolCall } from '../../types/index.js';

/**
 * An id for a tool call the provider sent none for, as Gemini's compatible
 * endpoint can. `position` is the call's place in the response, so parallel
 * calls stay distinct and the streamed and plain paths give the same ids.
 */
export function fallbackToolCallId(name: string, position: number): string {
  return `${name}#${position}`;
}

/** `response` with an id on every tool call. Copies only when one is missing. */
export function withToolCallIds<
  R extends { choices?: Array<{ message?: { tool_calls?: WireToolCall[] } }> } | undefined,
>(response: R): R {
  const toolCalls = response?.choices?.[0]?.message?.tool_calls;
  if (!toolCalls?.some((call) => !call.id)) return response;

  const [first, ...rest] = response!.choices!;
  return {
    ...response,
    choices: [
      {
        ...first,
        message: {
          ...first!.message,
          tool_calls: toolCalls.map((call, position) =>
            call.id ? call : { ...call, id: fallbackToolCallId(call.function.name, position) },
          ),
        },
      },
      ...rest,
    ],
  } as R;
}
