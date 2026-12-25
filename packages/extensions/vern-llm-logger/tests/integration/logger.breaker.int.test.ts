import { InMemoryCacheAdapter, VernLLM } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import {
  loggerMiddleware,
  memorySink,
  type BreakerEntry,
  type CallLogRecord,
} from '../../src/index.js';
import { createMockClient, FakeApiError, sleep, textResponse } from '../helpers.js';

function setup(level?: 'debug' | 'info' | 'warn' | 'error') {
  const sink = memorySink();
  const llm = new VernLLM({
    client: createMockClient([new Error('down'), textResponse('ok')]).client,
    model: 'gpt-4o',
    maxRetries: 0,
    logger: 'silent',
    circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
    middleware: [loggerMiddleware({ sink, logger: 'silent', ...(level ? { level } : {}) })],
  });
  return { llm, sink };
}

describe('circuit breaker changes', () => {
  it('writes a breaker entry for a change outside any call, at warn when it opens', () => {
    const { llm, sink } = setup();

    llm.openCircuit();
    llm.closeCircuit();

    expect(sink.entries).toEqual([
      {
        level: 'warn',
        entry: expect.objectContaining({ kind: 'breaker', v: 1, provider: 'primary', to: 'open' }),
      },
      {
        level: 'info',
        entry: expect.objectContaining({ kind: 'breaker', from: 'open', to: 'closed' }),
      },
    ]);
    expect((sink.entries[0]!.entry as BreakerEntry).consecutiveFailures).toEqual(
      expect.any(Number),
    );
  });

  it('keeps a change caused by a call on that call, with no separate entry', async () => {
    const { llm, sink } = setup();

    await llm.call({ userContent: 'hi', jsonMode: false }).catch(() => {});

    const kinds = sink.entries.map(({ entry }) => entry.kind);
    expect(kinds).toEqual(['call']);
    expect((sink.entries[0]!.entry as CallLogRecord).breaker).toEqual([
      expect.objectContaining({ from: 'closed', to: 'open' }),
    ]);
  });

  it('applies the level filter to breaker entries', () => {
    const { llm, sink } = setup('warn');

    llm.openCircuit();
    llm.closeCircuit();

    expect(sink.entries.map(({ level }) => level)).toEqual(['warn']);
  });

  it('keeps the record that shows the breaker opening, even inside a burst of that error', async () => {
    const sink = memorySink();
    const logger = loggerMiddleware({ sink, logger: 'silent', sample: { success: 0 } });
    const llm = new VernLLM({
      client: createMockClient([new FakeApiError('down', 503)]).client,
      model: 'gpt-4o',
      maxRetries: 0,
      logger: 'silent',
      circuitBreaker: { threshold: 3, cooldownMs: 60_000 },
      middleware: [logger],
    });

    for (let i = 0; i < 5; i++) await llm.call({ userContent: 'hi' }).catch(() => {});
    logger.dispose();

    const calls = sink.entries.flatMap(({ entry }) => (entry.kind === 'call' ? [entry] : []));
    expect(calls.flatMap((record) => record.breaker ?? [])).toEqual([
      expect.objectContaining({ from: 'closed', to: 'open' }),
    ]);
    // The group still counts every error, the one written for the breaker included.
    expect(sink.entries.map(({ entry }) => entry)).toContainEqual(
      expect.objectContaining({ kind: 'error_group', code: 'server_error', count: 3 }),
    );
  });

  it('writes a breaker entry for a change that lands after its call was already recorded', async () => {
    const sink = memorySink();
    let fail!: (error: Error) => void;
    const provider = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    const llm = new VernLLM({
      client: createMockClient([() => provider]).client,
      model: 'gpt-4o',
      maxRetries: 0,
      logger: 'silent',
      cache: new InMemoryCacheAdapter(),
      circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
      middleware: [loggerMiddleware({ sink, logger: 'silent' })],
    });
    const controller = new AbortController();
    const params = { cacheKey: 'k', ttl: 1000 };
    const call = { userContent: 'hi', jsonMode: false as const };

    const leader = llm
      .cachedCall({ ...params, call: { ...call, signal: controller.signal } })
      .catch(() => {});
    await sleep(5);
    const joiner = llm.cachedCall({ ...params, call }).catch(() => {});
    await sleep(5);
    controller.abort();
    await leader;
    fail(new FakeApiError('down', 503));
    await joiner;

    expect(sink.entries.map(({ entry }) => entry)).toContainEqual(
      expect.objectContaining({ kind: 'breaker', from: 'closed', to: 'open' }),
    );
  });
});
