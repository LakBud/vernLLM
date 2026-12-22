import { applyReplacements } from '../segments/applyReplacements.utils.js';
import { outputSegments } from '../segments/outputSegments.utils.js';
import { unmark } from '../spotlight/spotlight.js';
import { restoreTokens, tokenizeKnown, type TokenMap } from '../tokens/tokens.js';
import { uniqueKeys } from './uniqueKeys.utils.js';

import type { Replacement } from '../segments/types.js';

/**
 * Steps 1 and 4 of `gateOutput`, with no check: a spotlight marker becomes a space, raw echoes
 * become tokens, and tokens become values or masks. For when the checks cannot run and the guard
 * lets the answer through, which must still not show a token or a masked value. Pass `json` for
 * JSON text, so restored values keep it valid. An answer it cannot read is given back as it was.
 * The counts are those `gateOutput` reports.
 */
export function restoreOnly(
  value: unknown,
  tokens: TokenMap,
  marker: string | undefined,
  options: { json?: boolean } = {},
): { value: unknown; restored: number; unrestored: number } {
  const json = options.json === true;
  const counts = { restored: 0, unrestored: 0 };
  try {
    const extracted = outputSegments(value);
    const replacements: Replacement[] = [];

    extracted.segments.forEach((segment, index) => {
      if (extracted.fixed[index] || extracted.readonly?.has(index)) return;
      const tokenized = tokenizeKnown(unmark(segment.text, marker), tokens, { json });
      const { text, restored, unrestored } = restoreTokens(tokenized, tokens, { json });
      counts.restored += restored;
      counts.unrestored += unrestored;
      if (text !== segment.text) {
        replacements.push({ segment: index, start: 0, end: segment.text.length, text });
      }
    });
    // What leads back into itself can't be rewritten.
    if (extracted.cyclic && replacements.length > 0) return { value, restored: 0, unrestored: 0 };
    let restored =
      replacements.length === 0 ? value : applyReplacements(value, extracted, replacements);
    if (typeof value === 'string') restored = uniqueKeys(value, restored as string);
    return { value: restored, ...counts };
  } catch {
    return { value, restored: 0, unrestored: 0 };
  }
}
