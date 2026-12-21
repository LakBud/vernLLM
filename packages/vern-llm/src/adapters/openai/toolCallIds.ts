import type { WireToolCall } from '../../types/index.js';

/**
 * The id of every call in one response, in order. A call the provider sent no
 * id for, as Gemini's compatible endpoint can, gets its name and position, such
 * as `get_time#1`, with a suffix if the response already uses that id. Ids the
 * provider sent are kept, so the streamed and plain paths give the same ids.
 */
export function fillToolCallIds(calls: readonly { id?: string; name?: string }[]): string[] {
  const taken = new Set(calls.flatMap((call) => (call.id ? [call.id] : [])));
  return calls.map((call, position) => {
    if (call.id) return call.id;
    const base = `${call.name}#${position}`;
    let id = base;
    for (let n = 2; taken.has(id); n += 1) id = `${base}_${n}`;
    taken.add(id);
    return id;
  });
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
