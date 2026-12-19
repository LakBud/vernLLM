import { invalid } from '../options/invalid.utils.js';
import { unmark } from '../spotlight/spotlight.js';
import { restoreTokens, tokenizeKnown } from '../tokens/tokens.js';

import type { RedactSession, RestoreOptions, RestoreOutput } from '../../types/index.js';
import type { Sessions } from './sessions.utils.js';

/** Reads and validates the options. Names the field, never its value. */
function jsonOf(text: string, options: RestoreOptions | undefined): boolean {
  if (typeof text !== 'string') invalid('restore text must be a string');
  if (options === undefined) return false;
  if (typeof options !== 'object' || options === null) invalid('restore options must be an object');
  const { json } = options;
  if (json !== undefined && typeof json !== 'boolean') invalid('restore json must be a boolean');
  return json === true;
}

/** Markers become spaces, raw echoes become tokens, then tokens become values or masks. */
export function restore(
  sessions: Sessions,
  text: string,
  session: RedactSession,
  options?: RestoreOptions,
): RestoreOutput {
  const json = jsonOf(text, options);
  const { tokens, markers } = sessions.stateOf(session);
  let unmarked = text;
  for (const marker of markers) unmarked = unmark(unmarked, marker);
  return restoreTokens(tokenizeKnown(unmarked, tokens, { json }), tokens, { json });
}
