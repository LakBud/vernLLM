import type { WireMessage } from './types.js';

/** The characters Claude takes in a tool call id. Converse alone allows a few more. */
const UNSAFE_CHARS = /[^a-zA-Z0-9_-]/g;

/** Converse's limit on `toolUseId`. */
const MAX_ID_LENGTH = 64;

/** The longest id OpenAI's Chat Completions takes, so a made id can be replayed there. */
const MAX_MADE_ID_LENGTH = 40;

/** A new id for a tool call Bedrock sent none for, safe for any provider the history reaches. */
export function createToolCallId(name: string): string {
  const suffix = globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const prefix = name.replace(UNSAFE_CHARS, '_');
  return `${prefix.slice(0, MAX_MADE_ID_LENGTH - suffix.length - 1)}_${suffix}`;
}

/**
 * `messages` with every tool call id safe and used once, since Bedrock and Claude reject anything
 * else. Stored history can hold such ids, or ids from another provider. Each result follows its
 * call, ids that are already fine are kept, and the same history always maps the same way, so
 * prompt caching still matches.
 */
export function withSafeToolCallIds(messages: WireMessage[]): WireMessage[] {
  const isSafe = (id: string) =>
    id !== '' && id.length <= MAX_ID_LENGTH && id.search(UNSAFE_CHARS) === -1;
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
      const cut = base.slice(0, MAX_ID_LENGTH);
      let n = nextSuffix.get(cut) ?? 2;
      for (id = cut; !id || used.has(id) || reserved.has(id); n += 1) {
        id = `${base.slice(0, MAX_ID_LENGTH - `_${n}`.length)}_${n}`;
      }
      nextSuffix.set(cut, n);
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
