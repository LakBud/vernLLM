import { recordRetryAfterHint } from '../../internal/utils/retry/retryAfterHint.utils.js';

const RETRY_INFO_TYPE = 'type.googleapis.com/google.rpc.RetryInfo';

/** `@google/genai` prefixes an in-stream error's JSON with this. */
const STREAM_ERROR_PREFIX = 'got status: RESOURCE_EXHAUSTED. ';

const DURATION_PATTERN = /^(\d+)(?:\.(\d{1,9}))?s$/;

/** Protobuf's `Duration` maximum. */
const MAX_DURATION_SECONDS = 315_576_000_000;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Rounds a sub-millisecond remainder up, so the wait is never shorter than asked. */
export function parseDurationMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;

  const match = DURATION_PATTERN.exec(value);
  if (!match) return undefined;

  const seconds = Number(match[1]);
  if (seconds > MAX_DURATION_SECONDS) return undefined;

  const nanos = Number((match[2] ?? '').padEnd(9, '0'));

  return seconds * 1000 + Math.ceil(nanos / 1_000_000);
}

/** The body of a `@google/genai` 429. Its `ApiError` keeps no headers, only the body as message. */
function rateLimitErrorBody(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== 'ApiError') return undefined;
  if ((error as { status?: unknown }).status !== 429) return undefined;

  return error.message.startsWith(STREAM_ERROR_PREFIX)
    ? error.message.slice(STREAM_ERROR_PREFIX.length)
    : error.message;
}

/** The `error.details` of a Google API error body. */
function errorDetails(body: string): unknown[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }

  const envelope = isObject(parsed) ? parsed.error : undefined;
  if (!isObject(envelope) || !Array.isArray(envelope.details)) return undefined;
  // A body that names another status describes some other failure.
  if (envelope.code !== undefined && envelope.code !== 429) return undefined;

  return envelope.details;
}

/** The first valid `RetryInfo.retryDelay` among the details. */
function retryDelayMs(details: unknown[]): number | undefined {
  for (const detail of details) {
    if (!isObject(detail) || detail['@type'] !== RETRY_INFO_TYPE) continue;

    const delayMs = parseDurationMs(detail.retryDelay);
    if (delayMs !== undefined) return delayMs;
  }

  return undefined;
}

/** Never throws, so a parsing failure can't replace the provider error. */
export function retryInfoDelayMs(error: unknown): number | undefined {
  const body = rateLimitErrorBody(error);
  const details = body === undefined ? undefined : errorDetails(body);

  return details ? retryDelayMs(details) : undefined;
}

/** Core does the waiting; the adapter only records the delay. */
export function rethrowWithRetryInfo(error: unknown): never {
  const delayMs = retryInfoDelayMs(error);
  if (delayMs !== undefined) recordRetryAfterHint(error as object, delayMs);

  throw error;
}
