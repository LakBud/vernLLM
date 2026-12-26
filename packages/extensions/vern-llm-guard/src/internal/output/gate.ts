import { appliesTo } from '../scan/applies.utils.js';
import { scan } from '../scan/scan.js';
import { applyReplacements } from '../segments/applyReplacements.utils.js';
import { declareJson, encodeAt } from '../segments/jsonView.utils.js';
import { hasMoved, outputSegments } from '../segments/outputSegments.utils.js';
import { replaceSpans } from '../segments/replaceSpans.utils.js';
import { unmark } from '../spotlight/spotlight.js';
import { restoreTokens, tokenizeKnown, tokenRanges } from '../tokens/tokens.js';
import { uniqueKeys } from './uniqueKeys.utils.js';

import type { OutputReport, Segment } from '../../types/index.js';
import type { CompiledCheck } from '../../types/resolvedConfig.js';
import type { ScanFinding, Span } from '../scan/types.js';
import type { Extracted, Replacement, SpanReplacement } from '../segments/types.js';
import type { GateInput, GateResult } from './types.js';

type Pieces = Map<number, SpanReplacement[]>;

/** The text a check's `redact` finding becomes, written for where it goes. */
function maskFor(input: GateInput, { span, check }: ScanFinding): string {
  return encodeAt(span, input.compiled.mask(span.label ?? check.label));
}

/**
 * The first output check that has to refuse an answer it cannot read all of: an enforced one that
 * fails closed and would block or redact.
 */
function unreadBy({ compiled, deps, cache }: GateInput): CompiledCheck | undefined {
  return compiled.checks.find(
    (check) =>
      !check.audit &&
      check.failClosed &&
      check.action !== 'label' &&
      check.sources.has('output') &&
      // A `when` that throws has blocked the scan already.
      appliesTo(check, deps.ctx, cache),
  );
}

/**
 * Why the replacements cannot be made: one is in something that can only be read, or the answer
 * leads back into itself or `moved` since it was read. `check` is the one that asked, when a check did.
 */
function unwritable(
  extracted: Extracted,
  replacements: readonly Replacement[],
  findings: readonly ScanFinding[],
  moved: boolean,
): GateResult['blocked'] {
  const stuck = replacements.find(
    ({ segment }) =>
      moved || extracted.cyclic === true || extracted.readonly?.has(segment) === true,
  );
  if (stuck === undefined) return undefined;
  const asked = findings.find(
    ({ check, segment }) => check.action === 'redact' && segment === stuck.segment,
  );
  return { check: asked?.check.id, label: asked?.check.label, failed: true };
}

/** The replacements that `redact` checks ask for, by segment, and how many there are. */
function redactions(
  input: GateInput,
  findings: readonly ScanFinding[],
): { pieces: Pieces; masked: number } {
  const pieces: Pieces = new Map();
  let masked = 0;
  for (const finding of findings) {
    // The scan blocked a redact check whose findings it could not locate, so these have offsets.
    if (finding.check.action !== 'redact') continue;
    const { start, end } = finding.span as { start: number; end: number };
    const list = pieces.get(finding.segment) ?? [];
    list.push({ start, end, text: maskFor(input, finding) });
    pieces.set(finding.segment, list);
    masked++;
  }
  return { pieces, masked };
}

/** Applies the redactions and restores the tokens, segment by segment, counting both. */
function restoreSegments(
  input: GateInput,
  extracted: Extracted,
  original: readonly string[],
  tokenized: readonly string[],
  pieces: Pieces,
  report: OutputReport,
): Replacement[] {
  const replacements: Replacement[] = [];
  tokenized.forEach((text, index) => {
    if (extracted.fixed[index]) return;
    const acted = replaceSpans(text, pieces.get(index) ?? []);
    const restored = restoreTokens(acted, input.tokens, { json: input.json === true });
    report.restored += restored.restored;
    report.unrestored += restored.unrestored;

    if (restored.text !== original[index]) {
      const end = original[index]!.length;
      replacements.push({ segment: index, start: 0, end, text: restored.text });
    }
  });
  return replacements;
}

/**
 * The same four steps for every answer, in this order:
 *
 * 1. Tokenize known values: raw values the request held become their tokens, so a target that was
 *    given the raw text answers like any other.
 * 2. Check: output checks scan what is left. A token that stands for something the user sent is
 *    skipped, so the checks see what the model introduced, not what the user wrote.
 * 3. Act: a block refuses, a redact replaces the finding with the mask text.
 * 4. Restore: tokens become values again, or the mask text for a check with `restore: false`.
 */
export async function gateOutput(input: GateInput): Promise<GateResult> {
  const { compiled, value, tokens } = input;

  const extracted = outputSegments(value);
  const original = extracted.segments.map((segment) => segment.text);
  const json = input.json === true;
  // As JSON, an echo is written with escapes, and must become its token too.
  const tokenized = original.map((text) =>
    tokenizeKnown(unmark(text, input.marker), tokens, { json }),
  );
  const segments: Segment[] = tokenized.map((text) => ({ text, source: 'output' }));
  if (json) for (const segment of segments) declareJson(segment);

  const ranges = tokenized.map((text) => tokenRanges(text, tokens));
  // A finding on a token is what the user sent, echoed back, so it is not this answer's.
  const overlapsToken = (segment: number, { start, end }: Span): boolean =>
    start !== undefined &&
    end !== undefined &&
    ranges[segment]!.some(([from, to]) => start < to && end > from);
  const skip = (segment: number, span: Span, check: CompiledCheck): boolean =>
    // Text that must go back verbatim cannot be masked, so a redaction there has nothing to do.
    (check.action === 'redact' && extracted.fixed[segment] === true) ||
    overlapsToken(segment, span);

  const scanned = await scan(compiled, segments, input.cache, { ...input.deps, skip });
  const { unscanned: _unscanned, ...phase } = scanned.report;
  const report: OutputReport = { ...phase, restored: 0, unrestored: 0 };

  // What cannot be read, or changed while it was, cannot be passed as checked. Nothing below waits,
  // so what has not changed by now is what is rewritten.
  const moved = hasMoved(extracted);
  const unread =
    scanned.blocked === undefined && (moved || extracted.opaque !== undefined)
      ? unreadBy(input)
      : undefined;
  if (unread !== undefined) report.errors.push({ check: unread.id, name: 'UnreadableValue' });
  const blocked =
    scanned.blocked ?? (unread && { check: unread.id, label: unread.label, failed: true });

  if (blocked !== undefined) {
    return { value, report, blocked, masked: 0, ms: scanned.ms };
  }

  const { pieces, masked } = redactions(input, scanned.findings);
  const replacements = restoreSegments(input, extracted, original, tokenized, pieces, report);

  const refused = unwritable(extracted, replacements, scanned.findings, moved);
  if (refused !== undefined) {
    report.errors.push({ check: refused.check, name: 'UnreadableValue' });
    return { value, report, blocked: refused, masked: 0, ms: scanned.ms };
  }

  let answer =
    replacements.length === 0 ? value : applyReplacements(value, extracted, replacements);
  if (typeof value === 'string') answer = uniqueKeys(value, answer as string);

  return {
    value: answer,
    report,
    masked,
    ms: scanned.ms,
  };
}
