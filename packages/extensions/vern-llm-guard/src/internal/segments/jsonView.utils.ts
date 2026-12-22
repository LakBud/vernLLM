import {
  escapeLength,
  jsonSpelling,
  openEscape,
  outsideEscape,
  quoteEnd,
} from '../tokens/jsonEscapes.utils.js';

import type { Span } from '../scan/types.js';
import type { InputSegment } from './types.js';

/**
 * JSON text as a detector should read it: escapes decoded, at every depth of JSON held in a
 * string. Scanned as written, the `n` of a `\n` is glued to the word after it. The source itself is
 * never rewritten or reformatted: a finding is mapped back to the place it came from.
 */
export interface JsonView {
  text: string;
  /**
   * Where a span of `text` is in the source. A bare value is taken whole. `undefined` when the span
   * runs across JSON syntax, since replacing it would not leave JSON.
   */
  locate(start: number, end: number): Span | undefined;
}

/**
 * Where a text cut from a longer JSON document starts: for each depth of JSON held in a string,
 * whether that is inside a string. Empty at the start of a document.
 */
export type JsonContext = readonly boolean[];

interface Literal {
  from: number;
  to: number;
  /** How many JSON strings enclose it. */
  depth: number;
  /** A number or other bare value, which a replacement has to quote. */
  bare?: true;
}

/** A run of the view, and where each of its positions is in the source. */
interface Piece {
  from: number;
  at: (index: number) => number;
}

interface Built {
  text: string;
  offset: (index: number) => number;
  literals: Literal[];
}

/** Segments known to be JSON even when they do not parse, such as half of a streamed answer. */
const declared = new WeakMap<InputSegment, JsonContext>();

/** Says `segment` is JSON text, starting where `context` says. */
export function declareJson(segment: InputSegment, context: JsonContext = []): void {
  declared.set(segment, context);
}

export const declaredJson = (segment: InputSegment): JsonContext | undefined =>
  declared.get(segment);

