import { describe, it, expect, vi } from 'vitest';

import {
  fromAnthropic,
  fromOpenAICompatible,
  parseSseStream,
  SSE_PING,
  type AnthropicClient,
  type GeminiClient,
} from '../../src/adapters/index.js';
import * as adapters from '../../src/adapters/index.js';
import {
  NormalizedCacheAdapter,
  TieredCacheAdapter,
  isLLMError,
  hasIssues,
  isFallbackExhaustedError,
  FallbackExhaustedError,
  LLMError,
  createMiddleware,
  createStateKey,
  createMiddlewareStateBag,
  stateEntry,
  type MiddlewareStateEntry,
  type LLMClient,
  type JsonSchemaSpec,
  type RetryAttempt,
  type VernLLMMiddleware,
  type MiddlewareContext,
  type MiddlewareCapabilities,
  type MiddlewareStateBag,
  type WireCallRequest,
  type WireCallRequestPatch,
  type CallResult,
  type CreateMiddlewareOptions,
  type CircuitBreakerAdapter,
  type CircuitBreakerCallContext,
} from '../../src/index.js';
import * as root from '../../src/index.js';

describe('package entrypoint exports', () => {
  it('keeps adapters off the root entry', () => {
    const adapterNames = Object.keys(root).filter(
      (name) => /^from[A-Z0-9]/.test(name) || name === 'parseSseStream' || name === 'SSE_PING',
    );
    expect(adapterNames).toEqual([]);
  });

  it('keeps the adapters entry to the factories and the SSE helpers', () => {
    const names = Object.keys(adapters).filter(
      (name) => !/^from[A-Z0-9]/.test(name) && name !== 'parseSseStream' && name !== 'SSE_PING',
    );
    expect(names).toEqual([]);
  });

  it('exports adapters from the adapters entry at runtime', () => {
    expect(fromAnthropic).toBeDefined();
    expect(fromOpenAICompatible).toBeDefined();
  });

  it('exports cache adapters at runtime', () => {
    expect(NormalizedCacheAdapter).toBeDefined();
    expect(TieredCacheAdapter).toBeDefined();
  });

  it('exports parseSseStream and SSE_PING from the adapters entry, not just internal/sse.js', () => {
    expect(parseSseStream).toBeDefined();
    expect(typeof parseSseStream).toBe('function');
    expect(SSE_PING).toBeDefined();
    expect(typeof SSE_PING).toBe('symbol');
  });

  it('exports isLLMError and hasIssues as runtime functions from the package root', () => {
    expect(typeof isLLMError).toBe('function');
    expect(typeof hasIssues).toBe('function');

    expect(isLLMError(new LLMError('boom', 'unknown'))).toBe(true);
    expect(isLLMError(new Error('plain error'))).toBe(false);
    expect(isLLMError('not an error')).toBe(false);
    expect(isLLMError(undefined)).toBe(false);

    const withIssues = new LLMError('dup', 'invalid_params', {
      code: 'duplicate_tool_names',
      issues: { names: ['a'] },
    });
    const withoutIssues = new LLMError('unrelated', 'invalid_params', {
      code: 'unsupported_capability',
    });

    expect(hasIssues(withIssues, 'duplicate_tool_names')).toBe(true);
    expect(hasIssues(withIssues, 'unsupported_capability')).toBe(false);
    expect(hasIssues(withoutIssues, 'duplicate_tool_names')).toBe(false);
  });

  it('exports isFallbackExhaustedError as a runtime function from the package root', () => {
    expect(typeof isFallbackExhaustedError).toBe('function');

    const exhausted = new FallbackExhaustedError([
      { index: -1, provider: 'primary', model: 'm', error: new LLMError('down', 'api') },
      { index: 0, provider: 'fallback-1', model: 'm2', error: new LLMError('down', 'api') },
    ]);

    expect(isFallbackExhaustedError(exhausted)).toBe(true);
    expect(isFallbackExhaustedError(new LLMError('down', 'api'))).toBe(false);
  });

  it('exports public client and schema types', () => {
    const assertClient = (_client: LLMClient) => _client;
    const assertAnthropicClient = (_client: AnthropicClient) => _client;
    const assertGeminiClient = (_client: GeminiClient) => _client;
    const assertSchema = (_schema: JsonSchemaSpec) => _schema;
    const assertRetryAttempt = (_attempt: RetryAttempt) => _attempt;

    expect(assertClient).toBeDefined();
    expect(assertAnthropicClient).toBeDefined();
    expect(assertGeminiClient).toBeDefined();
    expect(assertSchema).toBeDefined();
    expect(assertRetryAttempt).toBeDefined();
  });

  it('exports createMiddleware, createStateKey, and createMiddlewareStateBag as runtime functions from the package root', () => {
    expect(typeof createMiddleware).toBe('function');
    expect(typeof createStateKey).toBe('function');
    expect(typeof createMiddlewareStateBag).toBe('function');

    const key = createStateKey<string>('test.key');
    const bag = createMiddlewareStateBag();
    bag.set(key, 'value');
    expect(bag.get(key)).toBe('value');

    expect(typeof stateEntry).toBe('function');

    const entry: MiddlewareStateEntry = stateEntry(key, 'seeded');
    expect(createMiddlewareStateBag([entry]).get(key)).toBe('seeded');

    const middleware = createMiddleware({ name: 'test', onError: () => {} });
    expect(middleware.name).toBe('test');
    expect(typeof middleware.wrap).toBe('function');
  });

  it('exports the middleware type surface from the package root', () => {
    const assertMiddleware = (_m: VernLLMMiddleware) => _m;
    const assertContext = (_ctx: MiddlewareContext) => _ctx;
    const assertCapabilities = (_c: MiddlewareCapabilities) => _c;
    const assertStateBag = (_b: MiddlewareStateBag) => _b;
    const assertRequest = (_r: WireCallRequest) => _r;
    const assertPatch = (_p: WireCallRequestPatch) => _p;
    const assertResult = (_r: CallResult) => _r;
    const assertCreateOptions = (_o: CreateMiddlewareOptions) => _o;
    const assertBreakerAdapter = (_a: CircuitBreakerAdapter) => _a;
    const assertBreakerContext = (_c: CircuitBreakerCallContext) => _c;

    expect(assertMiddleware).toBeDefined();
    expect(assertContext).toBeDefined();
    expect(assertCapabilities).toBeDefined();
    expect(assertStateBag).toBeDefined();
    expect(assertRequest).toBeDefined();
    expect(assertPatch).toBeDefined();
    expect(assertResult).toBeDefined();
    expect(assertCreateOptions).toBeDefined();
    expect(assertBreakerAdapter).toBeDefined();
    expect(assertBreakerContext).toBeDefined();
  });
});

