import { tokenFor, type TokenMap } from './tokens.js';

import type { Segment } from '../../types/index.js';
import type { CompiledCheck } from '../../types/resolvedConfig.js';
import type { ScanFinding } from '../scan/types.js';
import type { InputSegment, Replacement } from '../segments/types.js';

/**
 * Records a token for each `redact` finding that `applies` to, and returns where each goes. An
 * image has no offsets, so a redact check on one blocked the scan and never gets here.
 */
export function redactionsOf(
  findings: readonly ScanFinding[],
  segments: readonly InputSegment[],
  tokens: TokenMap,
  key: Uint8Array,
  mask: (label: string) => string,
  applies: (check: CompiledCheck) => boolean = () => true,
): Replacement[] {
  const replacements: Replacement[] = [];
  for (const { check, segment, span } of findings) {
    if (check.action !== 'redact' || !applies(check)) continue;

    const { start, end } = { start: span.start!, end: span.end! };
    const label = span.label ?? check.label;
    const token = tokenFor(
      tokens,
      key,
      label,
      (segments[segment] as Segment).text.slice(start, end),
      check.restore ? undefined : mask(label),
    );
    replacements.push({ segment, start, end, text: token });
  }
  return replacements;
}
