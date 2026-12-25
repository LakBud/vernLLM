import { createHmac } from 'node:crypto';

import { encodeAt, jsonViewOf } from '../segments/jsonView.utils.js';
import { replaceSpans } from '../segments/replaceSpans.utils.js';
import { canonical, jsonSpelling, matchStarts, openEscape } from './jsonEscapes.utils.js';

import type { RestoreOutput } from '../../types/index.js';
import type { SpanReplacement } from '../segments/types.js';

/** What a token stands for. */
interface TokenEntry {
  value: string;
  /** How JSON the value was found in spelled it, when that differs. */
  written?: string;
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

/** What echoes look like, split by whether the value comes back or only as a mask. */
interface Echo {
  masked: Forms | undefined;
  open: Forms | undefined;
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
 * `written` is how the JSON it was found in spelled it.
 */
export function tokenFor(
  map: TokenMap,
  key: Uint8Array,
  label: string,
  value: string,
  mask?: string,
  written: string = value,
): string {
  const lookup = `${label}\u0000${value}`;
  let token = map.byValue.get(lookup);

  if (token === undefined) {
    token = makeToken(map, key, label, value);
    map.byValue.set(lookup, token);
  }

  remember(map, token, value, mask);
  if (written !== value) map.entries.get(token.toLowerCase())!.written ??= written;
  // Both spellings can be echoed.
  for (const spelling of [value, written]) {
    if (map.values.has(spelling)) continue;
    map.values.set(spelling, token);
    map.echo = undefined;
  }
  return token;
}

function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** The spellings of one kind of value, longest first in `pattern`, so one that holds another wins. */
function formsOf(spellings: Map<string, string>): Forms | undefined {
  if (spellings.size === 0) return undefined;
  const alternatives = [...spellings.keys()].sort((a, b) => b.length - a.length).map(escapePattern);
  return { pattern: new RegExp(alternatives.join('|'), 'g'), forms: spellings };
}

/** Whether `token` restores as a mask. */
function masks(map: TokenMap, token: string): boolean {
  return map.entries.get(token.toLowerCase())!.mask !== undefined;
}

/** Each value as an echo spells it: as it is, or with `json` as it is written inside a string. */
function echoOf(map: TokenMap, json: boolean): Echo {
  const masked = new Map<string, string>();
  const open = new Map<string, string>();
  for (const [value, token] of map.values) {
    const spelling = json ? jsonSpelling(value) : value;
    (masks(map, token) ? masked : open).set(spelling, token);
  }

  const all = [...masked.keys(), ...open.keys()];
  return {
    masked: formsOf(masked),
    open: formsOf(open),
    all,
    longest: Math.max(...all.map((form) => form.length)),
  };
}

function echoFor(map: TokenMap, json: boolean): Echo {
  map.echo ??= {};
  return (map.echo[json ? 'json' : 'raw'] ??= echoOf(map, json));
}

/** Where a spelling may start: anywhere, or in JSON text, not inside an escape. */
function startCheck(text: string, json: boolean): (at: number) => boolean {
  if (!json) return () => true;
  const starts = matchStarts(text);
  return (at) => starts[at] === 1;
}

/** Every place `form` starts in `text`, overlapping ones included. */
function occurrences(text: string, form: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) found.push(at);
  return found;
}

/** Whether `[start, end)` leaves each token whole: it misses the token, or holds all of it. */
function keepsWhole(tokens: readonly [number, number][], start: number, end: number): boolean {
  return tokens.every(([from, to]) => to <= start || from >= end || (start <= from && to <= end));
}

/**
 * `text` with every place a masked spelling is found replaced, even where two overlap, so no part
 * of either is left. `accept` says which places may be used.
 */
function coverMasked(
  text: string,
  masked: Forms,
  replacement: (token: string) => string,
  accept: (start: number, end: number) => boolean = () => true,
): string {
  const pieces: SpanReplacement[] = [];
  for (const [form, token] of masked.forms) {
    for (const start of occurrences(text, form)) {
      const end = start + form.length;
      if (accept(start, end)) pieces.push({ start, end, text: replacement(token) });
    }
  }
  // `replaceSpans` widens a piece over one that overlaps it, so they become one mask.
  return replaceSpans(text, pieces);
}

/**
 * Masked spellings become their tokens. They are searched in the whole text, so one that holds a
 * token is found whole, and one that would cut a token is not used.
 */
function tokenizeMasked(text: string, map: TokenMap, masked: Forms, json: boolean): string {
  const startsWell = startCheck(text, json);
  const issued = tokenRanges(text, map);
  return coverMasked(
    text,
    masked,
    (token) => token,
    (start, end) => startsWell(start) && keepsWhole(issued, start, end),
  );
}

/**
 * Spellings of values that restore become their tokens, between the tokens already there. Where
 * two overlap, what is left of the second is its own text, and restores as it was.
 */
function tokenizeOpen(text: string, map: TokenMap, open: Forms, json: boolean): string {
  const startsWell = startCheck(text, json);
  const between = (from: number, to: number) =>
    text
      .slice(from, to)
      .replace(open.pattern, (match, at: number) =>
        startsWell(from + at) ? open.forms.get(match)! : match,
      );

  let result = '';
  let cursor = 0;
  for (const [start, end] of tokenRanges(text, map)) {
    result += between(cursor, start) + text.slice(start, end);
    cursor = end;
  }
  return result + between(cursor, text.length);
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

  const { masked, open } = echoFor(map, json);
  let result = written.slice(0, held);
  if (masked !== undefined) result = tokenizeMasked(result, map, masked, json);
  if (open !== undefined) result = tokenizeOpen(result, map, open, json);
  return result + written.slice(held);
}

/** Where a spelling cut off by `end` starts, at or after `from`, or `end` when none is. */
function cutOff(text: string, echo: Echo, from: number, end: number): number {
  for (let at = Math.max(from, end - echo.longest + 1); at < end; at++) {
    const tail = text.slice(at, end);
    if (echo.all.some((form) => form.length > tail.length && form.startsWith(tail))) return at;
  }
  return Math.max(from, end);
}

/** The earliest start of a whole spelling that runs across `at`, if one does. */
function crossing(text: string, all: readonly string[], at: number): number | undefined {
  const starts = all
    .map((form) => text.indexOf(form, Math.max(0, at - form.length + 1)))
    .filter((start) => start !== -1 && start < at);
  return starts.length === 0 ? undefined : Math.min(...starts);
}

/** `hold`, moved back to the start of any whole spelling that runs across it, until none does. */
function heldFrom(text: string, all: readonly string[], hold: number): number {
  let start = hold;
  let earlier = crossing(text, all, start);
  while (earlier !== undefined) {
    start = earlier;
    earlier = crossing(text, all, start);
  }
  return start;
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
  const echo = echoFor(map, json);
  const end = json ? openEscape(text) : text.length;
  return heldFrom(text, echo.all, cutOff(text, echo, from, end));
}

/** A value with every masked value inside it masked, so masking wins inside a longer value too. */
export function maskedInside(value: string, map: TokenMap): string {
  const masked = echoFor(map, false).masked;
  if (masked === undefined) return value;
  return coverMasked(value, masked, (token) => map.entries.get(token.toLowerCase())!.mask!);
}

/** Whether `written` stands for `value` in JSON held in `depth` strings. */
function spells(written: string, value: string, depth: number): boolean {
  let read = written;
  try {
    for (let level = 0; level < depth; level++) read = JSON.parse(`"${read}"`) as string;
  } catch {
    return false;
  }
  return read === value;
}

/**
 * Turns tokens back into the values they stood for, or the mask text for a check that never lets
 * a value out, with any masked value inside a value masked too. Matching ignores case. In a text
 * that is a whole JSON document each value is written for the depth of JSON it is at, as the JSON
 * it came from spelled it where that is right there. Pass `json` when `text` is inside a JSON
 * string, so a value with a quote or a newline stays valid. Without it, a value that was only seen
 * in plain text goes back as it is.
 */
export function restoreTokens(
  text: string,
  map: TokenMap,
  options: { json?: boolean } = {},
): RestoreOutput {
  let restored = 0;
  let unrestored = 0;
  /** What `token` stands for, and how it was spelled, or `undefined` for one of no value. */
  const read = (
    token: string,
  ): (Pick<TokenEntry, 'value' | 'written'> & { raw: boolean }) | undefined => {
    const entry = map.entries.get(token.toLowerCase());
    if (entry === undefined) {
      unrestored++;
      return undefined;
    }
    restored++;
    const value = entry.mask ?? maskedInside(entry.value, map);
    const { written } = entry;
    const raw = options.json !== true && entry.mask === undefined && written === undefined;
    return { value, raw, ...(written !== undefined && value === entry.value && { written }) };
  };

  // Most text holds no token, and need not be parsed to say so.
  const view =
    text.search(TOKEN_PATTERN) === -1 ? undefined : jsonViewOf({ text, source: 'output' });
  if (view === undefined) {
    const result = text.replace(TOKEN_PATTERN, (match) => {
      const value = read(match)?.value ?? match;
      return options.json ? jsonSpelling(value) : value;
    });
    return { text: result, restored, unrestored };
  }

  const pieces: SpanReplacement[] = [];
  for (const match of view.text.matchAll(TOKEN_PATTERN)) {
    const found = read(match[0]);
    if (found === undefined) continue;
    // A token has no JSON syntax in it, so it is always inside one string.
    const span = view.locate(match.index, match.index + match[0].length)!;
    const { value, written, raw } = found;
    const fits = written !== undefined && spells(written, value, span.depth!);
    const spelled = fits ? written : encodeAt(span, value);
    pieces.push({ start: span.start!, end: span.end!, text: raw ? value : spelled });
  }
  return { text: replaceSpans(text, pieces), restored, unrestored };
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
