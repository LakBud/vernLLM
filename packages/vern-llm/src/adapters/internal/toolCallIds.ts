import type { WireMessage } from '../../types/index.js';

/** The characters Claude takes in a tool call id. */
const UNSAFE_CHARS = /[^a-zA-Z0-9_-]/g;

/** The longest id OpenAI's Chat Completions takes. */
const MAX_MADE_ID_LENGTH = 40;

/**
 * A new id for a tool call the provider sent none for. Random, since an id has to stay unique
 * across the turns of a conversation and any provider may later be sent it.
 */
export function createToolCallId(name: string | undefined): string {
  const suffix = globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const prefix = String(name).replace(UNSAFE_CHARS, '_');
  return `${prefix.slice(0, MAX_MADE_ID_LENGTH - suffix.length - 1)}_${suffix}`;
}

const isSafe = (id: string) => id !== '' && id.search(UNSAFE_CHARS) === -1;

/** Every tool call id in the history, on a call or a result, so a rewrite never takes one. */
function toolCallIdsIn(messages: WireMessage[]): Set<string> {
  return new Set(
    messages.flatMap((m) => {
      if (m.role === 'tool') return [m.tool_call_id];
      return m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : [];
    }),
  );
}

/** Gives each call its own id, or a safe and unused one that is not in `reserved` in its place. */
function createIdClaimer(reserved: ReadonlySet<string>): (original: string) => string {
  const used = new Set<string>();
  // Where the search for a free suffix stopped, so a repeated id doesn't start over every turn.
  const nextSuffix = new Map<string, number>();

  const findFree = (original: string): string => {
    const base = original.replace(UNSAFE_CHARS, '_');
    let id = base;
    let n = nextSuffix.get(base) ?? 2;
    for (; !id || used.has(id) || reserved.has(id); n += 1) id = `${base}_${n}`;
    nextSuffix.set(base, n);
    return id;
  };

  return (original) => {
    const id = isSafe(original) && !used.has(original) ? original : findFree(original);
    used.add(id);
    return id;
  };
}

/**
 * `messages` with every tool call id safe and used once, for Claude, which rejects anything else
 * with a 400. Stored history can hold such ids, or ids from another provider. Each result follows
 * its call, ids that are already fine are kept, and the same history always maps the same way, so
 * prompt caching still matches.
 */
export function withClaudeToolCallIds(messages: WireMessage[]): WireMessage[] {
  const claim = createIdClaimer(toolCallIdsIn(messages));
  // The new ids of the latest turn that used each old id, in call order.
  const renamed = new Map<string, string[]>();

  const resultId = (original: string): string => {
    const ids = renamed.get(original);
    // The last one stays, for a second result of the same call.
    return (ids && ids.length > 1 ? ids.shift() : ids?.[0]) ?? original;
  };

  return messages.map((m) => {
    if (m.role === 'tool') return { ...m, tool_call_id: resultId(m.tool_call_id) };
    if (m.role !== 'assistant' || !m.tool_calls) return m;

    for (const c of m.tool_calls) renamed.set(c.id, []);
    const toolCalls = m.tool_calls.map((c) => {
      const id = claim(c.id);
      renamed.get(c.id)!.push(id);
      return { ...c, id };
    });

    return { ...m, tool_calls: toolCalls };
  });
}
