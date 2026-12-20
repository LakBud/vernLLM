import { scan } from '../scan/scan.js';
import { isImage } from '../segments/isImage.utils.js';
import { outputSegments } from '../segments/outputSegments.utils.js';
import { requestSegments } from '../segments/requestSegments.utils.js';

import type {
  CheckContext,
  EvaluateInput,
  GuardOutcome,
  GuardResult,
  PhaseReport,
} from '../../types/index.js';
import type { CompiledChecks } from '../../types/resolvedConfig.js';
import type { Memo, ScanResult } from '../scan/types.js';
import type { Extracted, InputSegment } from '../segments/types.js';
import type { WireMessage } from 'vern-llm';

const fail = (message: string): never => {
  throw new TypeError(`guardMiddleware: ${message}`);
};

const emptyInput = (): PhaseReport => ({
  checks: {},
  audit: {},
  errors: [],
  late: 0,
  unscanned: 0,
});

/** The segments of an input, read the way a call reads them. */
export function inputSegments(
  input: { messages?: readonly WireMessage[]; text?: string },
  images: boolean,
): Extracted<InputSegment> {
  if (input.messages !== undefined) return requestSegments(input.messages, { images });
  return {
    segments: [{ text: input.text!, source: 'user' }],
    paths: [[]],
    fixed: [false],
    unscanned: 0,
  };
}

/** Checks what `evaluate` was given, and says which phase it stands for. */
function phaseOf(input: EvaluateInput): 'input' | 'output' {
  if (typeof input !== 'object' || input === null) fail('evaluate needs an object');
  if ((input.messages === undefined) === (input.text === undefined)) {
    fail('evaluate needs messages or text, not both and not neither');
  }
  const phase = input.phase ?? 'input';
  if (phase !== 'input' && phase !== 'output') fail("evaluate phase must be 'input' or 'output'");
  if (phase === 'output' && input.messages !== undefined) {
    fail("evaluate takes text, not messages, for phase 'output'");
  }
  return phase;
}

/** The strongest effect of what the scan found. */
function outcomeOf(scanned: ScanResult): GuardOutcome {
  if (scanned.blocked !== undefined) return 'blocked';
  if (scanned.findings.some(({ check }) => check.action === 'redact')) return 'redacted';
  if (scanned.labels.length > 0) return 'labeled';
  return 'passed';
}

/** Every check over the segments, parallel ones included. */
export async function scanAll(
  compiled: CompiledChecks,
  memo: Memo | undefined,
  segments: readonly InputSegment[],
  context: CheckContext['context'],
): Promise<{ scanned: ScanResult; covered: Set<number> }> {
  const covered = new Set<number>();
  const scanned = await scan(compiled, segments, new Map(), {
    memo,
    ctx: { context, streaming: false },
    covered,
  });
  return { scanned, covered };
}

const headOf = (compiled: CompiledChecks, scanned: ScanResult) => ({
  v: 1 as const,
  version: compiled.version,
  outcome: outcomeOf(scanned),
  ...(!scanned.unknown && { labels: scanned.labels }),
});

/** The result of an input scan, as `evaluate` and `redact` both report it. */
export function inputResult(
  compiled: CompiledChecks,
  scanned: ScanResult,
  extracted: Extracted<InputSegment>,
  covered: ReadonlySet<number>,
): GuardResult {
  // An image that no check read is as unscanned as one that was never cut out.
  const unread = extracted.segments.filter(isImage).length - covered.size;
  return {
    ...headOf(compiled, scanned),
    input: { ...scanned.report, unscanned: extracted.unscanned + unread },
  };
}

/**
 * The result a call would have emitted for this data, with no call made. Every check runs, the
 * ones marked `parallel` included, before anything else.
 */
export async function evaluate(
  compiled: CompiledChecks,
  memo: Memo | undefined,
  input: EvaluateInput,
): Promise<GuardResult> {
  const phase = phaseOf(input);
  if (phase === 'input') {
    const extracted = inputSegments(input, compiled.images);
    const { scanned, covered } = await scanAll(compiled, memo, extracted.segments, input.context);
    return inputResult(compiled, scanned, extracted, covered);
  }

  const segments = outputSegments(input.text).segments;
  const { scanned } = await scanAll(compiled, memo, segments, input.context);
  const { unscanned: _unscanned, ...report } = scanned.report;
  return {
    ...headOf(compiled, scanned),
    input: emptyInput(),
    output: { ...report, restored: 0, unrestored: 0 },
  };
}
