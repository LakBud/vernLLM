import { ApiError } from '@google/genai';
import { describe, expect, it } from 'vitest';

import {
  parseDurationMs,
  rethrowWithRetryInfo,
  retryInfoDelayMs,
} from '../../../../src/adapters/gemini/retryInfo.js';
import { readRetryAfterHint } from '../../../../src/internal/utils/retry/retryAfterHint.utils.js';

const RETRY_INFO = 'type.googleapis.com/google.rpc.RetryInfo';

function body(error: Record<string, unknown>): string {
  return JSON.stringify({ error });
}

function apiError(message: string, status: unknown = 429): ApiError {
  return new ApiError({ message, status: status as number });
}

const envelope = (details: unknown, extra: Record<string, unknown> = {}) =>
  body({ code: 429, status: 'RESOURCE_EXHAUSTED', message: 'rate limited', details, ...extra });

describe('parseDurationMs', () => {
  it.each([
    ['30s', 30_000],
    ['0s', 0],
    ['0.5s', 500],
    ['1.2501s', 1_251],
    ['1.000000001s', 1_001],
    ['2.000000000s', 2_000],
    ['315576000000s', 315_576_000_000_000],
  ])('reads %s as %i ms', (value, expected) => {
    expect(parseDurationMs(value)).toBe(expected);
  });

  it.each([
    '-1s',
    '30',
    '30ms',
    '1m',
    '1.0000000001s',
    '.5s',
    '1.s',
    ' 30s',
    '315576000001s',
    '',
    30,
    null,
  ])('ignores %j', (value) => {
    expect(parseDurationMs(value)).toBeUndefined();
  });
});

describe('retryInfoDelayMs', () => {
  it('reads RetryInfo from an HTTP error body and from an in-stream error', () => {
    const http = envelope([{ '@type': RETRY_INFO, retryDelay: '30s' }]);

    expect(retryInfoDelayMs(apiError(http))).toBe(30_000);
    expect(retryInfoDelayMs(apiError(`got status: RESOURCE_EXHAUSTED. ${http}`))).toBe(30_000);
  });

  it('accepts an envelope with no code, and skips unrelated and invalid details', () => {
    const message = body({
      message: 'Please retry in 5s.',
      details: [
        null,
        { '@type': 'type.googleapis.com/google.rpc.Help', retryDelay: '1s' },
        { '@type': RETRY_INFO, retryDelay: '-1s' },
        { '@type': RETRY_INFO, retryDelay: '2.5s' },
        { '@type': RETRY_INFO, retryDelay: '9s' },
      ],
    });

    expect(retryInfoDelayMs(apiError(message))).toBe(2_500);
  });

  it.each([
    ['a plain value', 'boom'],
    [
      'an Error that is not an ApiError',
      new Error(envelope([{ '@type': RETRY_INFO, retryDelay: '1s' }])),
    ],
    ['another status', apiError(envelope([{ '@type': RETRY_INFO, retryDelay: '1s' }]), 503)],
    ['a string status', apiError(envelope([{ '@type': RETRY_INFO, retryDelay: '1s' }]), '429')],
    ['malformed JSON', apiError('{"error":')],
    ['another stream prefix', apiError(`got status: UNAVAILABLE. ${envelope([])}`)],
    ['a non-object body', apiError('[1]')],
    ['no error envelope', apiError('{"message":"x"}')],
    ['an array envelope', apiError('{"error":[]}')],
    ['no details', apiError(body({ code: 429, message: 'Retry in 30s' }))],
    [
      'a conflicting code',
      apiError(envelope([{ '@type': RETRY_INFO, retryDelay: '1s' }], { code: 400 })),
    ],
    ['only unusable RetryInfo', apiError(envelope([{ '@type': RETRY_INFO, retryDelay: '1h' }]))],
  ])('ignores %s', (_label, error) => {
    expect(retryInfoDelayMs(error)).toBeUndefined();
  });
});

describe('rethrowWithRetryInfo', () => {
  it('rethrows the same error, recording its delay even when the error is frozen', () => {
    const error = Object.freeze(apiError(envelope([{ '@type': RETRY_INFO, retryDelay: '0s' }])));

    expect(() => rethrowWithRetryInfo(error)).toThrow(error);
    expect(readRetryAfterHint(error)).toBe(0);
    expect(error).not.toHaveProperty('retryAfterMs');
  });

  it('rethrows an error without RetryInfo unchanged and records nothing', () => {
    const error = new Error('boom');

    expect(() => rethrowWithRetryInfo(error)).toThrow(error);
    expect(readRetryAfterHint(error)).toBeUndefined();
    expect(readRetryAfterHint(null)).toBeUndefined();
  });
});
