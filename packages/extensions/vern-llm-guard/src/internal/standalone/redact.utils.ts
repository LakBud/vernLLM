import { inputResult, inputSegments, scanAll } from '../evaluate/evaluate.js';
import { invalid } from '../options/invalid.utils.js';
import { applyReplacements } from '../segments/applyReplacements.utils.js';
import { replaceSpans } from '../segments/replaceSpans.utils.js';
import { markerFor, spotlight } from '../spotlight/spotlight.js';
import { redactionsOf } from '../tokens/redactions.utils.js';

import type { RedactInput, RedactOutput, RedactSession } from '../../types/index.js';
import type { Live } from '../middleware/live.js';
import type { Extracted, InputSegment, Replacement } from '../segments/types.js';
import type { SessionState, Sessions } from './sessions.utils.js';
import type { WireMessage } from 'vern-llm';

/** The caller's fields, each read once. */
interface Fields {
  text: string | undefined;
  messages: readonly WireMessage[] | undefined;
  context: RedactInput['context'];
  session: RedactSession | undefined;
}

/**
 * A copy of the messages, taken before the scan: what is checked is what is returned, even if the
 * caller changes its own messages while a detector is pending.
 */
function snapshot(messages: readonly WireMessage[] | undefined): WireMessage[] | undefined {
  if (messages === undefined) return undefined;
  try {
    return structuredClone(messages) as WireMessage[];
  } catch {
    return invalid('redact messages must be plain data');
  }
}

/** Reads and validates the input. Names the field, never its value. */
export function checkRedactInput(input: RedactInput): Fields {
  if (typeof input !== 'object' || input === null) invalid('redact needs an object');
  const fields: Fields = {
    text: input.text,
    messages: input.messages,
    context: input.context,
    session: input.session,
  };
  if ((fields.text === undefined) === (fields.messages === undefined)) {
    invalid('redact needs text or messages, not both and not neither');
  }
  if (fields.text !== undefined && typeof fields.text !== 'string') {
    invalid('redact text must be a string');
  }
  if (fields.messages !== undefined && !Array.isArray(fields.messages)) {
    invalid('redact messages must be an array');
  }
  // Checked here, so a bad entry is the caller's mistake and not a failure of the guard.
  if (fields.messages?.some((message) => typeof message !== 'object' || message === null)) {
    invalid('redact messages must be an array of objects');
  }
  const { context } = fields;
  if (
    context !== undefined &&
    (typeof context !== 'object' || context === null || Array.isArray(context))
  ) {
    invalid('redact context must be an object');
  }
  return { ...fields, messages: snapshot(fields.messages) };
}

/** The text or messages with values replaced, and messages marked for spotlight. */
function redacted(
  live: Live,
  fields: Fields,
  extracted: Extracted<InputSegment>,
  replacements: Replacement[],
  state: SessionState,
): Pick<RedactOutput, 'text' | 'messages'> {
  if (fields.messages === undefined) return { text: replaceSpans(fields.text!, replacements) };

  let messages = applyReplacements(fields.messages, extracted, replacements) as WireMessage[];
  // After the replacements, as in a call: offsets are in the text as it was given.
  const { spotlight: sources, version } = live.compiled;
  if (sources !== undefined) {
    const marker = markerFor(live.key, version);
    state.markers.add(marker);
    messages = spotlight(messages, sources, marker);
  }
  return { messages };
}

/** Scans with every check, then swaps what `redact` checks found for this session's tokens. */
export async function redact(
  live: Live,
  sessions: Sessions,
  input: RedactInput,
): Promise<RedactOutput> {
  const fields = checkRedactInput(input);
  // Before the scan, so an unknown session fails before any detector is paid for.
  const { session, state } =
    fields.session === undefined
      ? sessions.create()
      : { session: fields.session, state: sessions.stateOf(fields.session) };

  try {
    const { compiled, memo, key } = live;
    const extracted = inputSegments(fields, compiled.images);
    const { scanned, covered } = await scanAll(compiled, memo, extracted.segments, fields.context);
    const result = inputResult(compiled, scanned, extracted, covered);
    // A blocked input is never sent, so its values do not enter the session.
    if (result.outcome === 'blocked') return { result, session };

    // Outside a call there is no target to judge, so `redactFor` is not asked.
    const replacements = redactionsOf(
      scanned.findings,
      extracted.segments,
      state.tokens,
      key,
      compiled.mask,
    );
    return { result, session, ...redacted(live, fields, extracted, replacements, state) };
  } catch (error) {
    live.guard.report('redact', error);
    throw error;
  }
}
