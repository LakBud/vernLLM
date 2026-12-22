import { quoteEnd } from '../tokens/jsonEscapes.utils.js';

/** What may come next. An `item` or a `name` is the first of its array or object, which may end. */
type Expect = 'value' | 'item' | 'name' | 'nextName' | 'colon' | 'more';

/** Where in a JSON object or array a text stops, so reading can go on from there. */
export interface JsonState {
  /** The brackets that are open, outermost first. */
  readonly open: string;
  readonly expect: Expect;
  /** The text stops inside a string, and `expect` is what may follow the string. */
  readonly inside: boolean;
  /** The part so far of a number or other bare value that may go on. */
  readonly word: string;
}

const START: JsonState = { open: '', expect: 'value', inside: false, word: '' };

const TOKEN = /[ \t\n\r]*(?:(")|([{}[\]:,])|([^ \t\n\r{}[\]:,"]+)|$)/y;
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const NUMBER_START = /^-?(?:(?:0|[1-9]\d*)(?:\.\d*|(?:\.\d+)?[eE][+-]?\d*)?)?$/;
const WORDS = ['true', 'false', 'null'];
const ESCAPE = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y;

/** Whether `body` can be in a JSON string, up to its closing quote or the end of the text. */
function isStringBody(body: string, closed: boolean): boolean {
  for (let index = 0; index < body.length; index++) {
    if (body.charCodeAt(index) < 0x20) return false;
  }
  for (let at = body.indexOf('\\'); at !== -1; at = body.indexOf('\\', ESCAPE.lastIndex)) {
    ESCAPE.lastIndex = at;
    if (!ESCAPE.test(body)) return !closed && /^\\(?:u[0-9a-fA-F]{0,3})?$/.test(body.slice(at));
  }
  return true;
}

function isWord(word: string, last: boolean): boolean {
  return last
    ? NUMBER_START.test(word) || WORDS.some((whole) => whole.startsWith(word))
    : NUMBER.test(word) || WORDS.includes(word);
}

/** What follows a punctuation mark, or `undefined` when it cannot be there. */
function afterMark(
  mark: string,
  open: string,
  expect: Expect,
): Pick<JsonState, 'open' | 'expect'> | undefined {
  const inObject = open.endsWith('{');
  if (mark === '{' || mark === '[') {
    if (expect !== 'value' && expect !== 'item') return undefined;
    return { open: open + mark, expect: mark === '{' ? 'name' : 'item' };
  }
  if (mark === ':') return expect === 'colon' ? { open, expect: 'value' } : undefined;
  if (open === '') return undefined;
  if (mark === ',') {
    if (expect !== 'more') return undefined;
    return { open, expect: inObject ? 'nextName' : 'value' };
  }
  if (inObject !== (mark === '}')) return undefined;
  if (expect !== 'more' && expect !== (inObject ? 'name' : 'item')) return undefined;
  return { open: open.slice(0, -1), expect: 'more' };
}

/**
 * Reads `text` as JSON that goes on from `state`, and returns where it stops, or `undefined` when
 * no JSON can have it there. It is as strict as `JSON.parse`, so the two agree on a whole text.
 */
export function readJson(text: string, state: JsonState = START): JsonState | undefined {
  const source = state.word + text;
  let { open, expect, inside } = state;
  for (let at = 0; at < source.length;) {
    if (inside) {
      const end = quoteEnd(source, at);
      inside = end === source.length;
      if (!isStringBody(source.slice(at, end), !inside)) return undefined;
      at = end + 1;
      continue;
    }

    TOKEN.lastIndex = at;
    // Each character that is not a space starts one of the three, so there is always a match.
    const [, string, mark, word] = TOKEN.exec(source)!;
    at = TOKEN.lastIndex;
    if (mark !== undefined) {
      const next = afterMark(mark, open, expect);
      if (next === undefined) return undefined;
      ({ open, expect } = next);
    } else if (string !== undefined && (expect === 'name' || expect === 'nextName')) {
      expect = 'colon';
      inside = true;
    } else if (string !== undefined || word !== undefined) {
      if (expect !== 'value' && expect !== 'item') return undefined;
      if (word !== undefined) {
        const last = at === source.length;
        if (!isWord(word, last)) return undefined;
        if (last) return { open, expect, inside, word };
      }
      expect = 'more';
      inside = string !== undefined;
    }
  }
  return { open, expect, inside, word: '' };
}

/** Whether an object or array that was read up to `state` is whole. */
export const isWhole = ({ open, expect, inside }: JsonState): boolean =>
  open === '' && expect === 'more' && !inside;
