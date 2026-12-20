import { createHmac } from 'node:crypto';

import type { RestoreOutput } from '../../types/index.js';

/** What a token stands for. */
interface TokenEntry {
  value: string;
  /** Set for a check with `restore: false`: the text that stands in for the value, always. */
  mask?: string;
}

/**
 * The tokens of one call. There is no vault: the map is built from the call's own request, lives
 * as long as the call, and holds the only copy of the values.
 */
export interface TokenMap {
  /** By lowercased token, since a model may change the case. */
  readonly entries: Map<string, TokenEntry>;
  /** Token by label and value, so one value has one token. */
  readonly byValue: Map<string, string>;
  /** Value to token, for turning raw echoes into tokens. */
  readonly values: Map<string, string>;
  /** Built from `values` and the masks, raw and for JSON, and dropped when either changes. */
  echo?: { raw?: Echo; json?: Echo } | undefined;
}

/** One kind of value as an echo spells it, and the token for each spelling. */
interface Forms {
  pattern: RegExp;
  forms: Map<string, string>;
}

/** What echoes look like: masked values first, so one inside a longer value is still masked. */
interface Echo {
  passes: Forms[];
  /** The masked values alone, to mask one inside a longer value that restores. */
  masked: Forms | undefined;
  /** Every spelling, for text that may still grow into one. */
  all: string[];
  longest: number;
}

export function createTokenMap(): TokenMap {
  return { entries: new Map(), byValue: new Map(), values: new Map() };
}

/** Where a token can be in text. Hash lengths grow past the base only on a collision. */
const TOKEN_PATTERN = /x[0-9a-f]{6,64}@redacted\.invalid|\[[A-Z0-9_]+_[0-9a-f]{4,64}\]/gi;

const EMAIL_HEX = 6;
const OTHER_HEX = 4;
const MAX_HEX = 64;

function format(label: string, hex: string): string {
  return label === 'email'
    ? `x${hex}@redacted.invalid`
    : `[${label.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}_${hex}]`;
}

/** A token that no other value in the map has, longer only when a shorter one is taken. */
function makeToken(map: TokenMap, key: Uint8Array, label: string, value: string): string {
  const hex = createHmac('sha256', key).update(label).update('\u0000').update(value).digest('hex');

  // Two values that collide in a short hash get a longer one, for this call.
  for (let length = label === 'email' ? EMAIL_HEX : OTHER_HEX; length < MAX_HEX; length += 2) {
    const candidate = format(label, hex.slice(0, length));
    const taken = map.entries.get(candidate.toLowerCase());
    if (taken === undefined || taken.value === value) return candidate;
  }
  // The whole hash is as long as it gets, and cannot collide.
  return format(label, hex);
}

/**
 * Records what a token stands for. Masking wins: one check that never lets a value out is enough,
 * and then every token of that value restores as a mask, including ones given out before.
 */
function remember(map: TokenMap, token: string, value: string, mask: string | undefined): void {
  if (!map.entries.has(token.toLowerCase())) map.entries.set(token.toLowerCase(), { value });
  if (mask === undefined) return;
  for (const entry of map.entries.values()) {
    if (entry.value === value) entry.mask ??= mask;
  }
  map.echo = undefined;
}

/**
 * The token for `value`: a keyed hash of its label and the value, so the same value has the same
 * token in a call and across turns, and no other process can tell what it stands for. An email
 * keeps the form of an address, on a domain reserved for what is not real, so validators that
 * expect one still pass. `mask` makes the token restore as that text instead of the value.
 */
export function tokenFor(
  map: TokenMap,
  key: Uint8Array,
  label: string,
  value: string,
  mask?: string,
): string {
  const lookup = `${label}\u0000${value}`;
  let token = map.byValue.get(lookup);

  if (token === undefined) {
    token = makeToken(map, key, label, value);
    map.byValue.set(lookup, token);
  }

  remember(map, token, value, mask);
  if (!map.values.has(value)) {
    map.values.set(value, token);
    map.echo = undefined;
  }
  return token;
}

function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** What can still become the second half of a surrogate pair, written as an escape. */
const LOW_HALF = /^\\(u([dD]([c-fC-F]([0-9a-fA-F]([0-9a-fA-F])?)?)?)?)?$/;

/** The length of the escape at `at` in JSON text, or `undefined` while it is not finished. */
function escapeLength(text: string, at: number): number | undefined {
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
    return JSON.stringify(JSON.parse(`"${escape}"`)).slice(1, -1);
  } catch {
    return escape;
  }
}

/**
 * JSON text with every escape written the one way `JSON.stringify` writes it, in one pass, so an
 * echo is found however it was escaped. An escape cut off by the end is left as it is.
 */
