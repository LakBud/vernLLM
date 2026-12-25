import { canonical } from './jsonEscapes.utils.js';
import { maskedInside, tokenizeKnown, type TokenMap } from './tokens.js';

/** `map`, also knowing a restored value as it is shown when a masked value is inside it. */
function asShown(map: TokenMap): TokenMap {
  const values = new Map(map.values);
  for (const [value, token] of map.values) {
    // A masked value is shown as its mask, which gives nothing away.
    if (map.entries.get(token.toLowerCase())!.mask !== undefined) continue;
    values.set(maskedInside(value, map), token);
  }
  return { ...map, values, echo: undefined };
}

/** JSON inside the string is read first, so a value is found however deep it was escaped. */
function tokenizeString(text: string, map: TokenMap): string {
  let read = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' || typeof parsed === 'string') {
      const walked = JSON.stringify(walk(parsed, map));
      if (walked !== JSON.stringify(parsed)) read = walked;
    }
  } catch {
    // Not a JSON document.
  }
  const plain = tokenizeKnown(read, map);
  // And as part of a JSON string, such as a fragment inside prose.
  const escaped = tokenizeKnown(plain, map, { json: true });
  return escaped === canonical(plain) ? plain : escaped;
}

function walk(node: unknown, map: TokenMap): unknown {
  if (typeof node === 'string') return tokenizeString(node, map);
  if (typeof node === 'number') return map.values.get(String(node)) ?? node;
  if (typeof node !== 'object' || node === null) return node;
  if (Array.isArray(node)) return node.map((item) => walk(item, map));
  return Object.fromEntries(
    Object.entries(node).map(([key, item]) => [tokenizeString(key, map), walk(item, map)]),
  );
}

/**
 * The function for `captureTokenizerKey`. It works on the JSON form of the value, which is what
 * gets recorded. It holds only the call's token map, which it reads when called, so a value found
 * in a later attempt counts. `previous` is another guard's, or this one's in another chain.
 */
export function captureTokenizer(
  tokens: TokenMap,
  previous?: (value: unknown) => unknown,
): (value: unknown) => unknown {
  return (value) => {
    const given = previous ? previous(value) : value;
    if (tokens.values.size === 0) return given;

    // `undefined` for a value JSON cannot hold at all, which records nothing.
    const json = JSON.stringify(given) as string | undefined;
    return json === undefined ? undefined : walk(JSON.parse(json), asShown(tokens));
  };
}
