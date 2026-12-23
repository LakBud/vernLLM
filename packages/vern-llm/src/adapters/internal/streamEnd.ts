import { LLMError } from '../../types/errors.js';

/**
 * Throws unless the provider said why it stopped. A dropped connection can end a stream without an
 * error, and the text so far would pass for the whole answer.
 */
export function assertStreamFinished(finished: boolean, hint = ''): void {
  if (finished) return;

  throw new LLMError(
    `The stream ended before the provider finished its answer.${hint}`,
    'network',
    { code: 'stream_incomplete' },
  );
}