function canonical(text: string): string {
  let result = '';
  let at = 0;
  while (at < text.length) {
    const next = text.indexOf('\\', at);
    if (next === -1) break;
    const length = escapeLength(text, next);
    if (length === undefined) break;
    const escape = text.slice(next, next + length);
    result += text.slice(at, next) + standard(escape);
    at = next + length;
  }
  return result + text.slice(at);
}

/** Where an escape still being written starts at the end of JSON text, or `text.length`. */
function openEscape(text: string): number {
  for (let at = text.indexOf('\\'); at !== -1;) {
    const length = escapeLength(text, at);
    if (length === undefined) return at;
    at = text.indexOf('\\', at + length);
  }
  return text.length;
}

/** Where a match may start in JSON text, in one pass: not inside an escape. */
function matchStarts(text: string): Uint8Array {
  const starts = new Uint8Array(text.length);
  for (let at = 0; at < text.length;) {
    starts[at] = 1;
    at += text[at] === '\\' ? (escapeLength(text, at) ?? text.length - at) : 1;
  }
  return starts;
}

function formsOf(spellings: Map<string, string>): Forms {
  const pattern = new RegExp(
    // Longest first, so a value that holds another is replaced whole.
    [...spellings.keys()]
      .sort((a, b) => b.length - a.length)
      .map(escapePattern)
      .join('|'),
    'g',
  );
  return { pattern, forms: spellings };
}

/** Each value as it is, or with `json` as `JSON.stringify` writes it inside a string. */
function echoOf(map: TokenMap, json: boolean): Echo {
  const masked = new Map<string, string>();
  const open = new Map<string, string>();
  for (const [value, token] of map.values) {
    const into = map.entries.get(token.toLowerCase())!.mask === undefined ? open : masked;
    into.set(json ? JSON.stringify(value).slice(1, -1) : value, token);
  }
  const all = [...masked.keys(), ...open.keys()];
  const passes = [masked, open].filter((forms) => forms.size > 0).map(formsOf);
  return {
    passes,
    masked: masked.size > 0 ? passes[0] : undefined,
    all,
    longest: Math.max(...all.map((form) => form.length)),
  };
}

function echoFor(map: TokenMap, json: boolean): Echo {
  map.echo ??= {};
  return (map.echo[json ? 'json' : 'raw'] ??= echoOf(map, json));
}

/** One pass of `tokenizeKnown`: a token of this map is left whole, the rest is searched. */
/**
 * `text` with every place a masked spelling is found replaced, even where two overlap: those are
 * merged and replaced by the first, so no part of either is left. `accept` says which may be used.
 */
function coverMasked(
  text: string,
  masked: Forms,
  replacement: (token: string) => string,
  accept: (start: number, end: number) => boolean = () => true,
): string {
  const found: { start: number; end: number; token: string }[] = [];
  for (const [form, token] of masked.forms) {
    for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) {
      if (accept(at, at + form.length)) found.push({ start: at, end: at + form.length, token });
    }
  }
  found.sort((a, b) => a.start - b.start);

  let result = '';
  let cursor = 0;
  for (let index = 0; index < found.length;) {
    const { start, token } = found[index]!;
    let end = found[index]!.end;
    for (index++; index < found.length && found[index]!.start < end; index++) {
      end = Math.max(end, found[index]!.end);
    }
    result += text.slice(cursor, start) + replacement(token);
    cursor = end;
  }
  return result + text.slice(cursor);
}

/**
 * One pass of `tokenizeKnown`. A token of this map is never cut. Masked spellings are searched in
 * the whole text, so one that holds a token is found whole, and are covered even where they
 * overlap. Values that restore are searched between tokens and not covered, since what is left of
 * one is its own text and restores as it was.
 */
function tokenizePass(
  text: string,
  map: TokenMap,
  forms: Forms,
  json: boolean,
  masked: boolean,
): string {
  const starts = json ? matchStarts(text) : undefined;
  const issued = [...text.matchAll(TOKEN_PATTERN)]
    .filter((match) => map.entries.has(match[0].toLowerCase()))
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  const startsWell = (at: number) => starts === undefined || starts[at] === 1;

  if (masked) {
    const cutsNoToken = (start: number, end: number) =>
      issued.every(
        (token) =>
          token.end <= start || token.start >= end || (start <= token.start && token.end <= end),
      );
    return coverMasked(
      text,
      forms,
      (token) => token,
      (start, end) => startsWell(start) && cutsNoToken(start, end),
    );
  }

  let result = '';
  let cursor = 0;
  const tokenize = (end: number) => {
    const offset = cursor;
    return text
      .slice(cursor, end)
      .replace(forms.pattern, (match, at: number) =>
        startsWell(offset + at) ? forms.forms.get(match)! : match,
      );
  };
  for (const token of issued) {
    result += tokenize(token.start) + text.slice(token.start, token.end);
    cursor = token.end;
  }
  return result + tokenize(text.length);
}