describe('captureTokenizerKey', () => {
  it('is one key however many copies of the package are loaded', async () => {
    const first = (await import('../../src/index.js')).captureTokenizerKey;
    vi.resetModules();
    const second = (await import('../../src/index.js')).captureTokenizerKey;

    expect(second).toBe(first);
    expect(first.debugName).toBe('captureTokenizer');
  });
});

describe('cacheScopeKey', () => {
  it('is one key however many copies of the package are loaded', async () => {
    const first = (await import('../../src/index.js')).cacheScopeKey;
    vi.resetModules();
    const second = (await import('../../src/index.js')).cacheScopeKey;

    expect(second).toBe(first);
    expect(first.debugName).toBe('cacheScope');
  });

  it('is combined by a bag from either copy', async () => {
    const first = await import('../../src/index.js');
    vi.resetModules();
    const second = await import('../../src/index.js');

    for (const [bags, keys] of [
      [first, second],
      [second, first],
    ] as const) {
      const bag = bags.createMiddlewareStateBag();
      bag.set(keys.cacheScopeKey, () => ({ join: '', store: false }));
      bag.set(keys.cacheScopeKey, () => ({ join: '', store: true }));

      expect(bag.get(bags.cacheScopeKey)!()).toEqual({ join: '', store: false });
    }
  });
});
