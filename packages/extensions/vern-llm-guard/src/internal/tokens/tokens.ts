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
  /** Built from `values`, raw and for JSON, and dropped when it changes. */
  echo?: { raw?: Echo; json?: Echo } | undefined;
}

/** What raw echoes look like, and the token for each form. */
interface Echo {
  pattern: RegExp;
  forms: Map<string, string>;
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

/** Records what a token stands for. Masking wins: one check that never lets a value out is enough. */
function remember(map: TokenMap, token: string, value: string, mask: string | undefined): void {
  const entry = map.entries.get(token.toLowerCase());
  if (entry === undefined) {
    map.entries.set(token.toLowerCase(), { value, ...(mask !== undefined && { mask }) });
  } else if (mask !== undefined) {
    entry.mask = mask;
  }
}

/** Whether `at` follows an odd run of backslashes in JSON text, so it is inside an escape. */
function inEscape(text: string, at: number): boolean {
  let backslashes = 0;
  while (at - backslashes > 0 && text[at - backslashes - 1] === '\\') backslashes++;
  return backslashes % 2 === 1;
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
  // An echo of the value becomes a token that masks it, once any of its tokens does.
  if (!map.values.has(value) || mask !== undefined) {
    map.values.set(value, token);
    map.echo = undefined;
  }
  return token;
}

function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** Each value as it is, and with `json` also as it is written inside a JSON string. */
function echoOf(map: TokenMap, json: boolean): Echo {
  const forms = new Map<string, string>();
  for (const [value, token] of map.values) {
    forms.set(value, token);
    if (json) forms.set(JSON.stringify(value).slice(1, -1), token);
  }
  const pattern = new RegExp(
    // Longest first, so a value that holds another is replaced whole.
    [...forms.keys()]
      .sort((a, b) => b.length - a.length)
      .map(escapePattern)
      .join('|'),
    'g',
  );
  return { pattern, forms };
}

/**
 * Turns raw values the request held into their tokens. A target that was given the raw text may
 * echo it, and after this its answer looks like any other target's. A token of this map is left
 * whole, so a value that also appears inside it cannot break it. Text only shaped like a token is
 * not, since it may be a value. Pass `json` when `text` is inside a JSON string, so an echo
 * written with escapes is found too, but not one that starts inside an escape already there.
 */
export function tokenizeKnown(
  text: string,
  map: TokenMap,
  options: { json?: boolean } = {},
): string {
  if (map.values.size === 0) return text;

  const mode = options.json === true ? 'json' : 'raw';
  map.echo ??= {};
  const echo = (map.echo[mode] ??= echoOf(map, mode === 'json'));
  const tokenize = (part: string) =>
    part.replace(echo.pattern, (match, at: number) =>
      mode === 'json' && inEscape(part, at) ? match : echo.forms.get(match)!,
    );

  let result = '';
  let cursor = 0;
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    if (!map.entries.has(match[0].toLowerCase())) continue;
    result += tokenize(text.slice(cursor, match.index)) + match[0];
    cursor = match.index + match[0].length;
  }
  return result + tokenize(text.slice(cursor));
}

/**
 * Turns tokens back into the values they stood for, or the mask text for a check that never lets
 * a value out. Matching ignores case. Pass `json` when `text` is inside a JSON string, so a value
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
    const replacement = entry.mask ?? entry.value;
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
