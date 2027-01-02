import type { Finding } from '../../types/index.js';
import type { Pattern } from './table.js';

function overlaps(spans: readonly Finding[], start: number, end: number): boolean {
  return spans.some((span) => start < span.end! && end > span.start!);
}

/**
 * The matches of a pattern. One with `leading` is also tried from each later group of digits it
 * took, since what comes first may be something else, such as an order number. A match from such a
 * group is `later`, unless it is one a single pass over the text would have made anyway.
 */
function* matchesOf(
  text: string,
  { regex, leading }: Pattern,
): Generator<{ match: RegExpExecArray; later: boolean }> {
  // `matchAll` works on its own copy, and also steps over an empty match.
  if (leading === undefined) {
    for (const match of text.matchAll(regex)) yield { match, later: false };
    return;
  }

  const rest = new RegExp(regex);
  const single = new RegExp(regex);
  let own = single.exec(text);
  for (let match = rest.exec(text); match !== null; match = rest.exec(text)) {
    while (own !== null && own.index < match.index) own = single.exec(text);
    yield { match, later: own?.index !== match.index };
    const group = match[0].search(/[ -]/);
    if (group !== -1) rest.lastIndex = match.index + group + 1;
  }
}

const SEPARATORS = /[\s.,)-]*/y;

/**
 * What one pattern accepts in a text, as `[start, end)` pairs, in order. Accepted stretches that
 * overlap are one, so no part of either is left. One that overlaps what was `found` before is
 * dropped first, so it cannot take a stretch beside it along. With a `valid` check, the pattern is
 * then tried once more right after that finding, such as for a phone number after an IBAN.
 */
function* accepted(
  text: string,
  pattern: Pattern,
  found: readonly Finding[],
): Generator<[number, number]> {
  const { regex, valid, leading } = pattern;
  const again = valid && new RegExp(regex.source, `${regex.flags}y`);
  let pending: [number, number] | undefined;
  for (const { match, later } of matchesOf(text, pattern)) {
    const value = leading === undefined ? match[0] : leading(match[0], later);
    if (value === undefined || value.length === 0) continue;
    if (valid && !valid(value)) continue;

    let start = match.index;
    let end = start + value.length;
    let after = 0;
    for (const span of found) {
      if (start < span.end! && end > span.start! && span.end! > after) after = span.end!;
    }
    if (after > 0) {
      if (!again) continue;
      SEPARATORS.lastIndex = after;
      SEPARATORS.test(text);
      start = SEPARATORS.lastIndex;
      // On a slice, so what came before, such as a `-` after an IBAN, does not hold it back.
      again.lastIndex = 0;
      const next = again.exec(text.slice(start))?.[0];
      if (next === undefined || !valid!(next)) continue;
      end = start + next.length;
      if (overlaps(found, start, end)) continue;
    }
    if (pending !== undefined && start < pending[1]) pending[1] = Math.max(pending[1], end);
    else {
      if (pending !== undefined) yield pending;
      pending = [start, end];
    }
  }
  if (pending !== undefined) yield pending;
}

/** Runs every pattern over one text. Findings are ordered by position. */
export function scanText(
  text: string,
  segment: number,
  patterns: readonly (readonly [label: string, pattern: Pattern])[],
): Finding[] {
  const found: Finding[] = [];

  for (const [label, pattern] of patterns) {
    for (const [start, end] of accepted(text, pattern, found)) {
      found.push({ segment, label, start, end });
    }
  }

  return found.sort((a, b) => a.start! - b.start!);
}
