import { BILLING_CODES } from '../openai/quota.js';

/**
 * The status each error name stands for. A provider error inside a 200 stream has no status of its
 * own, only the body the plain call would have sent with one.
 */
export type StreamErrorStatuses = ReadonlyMap<unknown, number>;

export const ANTHROPIC_ERROR_STATUSES: StreamErrorStatuses = new Map([
  ['invalid_request_error', 400],
  ['authentication_error', 401],
  ['billing_error', 402],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['request_too_large', 413],
  ['rate_limit_error', 429],
  ['api_error', 500],
  ['timeout_error', 504],
  ['overloaded_error', 529],
]);

export const OPENAI_ERROR_STATUSES: StreamErrorStatuses = new Map<unknown, number>([
  // Codes, which say more than the type next to them.
  ['invalid_api_key', 401],
  ['model_not_found', 404],
  ['rate_limit_exceeded', 429],
  ...[...BILLING_CODES].map((code): [unknown, number] => [code, 429]),
  // Types.
  ['invalid_request_error', 400],
  ['authentication_error', 401],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['rate_limit_error', 429],
  ['api_error', 500],
  ['server_error', 500],
  ['internal_server_error', 500],
  ['overloaded_error', 503],
  ['service_unavailable_error', 503],
]);

type ErrorBody = { code?: unknown; type?: unknown; error?: ErrorBody };

/** `code` itself when it is an HTTP error status, as OpenRouter sends it. */
function httpStatus(code: unknown): number | undefined {
  const isStatus = Number.isInteger(code) && (code as number) >= 400 && (code as number) <= 599;
  return isStatus ? (code as number) : undefined;
}

/**
 * Gives an SDK error thrown mid stream the status its body names, so it is classified, retried and
 * counted like the same error from a plain call. Anything else is left as it is.
 */
function addStatus(error: unknown, statuses: StreamErrorStatuses): unknown {
  const thrown = error as { status?: unknown; error?: ErrorBody } | null | undefined;
  // Anthropic nests the error under the event's own body, OpenAI and Groq don't.
  const body = thrown?.error?.error ?? thrown?.error;
  const status = httpStatus(body?.code) ?? statuses.get(body?.code) ?? statuses.get(body?.type);

  if (thrown && thrown.status === undefined && status !== undefined) thrown.status = status;

  return error;
}

/** `stream`, with what it throws passed through `addStatus`, then `map`. */
export async function* withStreamErrorStatus<T>(
  stream: AsyncIterable<T>,
  statuses: StreamErrorStatuses,
  map: (error: unknown) => unknown = (error) => error,
): AsyncGenerator<T> {
  try {
    yield* stream;
  } catch (error) {
    throw map(addStatus(error, statuses));
  }
}
