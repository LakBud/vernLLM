import { LLMError } from '../../types/index.js';

/** OpenAI's 429 codes for a billing limit rather than a rate limit. Retrying can't clear them. */
export const BILLING_CODES: ReadonlySet<unknown> = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

/**
 * A thrown error with `status: 429` and a billing `code`, or `type: 'insufficient_quota'` (which
 * OpenAI may keep for billing codes added later), as a non retryable `LLMError`. Any other error is
 * returned unchanged. Reads the structured fields, never the message, and leaves the provider's body
 * out of the message, so `redact` has nothing to cover.
 */
export function toQuotaExhaustedError(error: unknown): unknown {
  const err = error as { status?: unknown; code?: unknown; type?: unknown } | null | undefined;
  if (err?.status !== 429) return error;
  if (!BILLING_CODES.has(err.code) && err.type !== 'insufficient_quota') return error;

  return new LLMError(
    'LLM request failed: the provider account hit a billing limit (no credit left, or a spend or usage limit reached). Retrying cannot succeed until the limit is raised or the account is topped up.',
    'api',
    { status: 429, code: 'provider_quota_exhausted', cause: error },
  );
}
