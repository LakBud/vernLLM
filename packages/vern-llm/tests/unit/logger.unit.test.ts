import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  createSafeLogger,
  logHookError,
  NoopLogger,
} from '../../src/internal/utils/logger.utils.js';
import { ConsoleLogger } from '../../src/logger.js';
import { VernLLM } from '../../src/vernLLM.js';
import { createMockClient, jsonResponse } from './../helpers.js';

describe('ConsoleLogger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('gates debug() on the debugEnabled flag', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    new ConsoleLogger(false).debug('hidden');
    expect(spy).not.toHaveBeenCalled();

    new ConsoleLogger(true).debug('shown');
    expect(spy).toHaveBeenCalledWith('shown');
  });

  it('always logs warn() and error() regardless of debugEnabled', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const logger = new ConsoleLogger(false);
    logger.warn('a warning');
    logger.error('an error', { detail: 1 });

    expect(warnSpy).toHaveBeenCalledWith('a warning');
    expect(errorSpy).toHaveBeenCalledWith('an error', { detail: 1 });
  });

  it('falls back to an empty string when error() is called without meta', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    new ConsoleLogger(false).error('no meta here');

    expect(errorSpy).toHaveBeenCalledWith('no meta here', '');
  });
});

describe('VernLLM: injectable logger', () => {
  it('uses a custom logger instead of the console default', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { client } = createMockClient([new Error('boom'), jsonResponse({ ok: true })]);
    const llm = new VernLLM({ client, model: 'm', maxRetries: 1, baseDelayMs: 0, logger });

    await llm.call({ systemPrompt: 's', userContent: 'u' });

    expect(logger.warn).toHaveBeenCalled(); // retry warning
    expect(logger.debug).toHaveBeenCalled(); // raw output debug line
  });

  it('applies redact to the debug output line even without debug: true, since a custom logger is not gated by that option', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const redact = vi.fn((text: string) => text.replace('secret-token', '[REDACTED]'));
    const { client } = createMockClient([jsonResponse({ token: 'secret-token' })]);
    // No `debug: true` here on purpose: with a custom `logger` supplied,
    // VernLLM calls `logger.debug()` regardless of `debug`, it's the
    // logger's own implementation that decides whether to emit.
    const llm = new VernLLM({ client, model: 'm', logger, redact });

    const result = await llm.call({ userContent: 'u', jsonMode: false });

    expect(result).toContain('secret-token'); // redact never touches the actual return value
    const debugCall = logger.debug.mock.calls.find((c) => String(c[0]).includes('output:'));
    expect(debugCall?.[0]).toContain('[REDACTED]');
    expect(debugCall?.[0]).not.toContain('secret-token');
  });

  it('leaves debug output untouched when redact is not configured', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { client } = createMockClient([jsonResponse({ token: 'secret-token' })]);
    const llm = new VernLLM({ client, model: 'm', logger });

    await llm.call({ userContent: 'u', jsonMode: false });

    const debugCall = logger.debug.mock.calls.find((c) => String(c[0]).includes('output:'));
    expect(debugCall?.[0]).toContain('secret-token');
  });

  it('applies redact to the error debug line on a failed call(), not just the success path', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const redact = vi.fn((text: string) => text.replace('secret-token', '[REDACTED]'));
    const { client } = createMockClient([new Error('provider rejected request: secret-token')]);
    const llm = new VernLLM({ client, model: 'm', maxRetries: 0, logger, redact });

    await expect(llm.call({ userContent: 'u' })).rejects.toThrow();

    const debugCall = logger.debug.mock.calls.find((c) => String(c[0]).includes('error:'));
    expect(debugCall?.[0]).toContain('[REDACTED]');
    expect(debugCall?.[0]).not.toContain('secret-token');
  });

  it('applies redact to the stream-open error debug line', async () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const redact = vi.fn((text: string) => text.replace('secret-token', '[REDACTED]'));
    const client = {
      chat: {
        completions: {
          create: vi.fn(async () => {
            throw new Error('not scripted');
          }),
          createStream: vi.fn(() => {
            throw new Error('stream open failed: secret-token');
          }),
        },
      },
    };
    const llm = new VernLLM({ client, model: 'm', maxRetries: 0, logger, redact });

    await expect(llm.call({ userContent: 'u', stream: true })).rejects.toThrow();

    const debugCall = logger.debug.mock.calls.find((c) =>
      String(c[0]).includes('stream-open error:'),
    );
    expect(debugCall?.[0]).toContain('[REDACTED]');
    expect(debugCall?.[0]).not.toContain('secret-token');
  });
});

