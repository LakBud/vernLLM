import { describe, it, expect } from 'vitest';

import { LLMError, type LLMErrorType } from '../../../src/types/errors.js';
import { defaultFallbackOn, FallbackExhaustedError } from '../../../src/types/fallback.js';

/**
 * `quota_exceeded` is the one type where `retryable` and
 * `countsTowardBreaker` diverge: a quota rejection is still
 * worth retrying (e.g. after a delay), but says nothing about provider
 * health, so it shouldn't push a healthy provider's circuit toward
 * opening.
 */
const ALL_TYPES: LLMErrorType[] = [
  'timeout',
  'api',
  'network',
  'parse',
  'validation',
  'invalid_params',
  'rate_limited',
  'quota_exceeded',
  'circuit_open',
  'fallback_exhausted',
  'aborted',
  'unknown',
];

describe('LLMError.countsTowardBreaker', () => {
  it('is false for quota_exceeded even though quota_exceeded is retryable', () => {
    const err = new LLMError('quota gone', 'quota_exceeded');

    expect(err.retryable).toBe(true);
    expect(err.countsTowardBreaker).toBe(false);
  });

  it('matches retryable for every other type, unchanged from before this split existed', () => {
    for (const type of ALL_TYPES) {
      if (type === 'quota_exceeded') continue;

      const err = new LLMError('boom', type);
      expect(err.countsTowardBreaker).toBe(err.retryable);
    }
  });

  it('is false whenever retryable is already false, regardless of type', () => {
    const err = new LLMError('bad input', 'invalid_params');

    expect(err.retryable).toBe(false);
    expect(err.countsTowardBreaker).toBe(false);
  });

  it('stays false for quota_exceeded even when a code is present', () => {
    const err = new LLMError('quota gone', 'quota_exceeded', { code: 'server_error' });

    expect(err.countsTowardBreaker).toBe(false);
  });
});

describe('budget_exceeded', () => {
  it('is not retryable, since the budget stays spent until its window resets', () => {
    const err = new LLMError('over budget', 'quota_exceeded', { code: 'budget_exceeded' });

    expect(err.retryable).toBe(false);
    expect(err.toSnapshot().retryable).toBe(false);
  });

  it('never counts toward the breaker', () => {
    const err = new LLMError('over budget', 'quota_exceeded', { code: 'budget_exceeded' });

    expect(err.countsTowardBreaker).toBe(false);
  });

  it('leaves a quota_exceeded error without that code retryable', () => {
    expect(new LLMError('quota gone', 'quota_exceeded').retryable).toBe(true);
  });
});

describe('policy_denied', () => {
  it('is not retryable and never counts toward the breaker, like any invalid_params error', () => {
    const err = new LLMError('denied', 'invalid_params', { code: 'policy_denied' });

    expect(err.retryable).toBe(false);
    expect(err.countsTowardBreaker).toBe(false);
  });
});

describe('content_blocked', () => {
  it('is not retryable and never counts toward the breaker, like any invalid_params error', () => {
    const err = new LLMError('blocked', 'invalid_params', { code: 'content_blocked' });

    expect(err.retryable).toBe(false);
    expect(err.toSnapshot().retryable).toBe(false);
    expect(err.countsTowardBreaker).toBe(false);
  });
});

describe('response_truncated', () => {
  it('is retryable even though its type is parse', () => {
    const err = new LLMError('cut off', 'parse', { code: 'response_truncated' });
    expect(err.retryable).toBe(true);
    expect(err.toSnapshot().retryable).toBe(true);
  });

  it('never counts toward the breaker, since the provider answered fine', () => {
    const err = new LLMError('cut off', 'parse', { code: 'response_truncated' });
    expect(err.countsTowardBreaker).toBe(false);
  });

  it('leaves a plain parse error non retryable', () => {
    expect(new LLMError('bad json', 'parse').retryable).toBe(false);
  });
});

describe('schema_enforcement_failed', () => {
  it('is not retryable, moves on to the next target and never counts toward the breaker', () => {
    const err = new LLMError('no match', 'validation', { code: 'schema_enforcement_failed' });

    expect(err.retryable).toBe(false);
    expect(err.countsTowardBreaker).toBe(false);
    expect(defaultFallbackOn(err, { isLastTarget: false })).toBe('next');
    expect(defaultFallbackOn(new LLMError('x', 'validation'), { isLastTarget: false })).toBe(
      'stop',
    );
  });
});

describe('schema_enforcement_failed on any type', () => {
  it.each(['api', 'validation'] as const)(
    'is not retryable and never counts toward the breaker as %s',
    (type) => {
      const err = new LLMError('no match', type, { code: 'schema_enforcement_failed' });

      expect(err.retryable).toBe(false);
      expect(err.toSnapshot().retryable).toBe(false);
      expect(err.countsTowardBreaker).toBe(false);
    },
  );
});

describe('provider_quota_exhausted', () => {
  const quotaError = () =>
    new LLMError('no credit', 'api', { status: 429, code: 'provider_quota_exhausted' });

  it('is not retryable, since a resend to an empty account fails the same way', () => {
    const err = quotaError();

    expect(err.retryable).toBe(false);
    expect(err.toSnapshot().retryable).toBe(false);
  });

  it('still counts toward the breaker, so the circuit can open on an empty account', () => {
    expect(quotaError().countsTowardBreaker).toBe(true);
  });

  it('leaves a plain provider 429 retryable and counted, as before', () => {
    const err = new LLMError('slow down', 'api', { status: 429, code: 'provider_rate_limited' });

    expect(err.retryable).toBe(true);
    expect(err.countsTowardBreaker).toBe(true);
  });
});

describe('network_unavailable', () => {
  const offlineError = () => {
    const attempt = new LLMError('LLM request failed', 'network', { code: 'connection_failed' });
    return new FallbackExhaustedError(
      ['openai', 'anthropic'].map((provider, index) => ({
        index: index - 1,
        provider,
        model: 'm',
        error: attempt.toSnapshot(),
      })),
      'network_unavailable',
    );
  };

  it('stays retryable, since the call can succeed once the network is back', () => {
    expect(offlineError().retryable).toBe(true);
  });

  it('never counts toward the breaker, so a breaker around a nested chain stays closed', () => {
    expect(offlineError().countsTowardBreaker).toBe(false);
  });
});
