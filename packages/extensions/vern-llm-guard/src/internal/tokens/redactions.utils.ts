import { decodeAt, encodeAt } from '../segments/jsonView.utils.js';
import { tokenFor, type TokenMap } from './tokens.js';

import type { Segment } from '../../types/index.js';
import type { CompiledCheck } from '../../types/resolvedConfig.js';
import type { ScanFinding } from '../scan/types.js';
import type { InputSegment, Replacement } from '../segments/types.js';

/** One span to replace: a finding, or overlapping findings merged into one. */
interface Piece {
  segment: number;
  depth: number | undefined;
  bare: true | undefined;
  start: number;
  end: number;
  label: string;
  /** The label of a check that never lets its value out, if one is in this piece. */
  masked: string | undefined;
}

/** A finding as a piece of its own. */
function pieceOf({ check, segment, span }: ScanFinding): Piece {
  const label = span.label ?? check.label;
  return {
    segment,
    start: span.start!,
    end: span.end!,
    depth: span.depth,
    bare: span.bare,
    label,
    masked: check.restore ? undefined : label,
  };
}

/**
 * Overlapping pieces merged into one, so no part of either is left out. An image has no offsets,
 * so a redact check on one blocked the scan and never gets here.
 */
function merged(found: readonly Piece[]): Piece[] {
  const sorted = [...found].sort((a, b) => a.segment - b.segment || a.start - b.start);

  const pieces: Piece[] = [];
  for (const next of sorted) {
    const last = pieces.at(-1);
    if (last?.segment !== next.segment || next.start >= last.end) {
      // A copy, since a merge changes it and the finding is recorded as it was.
      pieces.push({ ...next });
      continue;
    }
    last.end = Math.max(last.end, next.end);
    last.masked ??= next.masked;
  }
  return pieces;
}

/**
 * Records a token for each `redact` finding that `applies` to, and returns where each goes. Every
 * mask is made before the first token is recorded, so a mask that throws leaves `tokens` as it was.
 */
export function redactionsOf(
  findings: readonly ScanFinding[],
  segments: readonly InputSegment[],
  tokens: TokenMap,
  key: Uint8Array,
  mask: (label: string) => string,
  applies: (check: CompiledCheck) => boolean = () => true,
): Replacement[] {
  const found = findings
    .filter(({ check }) => check.action === 'redact' && applies(check))
    .map(pieceOf);
  const withMask = (piece: Piece) => ({
    piece,
    mask: piece.masked === undefined ? undefined : mask(piece.masked),
  });
  const parts = found.map(withMask);
  const pieces = merged(found).map(withMask);

  const record = ({ piece, mask: masked }: ReturnType<typeof withMask>) => {
    const written = (segments[piece.segment] as Segment).text.slice(piece.start, piece.end);
    return tokenFor(tokens, key, piece.label, decodeAt(piece, written), masked, written);
  };
  // Each finding on its own too, so an echo of only its value is still known.
  for (const part of parts) record(part);
  return pieces.map((planned) => {
    const { segment, start, end } = planned.piece;
    return { segment, start, end, text: encodeAt(planned.piece, record(planned)) };
  });
}