describe('VernLLM: default logger resolution', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defaults to no debug output when debug is not set', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { client } = createMockClient([jsonResponse({ ok: true })]);
    const llm = new VernLLM({ client, model: 'm' }); // no logger, no debug
    await llm.call({ userContent: 'u' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('respects debug: true and logs via the default ConsoleLogger', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { client } = createMockClient([jsonResponse({ ok: true })]);
    const llm = new VernLLM({ client, model: 'm', debug: true }); // no custom logger
    await llm.call({ userContent: 'u' });
    expect(spy).toHaveBeenCalled();
  });

  it('produces no visible output from redact with the default logger and debug left off, since nothing is logged for it to redact', async () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const redact = vi.fn((text: string) => text.replace('secret-token', '[REDACTED]'));
    const { client } = createMockClient([jsonResponse({ token: 'secret-token' })]);
    const llm = new VernLLM({ client, model: 'm', redact }); // no logger, no debug
    await llm.call({ userContent: 'u' });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('createSafeLogger', () => {
  it('passes calls through to the wrapped logger', () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const safe = createSafeLogger(logger);

    safe.debug('d');
    safe.warn('w');
    safe.error('e', { detail: 1 });

    expect(logger.debug).toHaveBeenCalledWith('d');
    expect(logger.warn).toHaveBeenCalledWith('w');
    expect(logger.error).toHaveBeenCalledWith('e', { detail: 1 });
  });

  it('swallows a throwing debug() instead of propagating', () => {
    const logger = {
      debug: vi.fn(() => {
        throw new Error('boom');
      }),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const safe = createSafeLogger(logger);

    expect(() => safe.debug('d')).not.toThrow();
  });

  it('swallows a throwing warn() instead of propagating', () => {
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(() => {
        throw new Error('boom');
      }),
      error: vi.fn(),
    };
    const safe = createSafeLogger(logger);

    expect(() => safe.warn('w')).not.toThrow();
  });

  it('swallows a throwing error() instead of propagating', () => {
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(() => {
        throw new Error('boom');
      }),
    };
    const safe = createSafeLogger(logger);

    expect(() => safe.error('e')).not.toThrow();
  });

  it('keeps other methods working when one method throws', () => {
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(() => {
        throw new Error('boom');
      }),
      error: vi.fn(),
    };
    const safe = createSafeLogger(logger);

    safe.warn('w');
    safe.debug('d');
    safe.error('e');

    expect(logger.debug).toHaveBeenCalledWith('d');
    expect(logger.error).toHaveBeenCalledWith('e');
  });

  it('does not produce an unhandled rejection when an async logger method rejects', async () => {
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);

    const logger = {
      debug: vi.fn(),
      warn: vi.fn(async () => {
        throw new Error('async boom');
      }),
      error: vi.fn(),
    };
    const safe = createSafeLogger(logger);

    expect(() => safe.warn('w')).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('NoopLogger', () => {
  it('discards debug(), warn(), and error() without throwing', () => {
    const logger = new NoopLogger();

    expect(() => logger.debug('d')).not.toThrow();
    expect(() => logger.warn('w')).not.toThrow();
    expect(() => logger.error('e', { detail: 1 })).not.toThrow();
  });

  it('never writes to the console', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const logger = new NoopLogger();
    logger.debug('d');
    logger.warn('w');
    logger.error('e');

    expect(debugSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    vi.restoreAllMocks();
  });
});

describe("VernLLM: logger: 'silent' shorthand", () => {
  afterEach(() => vi.restoreAllMocks());

  it('produces no console output, even with debug: true', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { client } = createMockClient([new Error('boom'), jsonResponse({ ok: true })]);
    const llm = new VernLLM({
      client,
      model: 'm',
      maxRetries: 1,
      baseDelayMs: 0,
      debug: true,
      logger: 'silent',
    });

    await llm.call({ systemPrompt: 's', userContent: 'u' });

    expect(debugSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled(); // retry warning also silenced
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not require stubbing all three Logger methods, unlike a plain custom logger', () => {
    // The whole point of the shorthand: this must type-check and construct
    // without the caller providing { debug() {}, warn() {}, error() {} }.
    expect(
      () =>
        new VernLLM({
          client: { chat: { completions: { create: vi.fn() } } },
          model: 'm',
          logger: 'silent',
        }),
    ).not.toThrow();
  });
});

describe('logHookError', () => {
  it('logs with the shared "[VernLLM] <hook> failed" message shape', () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    logHookError(logger, 'onEvent', new Error('boom'));

    expect(logger.error).toHaveBeenCalledWith(
      '[VernLLM] onEvent failed',
      expect.objectContaining({ message: 'boom' }),
    );
  });

  it('includes the stack trace when the thrown value is an Error', () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const error = new Error('boom');

    logHookError(logger, 'onUsage', error);

    expect(logger.error).toHaveBeenCalledWith('[VernLLM] onUsage failed', {
      message: 'boom',
      stack: error.stack,
    });
  });

  it('falls back to message "unknown" and an undefined stack for a non-Error throw', () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    logHookError(logger, 'onUsageFailure', 'a plain string throw');

    expect(logger.error).toHaveBeenCalledWith('[VernLLM] onUsageFailure failed', {
      message: 'unknown',
      stack: undefined,
    });
  });

  it('interpolates an arbitrary hook name into the message, e.g. a labeled middleware hook', () => {
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

    logHookError(logger, 'middleware "auth".onEvent', new Error('mw boom'));

    expect(logger.error).toHaveBeenCalledWith(
      '[VernLLM] middleware "auth".onEvent failed',
      expect.objectContaining({ message: 'mw boom' }),
    );
  });
});
