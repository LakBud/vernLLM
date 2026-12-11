import { LLMError } from '../../types/index.js';

/** OpenAI's code for a 429 from an account with no credit left, rather than a rate limit. */
const QUOTA_EXHAUSTED_CODE = 'insufficient_quota';

/**
 * A thrown error with `status: 429` and `code: 'insufficient_quota'`, as the OpenAI SDK raises for
 * an account with no credit left, as a non retryable `LLMError`. Any other error is returned
 * unchanged. Reads the structured `code`, never the message, and leaves the provider's body out of the message, so `redact` has nothing to cover.
 */
export function toQuotaExhaustedError(error: unknown): unknown {
  const err = error as { status?: unknown; code?: unknown } | null | undefined;
  if (err?.status !== 429 || err.code !== QUOTA_EXHAUSTED_CODE) return error;

  return new LLMError(
    'LLM request failed: the provider account has no credit or quota left (HTTP 429, insufficient_quota). Retrying cannot succeed until the account is topped up.',
    'api',
    { status: 429, code: 'provider_quota_exhausted', cause: error },
  );
}