/**
 * Turns raw values the request held into their tokens. A target that was given the raw text may
 * echo it, and after this its answer looks like any other target's. Masked values go first, so
 * one inside a longer value that restores stays masked. A token of this map is left whole, so a
 * value that also appears inside it cannot break it. Text only shaped like a token is not, since
 * it may be a value. Pass `json` when `text` is inside a JSON string: its escapes are written the
 * standard way first, so an echo is found however it was escaped, but not one that starts inside
 * an escape.
 */
export function tokenizeKnown(
  text: string,
  map: TokenMap,
  options: { json?: boolean; holdFrom?: number } = {},
): string {
  if (map.values.size === 0) return text;

  const json = options.json === true;
  const written = json ? canonical(text) : text;
  // With `holdFrom`, text that may still grow into a longer value is left as it is until it can,
  // so a value is not replaced while another that overlaps it may still be arriving.
  const held =
    options.holdFrom === undefined
      ? written.length
      : unfinishedEcho(written, map, { json }, options.holdFrom);
  let result = written.slice(0, held);
  const echo = echoFor(map, json);
  for (const forms of echo.passes) {
    result = tokenizePass(result, map, forms, json, forms === echo.masked);
  }
  return result + written.slice(held);
}

/** `at` in JSON text, moved back to where an escape starts if it falls inside one. */
export function outsideEscape(text: string, at: number): number {
  const starts = matchStarts(text);
  let cut = at;
  while (cut > 0 && cut < text.length && starts[cut] === 0) cut--;
  return cut;
}

/**
 * Where text that may still become an echo starts, at or after `from`: a spelling of a value cut
 * off by the end of `text`, or, with `json`, an escape not finished yet, and any whole spelling
 * that runs across that point. `text.length` when none. Sending such text early would let
 * `tokenizeKnown` change it after it went out.
 */
export function unfinishedEcho(
  text: string,
  map: TokenMap,
  options: { json?: boolean },
  from: number,
): number {
  if (map.values.size === 0) return text.length;

  const json = options.json === true;
  const { all, longest } = echoFor(map, json);
  const end = json ? openEscape(text) : text.length;
  let hold = Math.max(from, end);
  for (let at = Math.max(from, end - longest + 1); at < end; at++) {
    const tail = text.slice(at, end);
    if (all.some((form) => form.length > tail.length && form.startsWith(tail))) {
      hold = at;
      break;
    }
  }
  return heldFrom(text, all, hold);
}

/** `hold`, moved back to the start of any whole spelling that runs across it, until none does. */
function heldFrom(text: string, all: readonly string[], hold: number): number {
  for (let moved = true; moved;) {
    moved = false;
    for (const form of all) {
      const from = Math.max(0, hold - form.length + 1);
      for (
        let at = text.indexOf(form, from);
        at !== -1 && at < hold;
        at = text.indexOf(form, at + 1)
      ) {
        hold = at;
        moved = true;
        break;
      }
    }
  }
  return hold;
}

/** A value with every masked value inside it masked, so masking wins inside a longer value too. */
function maskedInside(value: string, map: TokenMap): string {
  const masked = echoFor(map, false).masked;
  if (masked === undefined) return value;
  return coverMasked(value, masked, (token) => map.entries.get(token.toLowerCase())!.mask!);
}

/**
 * Turns tokens back into the values they stood for, or the mask text for a check that never lets
 * a value out, with any masked value inside a value masked too. Matching ignores case. Pass `json` when `text` is inside a JSON string, so a value
 * with a quote or a newline stays valid.
 */
export function restoreTokens(
  text: string,
  map: TokenMap,
  options: { json?: boolean } = {},
): RestoreOutput {
  let restored = 0;
  let unrestored = 0;

  const result = text.replace(TOKEN_PATTERN, (match) => {
    const entry = map.entries.get(match.toLowerCase());
    if (entry === undefined) {
      unrestored++;
      return match;
    }
    restored++;
    const replacement = entry.mask ?? maskedInside(entry.value, map);
    return options.json ? JSON.stringify(replacement).slice(1, -1) : replacement;
  });

  return { text: result, restored, unrestored };
}

/** Where this call's tokens are in `text`, as `[start, end)` pairs. */
export function tokenRanges(text: string, map: TokenMap): [number, number][] {
  if (map.entries.size === 0) return [];

  const ranges: [number, number][] = [];
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    if (map.entries.has(match[0].toLowerCase())) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }
  return ranges;
}
