import { freeNames } from '../segments/freeNames.utils.js';
import { isJsonText, isNested, unescaped } from '../segments/jsonView.utils.js';
import { replaceSpans } from '../segments/replaceSpans.utils.js';
import { jsonSpelling, quoteEnd } from '../tokens/jsonEscapes.utils.js';

import type { SpanReplacement } from '../segments/types.js';

/** A string, a brace or a bare value. */
const TOKEN = /["{}]|[^\s{}[\]:,"]+/g;
const COLON = /\s*:/y;

interface Token {
  /** As it is written, a string with its quotes. */
  text: string;
  start: number;
  end: number;
}

/** A property name, decoded, before and after the values in it were replaced. */
interface Name extends Token {
  before: string;
  after: string;
  /** What changes in the name when it need not be numbered. */
  inner: SpanReplacement[];
}

function* tokens(json: string): Generator<Token> {
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(json); match !== null; match = TOKEN.exec(json)) {
    const start = match.index;
    const end = match[0] === '"' ? quoteEnd(json, start + 1) + 1 : start + match[0].length;
    yield { text: json.slice(start, end), start, end };
    TOKEN.lastIndex = end;
  }
}

const isBrace = ({ text }: Token): boolean => text === '{' || text === '}';

function isName(json: string, { end }: Token): boolean {
  COLON.lastIndex = end;
  return COLON.test(json);
}

/** The names of one object that have to change. Those that were not replaced keep theirs. */
function numbered(names: readonly Name[]): SpanReplacement[] {
  const changed = names.filter(({ before, after }) => before !== after);
  if (changed.length === 0) return [];

  const free = freeNames(
    new Set(names.filter(({ before, after }) => before === after).map(({ after }) => after)),
  );
  // Names that were already the same stay so.
  const given = new Map<string, string>();
  return changed.flatMap(({ before, after, inner, start, end }) => {
    const id = JSON.stringify([before, after]);
    const name = given.get(id) ?? free(after);
    given.set(id, name);
    return name === after ? inner : [{ start, end, text: JSON.stringify(name) }];
  });
}

/** What has to change in `after`, two JSON texts with the same values in the same places. */
function renames(before: string, after: string): SpanReplacement[] {
  const originals = [...tokens(before)].filter((token) => !isBrace(token));
  const pieces: SpanReplacement[][] = [];
  const objects: Name[][] = [];
  let at = 0;
  for (const token of tokens(after)) {
    if (token.text === '{') objects.push([]);
    if (token.text === '}') pieces.push(numbered(objects.pop()!));
    if (isBrace(token)) continue;

    const original = originals[at++]?.text ?? '';
    const named = isName(after, token);
    if (!named && token.text === original) continue;

    const was = unescaped(original.slice(1, -1)).text;
    const now = unescaped(token.text.slice(1, -1));
    // JSON held in a string has names of its own.
    const deeper = isNested(was, true) && isNested(now.text, true) ? renames(was, now.text) : [];
    const content = token.start + 1;
    const inner = deeper.map(({ start, end, text }) => ({
      start: content + now.offset(start),
      end: content + now.offset(end),
      text: jsonSpelling(text),
    }));
    if (named) {
      objects.at(-1)!.push({ ...token, before: was, after: replaceSpans(now.text, deeper), inner });
    } else pieces.push(inner);
  }
  return pieces.flat();
}

/**
 * `after` is `before` with values replaced. Two names of one object that became the same are told
 * apart by a number, at every depth of JSON held in a string, since a reader would keep only the
 * last. Names are compared as a reader decodes them. Text that is not one JSON document is left as
 * it is.
 */
export function uniqueKeys(before: string, after: string): string {
  if (after === before || !isJsonText(before) || !isJsonText(after)) return after;
  return replaceSpans(after, renames(before, after));
}
