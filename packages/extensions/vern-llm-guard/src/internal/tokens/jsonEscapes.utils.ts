/** `value` as `JSON.stringify` writes it inside a string, without the quotes. */
export function jsonSpelling(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/** What can still become the second half of a surrogate pair, written as an escape. */
const LOW_HALF = /^\\(u([dD]([c-fC-F]([0-9a-fA-F]([0-9a-fA-F])?)?)?)?)?$/;

/** The length of the escape at `at` in JSON text, or `undefined` while it is not finished. */
export function escapeLength(text: string, at: number): number | undefined {
  if (at + 1 >= text.length) return undefined;
  if (text[at + 1] !== 'u') return 2;
  const hex = text.slice(at + 2, at + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return at + 6 > text.length ? undefined : 2;
  const unit = Number.parseInt(hex, 16);
  if (unit < 0xd800 || unit > 0xdbff) return 6;

  // The first half of a pair, and the second half may follow as an escape too.
  const next = text.slice(at + 6, at + 12);
  if (next.length === 6) return LOW_HALF.test(next) ? 12 : 6;
  return next.length === 0 || LOW_HALF.test(next) ? undefined : 6;
}

/** An escape as `JSON.stringify` writes it, or as it is when JSON has no such escape. */
function standard(escape: string): string {
  try {
    return jsonSpelling(JSON.parse(`"${escape}"`));
  } catch {
    return escape;
  }
}

/**
 * JSON text with every escape written the one way `JSON.stringify` writes it, in one pass, so an
 * echo is found however it was escaped. An escape cut off by the end is left as it is.
 */
export function canonical(text: string): string {
  let result = '';
  let at = 0;
  while (at < text.length) {
    const next = text.indexOf('\\', at);
    if (next === -1) break;
    const length = escapeLength(text, next);
    if (length === undefined) break;
    result += text.slice(at, next) + standard(text.slice(next, next + length));
    at = next + length;
  }
  return result + text.slice(at);
}

/** Where an escape still being written starts at the end of JSON text, or `text.length`. */
export function openEscape(text: string): number {
  for (let at = text.indexOf('\\'); at !== -1;) {
    const length = escapeLength(text, at);
    if (length === undefined) return at;
    at = text.indexOf('\\', at + length);
  }
  return text.length;
}

/** Where a match may start in JSON text, in one pass: 1 where it is not inside an escape. */
export function matchStarts(text: string): Uint8Array {
  const starts = new Uint8Array(text.length);
  for (let at = 0; at < text.length;) {
    starts[at] = 1;
    at += text[at] === '\\' ? (escapeLength(text, at) ?? text.length - at) : 1;
  }
  return starts;
}

/**
 * Where the JSON string that is open at `from` ends: its closing quote, or the end of `text`. A
 * regular expression for this overflows the stack on a few million escapes.
 */
export function quoteEnd(text: string, from: number): number {
  let quote = text.indexOf('"', from);
  while (quote !== -1) {
    // A quote after an odd number of backslashes is escaped. Only what is before it is read, since
    // looking for the next backslash could read the rest of the document for every string.
    let first = quote;
    while (first > from && text[first - 1] === '\\') first--;
    if ((quote - first) % 2 === 0) return quote;
    quote = text.indexOf('"', quote + 1);
  }
  return text.length;
}

/** `at` in JSON text, moved back to where an escape starts if it falls inside one. */
export function outsideEscape(text: string, at: number): number {
  const starts = matchStarts(text);
  let cut = at;
  while (cut > 0 && cut < text.length && starts[cut] === 0) cut--;
  return cut;
}