export function isJsonText(text: string): boolean {
  if (!/^\s*["[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** A token of JSON, the last of which may be cut off. */
const TOKEN = /\s*(?:(")|([{}[\]:,])|([^\s{}[\]:,"]+))/y;
const SCALAR = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/;

/** What may follow each punctuation mark. */
type Expect = 'value' | 'item' | 'name' | 'colon' | 'more';

/** Whether `text` can be the start of a JSON object or array. */
function isJsonPrefix(text: string): boolean {
  const open: string[] = [];
  let expect: Expect = 'value';
  const source = text.trimEnd();
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.length) {
    // Each character that is not a space starts one of the three, so there is always a match.
    const [, string, mark, word] = TOKEN.exec(source)!;
    if (string !== undefined) {
      const from = TOKEN.lastIndex;
      TOKEN.lastIndex = quoteEnd(source, from) + 1;
      // No JSON string has a backslash before a line break.
      if (/\\[\n\r\u2028\u2029]/.test(source.slice(from, TOKEN.lastIndex))) return false;
    }
    const wantsValue = expect === 'value' || expect === 'item';

    if (string !== undefined) {
      if (expect === 'name') expect = 'colon';
      else if (wantsValue) expect = 'more';
      else return false;
    } else if (word !== undefined) {
      const cut = TOKEN.lastIndex === source.length;
      if (!wantsValue || !(cut || SCALAR.test(word))) return false;
      expect = 'more';
    } else if (mark === '{' || mark === '[') {
      if (!wantsValue) return false;
      open.push(mark);
      expect = mark === '{' ? 'name' : 'item';
    } else if (mark === ':') {
      if (expect !== 'colon') return false;
      expect = 'value';
    } else if (mark === ',') {
      if (expect !== 'more') return false;
      expect = open.at(-1) === '{' ? 'name' : 'value';
    } else {
      // A closing mark, of an empty object or array too.
      if (open.pop() !== (mark === '}' ? '{' : '[')) return false;
      expect = 'more';
    }
  }
  return true;
}

/**
 * Whether the content of a string is itself JSON. Text often starts with a bracket, so a whole
 * string has to parse, and one still arriving has to look like the start of an object or array.
 */
function isNested(content: string, closed: boolean): boolean {
  if (closed) return /^\s*[[{]/.test(content) && isJsonText(content);
  return /^\s*(?:\{\s*"|\[\s*["[{])/.test(content) && isJsonPrefix(content);
}

/** What the escapes of one letter stand for. */
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/** What an escape stands for. One that JSON does not have stays as it is written. */
function decodeEscape(escape: string): string {
  // Nearly all escapes are these, and parsing each one is far slower.
  if (escape.length === 2) return SHORT_ESCAPES[escape.charAt(1)] ?? escape;
  // Any longer one is a whole `\u` escape, or a pair of them.
  return JSON.parse(`"${escape}"`) as string;
}

/** The index of the last of the ascending numbers that is at most `value`. */
function lastAtMost(length: number, value: number, of: (index: number) => number): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (of(middle) <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/**
 * `source` with each escape replaced by what it stands for. Where the two get out of step is kept
 * once for each escape, not for each character.
 */
function unescaped(source: string): { text: string; offset: (index: number) => number } {
  const parts: string[] = [];
  const views: number[] = [0];
  const sources: number[] = [0];
  let length = 0;
  let from = 0;
  for (let at = source.indexOf('\\'); at !== -1; at = source.indexOf('\\', from)) {
    const size = escapeLength(source, at) ?? 1;
    const raw = source.slice(at, at + size);
    const written = size === 1 ? raw : decodeEscape(raw);
    parts.push(source.slice(from, at), written);
    length += at - from;
    // The second half of a surrogate pair written as two escapes.
    if (written !== raw && written.length === 2) {
      views.push(length + 1);
      sources.push(at + 6);
    }
    length += written.length;
    from = at + size;
    views.push(length);
    sources.push(from);
  }
  parts.push(source.slice(from));

  return {
    text: parts.join(''),
    offset: (index) => {
      const mark = lastAtMost(views.length, index, (at) => views[at]!);
      return sources[mark]! + index - views[mark]!;
    },
  };
}

/**
 * The content of a string as it is written, decoded. One still arriving may end in half an escape,
 * which is left out: it would read as other characters and hide the JSON around them.
 */
function decoded(written: string, closed: boolean) {
  return unescaped(closed ? written : written.slice(0, openEscape(written)));
}

class ViewBuilder {
  private text = '';
  private readonly pieces: Piece[] = [];
  private readonly literals: Literal[] = [];

  constructor(private readonly source: string) {}

  build(context: JsonContext): Built {
    const { source } = this;
    let at = context[0] === true ? this.string(0, context) : 0;
    const next = /"|[^\s{}[\]:,"]+/g;
    while (at < source.length) {
      next.lastIndex = at;
      const match = next.exec(source);
      const from = match?.index ?? source.length;
      this.copy(at, from);
      if (match === null) break;
      if (match[0] === '"') {
        this.copy(from, from + 1);
        at = this.string(from + 1);
        continue;
      }
      this.literal(match[0].length, { depth: 0, bare: true });
      at = from + match[0].length;
      this.copy(from, at);
    }

    const { pieces } = this;
    const offset = (index: number): number => {
      const piece = pieces[lastAtMost(pieces.length, index, (at) => pieces[at]!.from)];
      return piece === undefined || index === this.text.length
        ? source.length
        : piece.at(index - piece.from);
    };
    return { text: this.text, offset, literals: this.literals };
  }

  private literal(length: number, rest: Omit<Literal, 'from' | 'to'>): void {
    const from = this.text.length;
    this.literals.push({ from, to: from + length, ...rest });
  }

  private add(text: string, at: Piece['at']): void {
    if (text === '') return;
    this.pieces.push({ from: this.text.length, at });
    this.text += text;
  }

  private copy(from: number, to: number): void {
    this.add(this.source.slice(from, to), (index) => from + index);
  }

  /**
   * Adds the content of a string and its closing quote, and returns where to go on. `context` is
   * given for a string whose start is gone: whether it holds JSON was settled before the cut.
   */
  private string(from: number, context?: JsonContext): number {
    const end = quoteEnd(this.source, from);
    const closed = end < this.source.length;
    const content = decoded(this.source.slice(from, end), closed);
    const nested = context === undefined ? isNested(content.text, closed) : context.length > 1;

    if (nested) {
      const inner = new ViewBuilder(content.text).build(context?.slice(1) ?? []);
      const base = this.text.length;
      for (const { from: start, to, depth, bare } of inner.literals) {
        this.literals.push({ from: base + start, to: base + to, depth: depth + 1, bare });
      }
      this.add(inner.text, (index) => from + content.offset(inner.offset(index)));
    } else {
      this.literal(content.text.length, { depth: 1 });
      this.add(content.text, (index) => from + content.offset(index));
    }
    if (!closed) return end;
    this.copy(end, end + 1);
    return end + 1;
  }
}

function locateIn({ literals, offset }: Built, start: number, end: number): Span | undefined {
  const literal = literals[lastAtMost(literals.length, start, (at) => literals[at]!.from)];
  if (literal === undefined || end > literal.to) return undefined;

  const { from, to, depth, bare } = literal;
  return bare
    ? { start: offset(from), end: offset(to), depth, bare }
    : { start: offset(start), end: offset(end), depth };
}

/** The view of a segment that is JSON, or `undefined` for plain text and images. */
export function jsonViewOf(segment: InputSegment): JsonView | undefined {
  if (!('text' in segment)) return undefined;
  const source = segment.text;
  const context = declared.get(segment);
  if (context === undefined && !isJsonText(source)) return undefined;

  let built: Built | undefined;
  const build = () => (built ??= new ViewBuilder(source).build(context ?? []));
  return {
    // With no escape there is nothing to decode, so nothing is built until something is found.
    text: source.includes('\\') ? build().text : source,
    locate: (start, end) => locateIn(build(), start, end),
  };
}

/** Where JSON text may be cut at `at` or before, and the context of what is then left. */
export function cutJson(
  source: string,
  context: JsonContext,
  at: number,
): { at: number; context: boolean[] } {
  // Never inside an escape: the rest would be read as another escape, and could get shorter.
  const outside = outsideEscape(source, at);
  let cut = context[0] === true;
  let from = cut ? 0 : source.indexOf('"') + 1;
  while (cut || (from > 0 && from <= outside)) {
    const end = quoteEnd(source, from);
    if (outside <= end) {
      // A cut string that holds plain text stays one, and need not be decoded to say so.
      if (cut && context.length <= 1) return { at: outside, context: [true] };
      const closed = end < source.length;
      const content = decoded(source.slice(from, end), closed);
      const nested = cut ? context.length > 1 : isNested(content.text, closed);
      if (!nested) return { at: outside, context: [true] };

      // The JSON inside has escapes of its own, which the cut must not split either.
      const within = unescaped(source.slice(from, outside)).text.length;
      const inner = cutJson(content.text, cut ? context.slice(1) : [], within);
      return {
        at: inner.at === within ? outside : from + content.offset(inner.at),
        context: [true, ...inner.context],
      };
    }
    cut = false;
    from = source.indexOf('"', end + 1) + 1;
  }
  return { at: outside, context: [false] };
}

/** `text` as it has to be written at `span` of a source, which is as it is outside JSON. */
export function encodeAt({ depth, bare }: Span, text: string): string {
  let written = bare ? JSON.stringify(text) : text;
  for (let level = 0; level < (depth ?? 0); level++) written = jsonSpelling(written);
  return written;
}

/** The value that the source text of a span stands for. */
export function decodeAt({ depth }: Span, source: string): string {
  let value = source;
  for (let level = 0; level < (depth ?? 0); level++) value = unescaped(value).text;
  return value;
}
