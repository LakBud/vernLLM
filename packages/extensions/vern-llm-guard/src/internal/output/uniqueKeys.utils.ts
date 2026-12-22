import { freeNames } from '../segments/freeNames.utils.js';
import { isJsonText } from '../segments/jsonView.utils.js';
import { quoteEnd } from '../tokens/jsonEscapes.utils.js';

/** A string or a brace. */
const TOKEN = /["{}]/g;
const COLON = /\s*:/y;

interface Token {
  /** A string as it is written, with its quotes, or a brace. */
  text: string;
  end: number;
  /** The colon after a string that is a property name. */
  colon: string | undefined;
}

function tokens(json: string): Token[] {
  const found: Token[] = [];
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(json); match !== null; match = TOKEN.exec(json)) {
    const string = match[0] === '"';
    const end = string ? quoteEnd(json, match.index + 1) + 1 : match.index + 1;
    COLON.lastIndex = end;
    const colon = string ? COLON.exec(json)?.[0] : undefined;
    found.push({ text: json.slice(match.index, end), end, colon });
    TOKEN.lastIndex = end;
  }
  return found;
}

/**
 * `after` is `before` with values replaced. Two names of one object that became the same are told
 * apart by a number, since a reader would keep only the last. Names that were already the same
 * stay so.
 */
export function uniqueKeys(before: string, after: string): string {
  if (after === before || !isJsonText(after)) return after;

  const originals = tokens(before).filter((token) => token.colon !== undefined);
  // For each open object: what each original name became, and the names it has given out.
  const objects: { given: Map<string, string>; free: (name: string) => string }[] = [];
  const parts: string[] = [];
  let copied = 0;
  let at = 0;
  for (const { text, end, colon } of tokens(after)) {
    if (text === '{') objects.push({ given: new Map(), free: freeNames() });
    else if (text === '}') objects.pop();
    if (colon === undefined) continue;

    const { given, free } = objects.at(-1)!;
    const id = `${originals[at++]?.text}${text}`;
    let name = given.get(id);
    if (name === undefined) {
      name = `"${free(text.slice(1, -1))}"`;
      given.set(id, name);
    }
    parts.push(after.slice(copied, end - text.length), name);
    copied = end;
  }
  parts.push(after.slice(copied));
  return parts.join('');
}
