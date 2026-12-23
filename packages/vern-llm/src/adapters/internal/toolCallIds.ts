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

/**
 * `messages` with every tool call id safe and used once, for Claude, which rejects anything else
 * with a 400. Stored history can hold such ids, or ids from another provider. Each result follows
 * its call, ids that are already fine are kept, and the same history always maps the same way, so
 * prompt caching still matches.
 */
export function withClaudeToolCallIds(messages: WireMessage[]): WireMessage[] {
  const isSafe = (id: string) => id !== '' && id.search(UNSAFE_CHARS) === -1;
  // Safe ids anywhere in the history, so a rewrite never takes one a later turn keeps, or one a
  // result without a call has.
  const reserved = new Set(
    messages
      .flatMap((m) => {
        if (m.role === 'tool') return [m.tool_call_id];
        return m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : [];
      })
      .filter(isSafe),
  );
  const used = new Set<string>();
  // The new ids of the latest turn that used each old id, in call order.
  const renamed = new Map<string, string[]>();
  // Where the search for a free suffix stopped, so a repeated id doesn't start over every turn.
  const nextSuffix = new Map<string, number>();

  const claim = (original: string): string => {
    let id = original;

    if (!isSafe(id) || used.has(id)) {
      const base = original.replace(UNSAFE_CHARS, '_');
      let n = nextSuffix.get(base) ?? 2;
      for (id = base; !id || used.has(id) || reserved.has(id); n += 1) id = `${base}_${n}`;
      nextSuffix.set(base, n);
    }

    used.add(id);
    return id;
  };

  return messages.map((m) => {
    if (m.role === 'tool') {
      const ids = renamed.get(m.tool_call_id);
      // The last one stays, for a second result of the same call.
      const id = ids && ids.length > 1 ? ids.shift() : ids?.[0];
      return { ...m, tool_call_id: id ?? m.tool_call_id };
    }
    if (m.role !== 'assistant' || !m.tool_calls) return m;

    const turn = new Map<string, string[]>();
    const toolCalls = m.tool_calls.map((c) => {
      const id = claim(c.id);
      const ids = turn.get(c.id);
      if (ids) ids.push(id);
      else turn.set(c.id, [id]);
      return { ...c, id };
    });
    for (const [original, ids] of turn) renamed.set(original, ids);

    return { ...m, tool_calls: toolCalls };
  });
}
