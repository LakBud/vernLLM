import {
  cacheScopeKey,
  isLLMError,
  TieredCacheAdapter,
  type LLMClient,
  type StreamCallResult,
  type VernLLMMiddleware,
} from 'vern-llm';
import { describe, expect, it } from 'vitest';

import {
  guardMiddleware,
  keywords,
  patterns,
  type Check,
  type Detector,
  type GuardResult,
} from '../../src/index.js';
import { harness, lastUserText, serverError, textResponse, type CreateParams } from '../helpers.js';

const tokenOf = (text: string) => /x[0-9a-f]{6}@redacted\.invalid/.exec(text)?.[0];

/** A cache adapter over a Map that can be shared by two clients. */
function memoryCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    adapter: {
      get: async (key: string) =>
        store.has(key) ? { hit: true, value: store.get(key) } : { hit: false, value: null },
      set: async (key: string, value: unknown) => void store.set(key, value),
    },
  };
}

const cached = (userContent: string, cacheKey = 'k') => ({
  call: { userContent, jsonMode: false as const },
  cacheKey,
  ttl: 60_000,
});

function results(events: { name: string; data: unknown }[]): GuardResult[] {
  return events.filter((event) => event.name === 'guard.result').map((e) => e.data as GuardResult);
}

describe('a call answered from the cache', () => {
  it('is checked again, so a stricter policy applies to a stored answer', async () => {
    const { adapter } = memoryCache();
    const forbid: Check = {
      id: 'leak',
      detect: keywords(['hunter2']),
      action: 'block',
      on: 'output',
    };
    const lax = harness({ checks: [] }, { cache: adapter }, { primary: () => 'password hunter2' });
    const strict = harness({ checks: [forbid] }, { cache: adapter });

    await expect(lax.llm.cachedCall(cached('hi'))).resolves.toBe('password hunter2');
    const error = await strict.llm.cachedCall(cached('hi')).catch((e: unknown) => e);

    expect(strict.primary.calls).toHaveLength(0);
    expect(isLLMError(error) && error.code).toBe('content_blocked');
  });

  it('holds the answer with tokens, never the value the caller sent', async () => {
    const { adapter, store } = memoryCache();
    const { llm } = harness(
      { checks: [{ id: 'pii', detect: patterns(['email']), action: 'redact' }] },
      { cache: adapter },
      { primary: (params) => `write to ${tokenOf(lastUserText(params))}` },
    );

    const answer = await llm.cachedCall(cached('jane@acme.com'));

    expect(answer).toBe('write to jane@acme.com');
    expect(JSON.stringify([...store.values()])).not.toContain('jane@acme.com');
    expect(tokenOf(JSON.stringify([...store.values()]))).toBeDefined();
  });

  it('cannot hand a caller a value it never sent', async () => {
    const { adapter } = memoryCache();
    const { llm } = harness(
      { checks: [{ id: 'pii', detect: patterns(['email']), action: 'redact' }] },
      { cache: adapter },
      { primary: (params) => `write to ${tokenOf(lastUserText(params))}` },
    );

    await llm.cachedCall(cached('jane@acme.com'));
    // The same key, so the stored answer is served, with a token this caller has no value for.
    const second = await llm.cachedCall(cached('bob@other.com'));

    expect(second).not.toContain('jane@acme.com');
    expect(second).not.toContain('bob@other.com');
    expect(tokenOf(second)).toBeDefined();
  });

  it('reports one guard.result for each call', async () => {
    const { adapter } = memoryCache();
    const { llm, events } = harness({ checks: [] }, { cache: adapter });

    await llm.cachedCall(cached('hi'));
    await llm.cachedCall(cached('hi'));

    expect(results(events)).toHaveLength(2);
  });
});

const emails = patterns(['email']);
const block: Check = { id: 'secret', detect: keywords(['hunter2']), action: 'block' };
const pii = (over: Partial<Check> = {}): Check => ({
  id: 'pii',
  detect: emails,
  action: 'redact',
  redactFor: () => false,
  ...over,
});
const echo = (params: CreateParams) => `got ${lastUserText(params)}`;
const down: Detector = () => {
  throw new Error('down');
};

/** Reads the call, so it is asked about a text again, and says something else about an email then. */
function changing(says: (boolean | 'throws')[]): Detector {
  let asked = 0;
  const detect: Detector = (segments) =>
    segments.flatMap(({ text }, segment) => {
      const said = text.includes('jane') && says[asked++];
      if (said === 'throws') throw new Error('down');
      return said ? [{ segment, start: 5, end: 18 }] : [];
    });
  return Object.assign(detect, { callView: true as const });
}

/** A mask that works for the request's scan and throws for an attempt's. */
function failsLater(): Partial<Parameters<typeof harness>[0]> {
  let calls = 0;
  return {
    onError: 'open',
    mask: () => {
      if (++calls > 1) throw new Error('down');
      return '[X]';
    },
  };
}

async function read(result: unknown): Promise<unknown> {
  if (typeof result === 'string') return result;
  const stream = result as StreamCallResult<string>;
  for await (const _chunk of stream.chunks);
  return stream.finalResult;
}

/** A client that answers by echoing, only once `open` is called, so calls can overlap. */
function gated() {
  const calls: CreateParams[] = [];
  let open!: () => void;
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  const client: LLMClient = {
    chat: {
      completions: {
        create: async (params) => {
          calls.push(params);
          await held;
          return textResponse(echo(params));
        },
        createStream: (params) => {
          calls.push(params);
          return (async function* () {
            await held;
            yield { type: 'text-delta' as const, delta: echo(params) };
          })();
        },
      },
    },
  };
  return { client, calls, open };
}

/** Runs the first call twice, from outside the guard. */
function rerunFirst(): VernLLMMiddleware {
  let calls = 0;
  return {
    name: 'rerun',
    position: -200,
    reruns: true,
    wrap: async (_request, next) => {
      const result = await next();
      if (++calls > 1) return result;
      await read(result.value);
      return next.again!();
    },
  };
}

/** Starts every call, then lets the provider answer. */
async function together(
  checks: Check[],
  texts: string[],
  stream: boolean,
  extra: Partial<Parameters<typeof harness>[0]> = {},
) {
  const { client, calls, open } = gated();
  const { llm } = harness({ checks, ...extra }, { client });
  const answers = texts.map(async (userContent) => {
    const call = { userContent, jsonMode: false as const, stream };
    return read(await llm.cachedCall({ cacheKey: 'k', ttl: 60_000, call }));
  });
  await new Promise((resolve) => setImmediate(resolve));
  open();
  return { answers: await Promise.all(answers), sent: calls.length };
}

/** Makes two calls under one key, and returns what the second was answered. */
async function twice(
  checks: Check[],
  stream: boolean,
  options: { guard?: Partial<Parameters<typeof harness>[0]>; extra?: VernLLMMiddleware[] } = {},
) {
  const { adapter, store } = memoryCache();
  const client: LLMClient = {
    chat: {
      completions: {
        create: async (params) => textResponse(echo(params)),
        createStream: (params) =>
          (async function* () {
            yield { type: 'text-delta' as const, delta: echo(params) };
          })(),
      },
    },
  };
  const { llm } = harness(
    { checks, ...options.guard },
    { cache: adapter, client, middleware: options.extra },
  );
  const ask = async (userContent: string) => {
    const call = { userContent, jsonMode: false as const, stream };
    return read(await llm.cachedCall({ cacheKey: 'k', ttl: 60_000, call }));
  };
  const first = await ask('mail jane@acme.com');
  const second = await ask('hello');
  return { first, second, stored: JSON.stringify([...store.values()]) };
}

describe.each([false, true])('a target that is given the real value (stream: %s)', (stream) => {
  it('has its answer kept out of the cache', async () => {
    const { first, second, stored } = await twice([pii()], stream);

    expect(first).toBe('got mail jane@acme.com');
    expect(second).toBe('got hello');
    expect(stored).not.toContain('jane@acme.com');
  });

  it.each([
    ['a detector of a redact check', () => [pii({ detect: down, onError: 'open' })], () => ({})],
    ['a detector of a block check', () => [pii(), { ...block, detect: down }], () => ({})],
    ['the guard', () => [pii({ redactFor: undefined, detect: down })], () => ({ onError: 'open' })],
    ['an attempt', () => [pii({ redactFor: undefined, restore: false })], failsLater],
  ])('keeps the answer out when %s fails open', async (_name, checks, guard) => {
    const options = guard() as Partial<Parameters<typeof harness>[0]>;
    const list = checks().map((check) =>
      check.detect === down && check.id === 'secret'
        ? { ...check, onError: 'open' as const }
        : check,
    );
    const { second, stored } = await twice(list, stream, { guard: options });

    expect(second).toBe('got hello');
    expect(stored).not.toContain('jane@acme.com');
  });

  it('shares a running call only with callers that sent the same values', async () => {
    const { answers, sent } = await together(
      [pii()],
      [
        'mail jane@acme.com',
        'write jane@acme.com',
        'mail bob@other.com',
        'hello',
        'mail jane@acme.com and bob@other.com',
      ],
      stream,
    );

    expect(answers).toEqual([
      'got mail jane@acme.com',
      'got mail jane@acme.com',
      'got mail bob@other.com',
      'got hello',
      'got mail jane@acme.com and bob@other.com',
    ]);
    expect(sent).toBe(4);
  });

  it.each([
    [
      'a detector',
      () => [pii({ redactFor: undefined, detect: down, onError: 'open' })],
      () => ({}),
    ],
    ['an attempt', () => [pii({ redactFor: undefined, restore: false })], failsLater],
  ])('does not give a value away when %s fails open mid call', async (_name, checks, guard) => {
    const options = guard() as Partial<Parameters<typeof harness>[0]>;
    const { answers } = await together(checks(), ['mail jane@acme.com', 'hello'], stream, options);

    expect(answers[1]).toBe('got hello');
  });

  it("asks a check's `when` once per call, so an attempt cannot skip what was found", async () => {
    const asked: boolean[] = [];
    // Yes the first time, no from then on.
    const when = () => asked.push(asked.length === 0) === 1;
    const { first, second, stored } = await twice([pii({ redactFor: undefined, when })], stream);

    expect(first).toBe('got mail jane@acme.com');
    expect(second).not.toContain('jane@acme.com');
    expect(stored).not.toContain('jane@acme.com');
    // One for each of the two calls.
    expect(asked).toHaveLength(2);
  });

  it("keeps the answer of a check's `when` for a rerun by another middleware", async () => {
    let asked = 0;
    const when = () => ++asked === 1;
    const { first, second, stored } = await twice([pii({ redactFor: undefined, when })], stream, {
      extra: [rerunFirst()],
    });

    expect(first).toBe('got mail jane@acme.com');
    expect(second).not.toContain('jane@acme.com');
    expect(stored).not.toContain('jane@acme.com');
    // One for each of the two calls.
    expect(asked).toBe(2);
  });

  it.each<[string, Partial<Check>, (boolean | 'throws')[]]>([
    ['fails open', { onError: 'open' }, [false, 'throws']],
    ['finds a value it lets through', { redactFor: () => false }, [false, true]],
    ['misses what it had found', {}, [true, false]],
  ])(
    'gives nothing away when a detector that reads the call later %s',
    async (_name, over, says) => {
      const checks = () => [pii({ redactFor: undefined, ...over, detect: changing(says) })];
      const texts = ['mail jane@acme.com', 'hello', 'hello'];
      const { answers, sent } = await together(checks(), texts, stream);
      const { second, stored } = await twice(checks(), stream);

      expect(answers).toEqual(['got mail jane@acme.com', 'got hello', 'got hello']);
      // Equal requests still share.
      expect(sent).toBe(2);
      expect(second).toBe('got hello');
      expect(stored).not.toContain('jane@acme.com');
    },
  );

  it('is kept out when only the rerun misses what the first run found', async () => {
    const checks = [pii({ redactFor: undefined, detect: changing([true, true, false, false]) })];
    const { first, second, stored } = await twice(checks, stream, { extra: [rerunFirst()] });

    expect(first).toBe('got mail jane@acme.com');
    // The first run's answer, which holds a token, may be stored.
    expect(second).not.toContain('jane@acme.com');
    expect(stored).not.toContain('jane@acme.com');
  });

  it('is kept out when a rerun without a memo misses what the first run found', async () => {
    const { callView: _, ...plain } = { detect: changing([true, false]), callView: true };
    const detect: Detector = (segments, signal) => plain.detect(segments, signal);
    const { second, stored } = await twice([pii({ redactFor: undefined, detect })], stream, {
      guard: { memo: false },
      extra: [rerunFirst()],
    });

    expect(second).not.toContain('jane@acme.com');
    expect(stored).not.toContain('jane@acme.com');
  });

  it('is kept out when a rerun was sent before the first run found the value', async () => {
    const { client, calls, open } = gated();
    const written: unknown[] = [];
    let asked = 0;
    // The first run's scan ends once the rerun, which found nothing, is with the provider.
    const detect: Detector = async (segments) => {
      if (asked++ > 0) return [];
      while (calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      return segments.map((_segment, segment) => ({ segment, start: 5, end: 18 }));
    };
    const parallel: VernLLMMiddleware = {
      name: 'parallel',
      position: -200,
      reruns: true,
      wrap: async (_request, next) => {
        const first = next();
        const again = await next.again!();
        await read((await first).value);
        return again;
      },
    };
    const { llm } = harness(
      { checks: [pii({ redactFor: undefined, detect })], memo: false },
      {
        client,
        cache: {
          get: async () => ({ hit: false, value: null }),
          set: async (_key, value) => void written.push(value),
        },
        middleware: [parallel],
      },
    );
    const call = { userContent: 'mail jane@acme.com', jsonMode: false as const, stream };
    const answer = llm.cachedCall({ cacheKey: 'k', ttl: 60_000, call }).then(read);
    while (calls.length < 2) await new Promise((resolve) => setImmediate(resolve));
    open();

    await expect(answer).resolves.toBe('got mail jane@acme.com');
    expect(JSON.stringify(written)).not.toContain('jane@acme.com');
  });

  it.each([
    ["the first run's request", 0],
    ["the first run's attempt", 3],
  ])('is kept out when a rerun answers while %s is still scanned', async (_name, slow) => {
    let answered!: () => void;
    const rerunAnswered = new Promise<void>((resolve) => {
      answered = resolve;
    });
    let asked = 0;
    // Only the slow scan finds the value, once the rerun's answer has been handed over.
    const detect: Detector = Object.assign(
      async (segments: Parameters<Detector>[0]) => {
        if (asked++ !== slow) return [];
        await rerunAnswered;
        return segments.map((_segment, segment) => ({ segment, start: 5, end: 18 }));
      },
      { callView: true as const },
    );
    const racing: VernLLMMiddleware = {
      name: 'racing',
      position: -200,
      reruns: true,
      wrap: async (_request, next) => {
        const first = next();
        await read((await next.again!()).value);
        await new Promise((resolve) => setImmediate(resolve));
        answered();
        return first;
      },
    };
    const written: unknown[] = [];
    const { client, open } = gated();
    open();
    const { llm } = harness(
      { checks: [pii({ redactFor: undefined, detect })] },
      {
        client,
        cache: {
          get: async () => ({ hit: false, value: null }),
          set: async (_key, value) => void written.push(value),
        },
        middleware: [racing],
      },
    );
    const call = { userContent: 'mail jane@acme.com', jsonMode: false as const, stream };
    const answer = await read(await llm.cachedCall({ cacheKey: 'k', ttl: 60_000, call }));

    expect(answer).toBe('got mail jane@acme.com');
    // Nor is the first run's own, which holds a token: one run may have sent the value.
    expect(written).toEqual([]);
  });

  it("does not ask a check's `when` again after it threw", async () => {
    let asked = 0;
    const when = () => {
      asked++;
      throw new Error('down');
    };
    const { second, stored } = await twice([pii({ when, onError: 'open' })], stream);

    expect(second).toBe('got hello');
    expect(stored).not.toContain('jane@acme.com');
    // One for each of the two calls.
    expect(asked).toBe(2);
  });

  it('leaves a check out of the whole call when its `when` said no first', async () => {
    const seen: string[] = [];
    let asked = 0;
    const checks = [
      pii({
        redactFor: undefined,
        onError: 'open',
        when: () => ++asked > 1,
        detect: (texts) => {
          seen.push(...texts.map(String));
          throw new Error('down');
        },
      }),
    ];
    const { answers } = await together(checks, ['hello'], stream);

    expect(answers).toEqual(['got hello']);
    expect(asked).toBe(1);
    expect(seen).toEqual([]);
  });

  it('still shares between callers with no guarded value', async () => {
    const { sent } = await together([pii()], ['hello', 'hi'], stream);

    expect(sent).toBe(1);
  });

  it('changes nothing about sharing without `redactFor`', async () => {
    const { sent } = await together(
      [pii({ redactFor: undefined })],
      ['mail jane@acme.com', 'mail bob@other.com'],
      stream,
    );

    expect(sent).toBe(1);
  });

  it.each([
    ['says yes', () => true],
    [
      'throws',
      () => {
        throw new Error('down');
      },
    ],
  ])('stores the answer when `redactFor` %s', async (_name, redactFor) => {
    const { stored } = await twice([pii({ redactFor })], stream);

    expect(stored).toContain('redacted.invalid');
    expect(stored).not.toContain('jane@acme.com');
  });

  it('is kept out whichever of two guards let the value through', async () => {
    const other = guardMiddleware({ version: '2', logger: 'silent', checks: [] });
    // Two guards need their own refs and names.
    const second = { ...other, name: 'guard-2', ref: undefined, position: -140 };
    const { second: answer, stored } = await twice([pii()], stream, { extra: [second] });

    expect(answer).toBe('got hello');
    expect(stored).not.toContain('jane@acme.com');
  });

  it.each(['b', 'primary'])('is kept out after a fallback or a rerun to %s', async (trusted) => {
    const { adapter, store } = memoryCache();
    const rerun: VernLLMMiddleware = {
      name: 'rerun',
      reruns: true,
      wrap: async (_request, next) => {
        const first = await next();
        await read(first.value);
        return trusted === 'b' ? first : next.again!();
      },
    };
    let runs = 0;
    const client: LLMClient = {
      chat: {
        completions: {
          create: async (params) => {
            if (trusted === 'b') throw serverError();
            return textResponse(echo(params));
          },
          createStream: (params) => {
            if (trusted === 'b') throw serverError();
            return (async function* () {
              yield { type: 'text-delta' as const, delta: echo(params) };
            })();
          },
        },
      },
    };
    const b = {
      chat: {
        completions: {
          create: async (params: CreateParams) => textResponse(echo(params)),
          createStream: (params: CreateParams) =>
            (async function* () {
              yield { type: 'text-delta' as const, delta: echo(params) };
            })(),
        },
      },
    };
    const redactFor = () => (trusted === 'b' ? undefined : ++runs === 1);
    const { llm } = harness(
      {
        checks: [
          pii({
            redactFor:
              trusted === 'b'
                ? (ctx) => ctx.requestedProvider !== 'b'
                : (redactFor as () => boolean),
          }),
        ],
      },
      {
        cache: adapter,
        client,
        fallback: [{ client: b, model: 'm', name: 'b' }],
        middleware: [rerun],
      },
    );
    const call = { userContent: 'mail jane@acme.com', jsonMode: false as const, stream };

    await expect(read(await llm.cachedCall({ cacheKey: 'k', ttl: 60_000, call }))).resolves.toBe(
      'got mail jane@acme.com',
    );

    // Only the first run, which was given a token, may be stored.
    expect(JSON.stringify([...store.values()])).not.toContain('jane@acme.com');
    expect(store.size).toBe(trusted === 'b' ? 0 : 1);
  });

  it('lets a caller with a guarded value read a stored answer that holds none', async () => {
    const { adapter } = memoryCache();
    const { llm, primary } = harness(
      { checks: [pii()] },
      { cache: adapter },
      { primary: () => 'fine' },
    );

    await llm.cachedCall(cached('hello'));

    await expect(llm.cachedCall(cached('mail jane@acme.com'))).resolves.toBe('fine');
    expect(primary.calls).toHaveLength(1);
  });
});

describe('a caller that takes over a running call', () => {
  it('still answers the others that sent the same value', async () => {
    const { client, calls, open } = gated();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reservations = 0;
    const { llm } = harness({ checks: [pii()] }, { client });
    const controller = new AbortController();
    const params = {
      ...cached('mail jane@acme.com'),
      reserveUsage: async () => {
        if (++reservations === 1) await slow;
      },
    };

    const leader = llm
      .cachedCall({ ...params, signal: controller.signal })
      .catch((e: unknown) => e);
    const follower = llm.cachedCall(params);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));
    release();
    open();

    expect(isLLMError(await leader)).toBe(true);
    await expect(follower).resolves.toBe('got mail jane@acme.com');
    expect(calls).toHaveLength(1);
  });
});

describe('a check that runs alongside the call', () => {
  const alongside = (detect: Detector): Check => ({ ...block, detect, parallel: true });

  it('stores the answer as before, however late the check answers', async () => {
    const { stored } = await twice(
      [alongside(() => new Promise<[]>((resolve) => setTimeout(resolve, 30, [])))],
      false,
    );

    expect(stored).toContain('got mail');
  });

  it('leaves sharing as before', async () => {
    const { sent } = await together([alongside(async () => [])], ['hello', 'hi'], false);

    expect(sent).toBe(1);
  });
});

describe('a check that cannot keep a value in', () => {
  it.each<[string, Check]>([
    ['audits', { ...block, mode: 'audit', onError: 'open' }],
    ['only labels', { id: 'tag', detect: emails, action: 'label', onError: 'open' }],
    ['only reads the answer', { ...block, on: 'output', onError: 'open' }],
    ['runs alongside the call', { ...block, parallel: true, onError: 'open' }],
    ['audits with `redactFor`', pii({ id: 'audit', mode: 'audit' })],
  ])('does not narrow sharing when it %s', async (_name, check) => {
    const { sent } = await together(
      [pii({ redactFor: undefined }), check],
      ['mail jane@acme.com', 'mail bob@other.com'],
      false,
    );

    expect(sent).toBe(1);
  });
});

describe('a scope that another middleware set first', () => {
  it.each<[string, unknown]>([
    ['is not a function', 'x'],
    [
      'throws',
      () => {
        throw new Error('down');
      },
    ],
    ['returns nothing', () => undefined],
    ['has a `store` that is no boolean', () => ({ join: '', store: 'false' })],
    ['has a `join` that is no string', () => ({ join: 5, store: true })],
  ])('keeps the answer out when it %s', async (_name, scope) => {
    const outer: VernLLMMiddleware = {
      name: 'outer',
      position: -200,
      wrap: (_request, next, ctx) => {
        ctx.state.set(cacheScopeKey, scope as () => { join: string; store: boolean });
        return next();
      },
    };
    const { stored } = await twice([], false, { extra: [outer] });

    expect(stored).toBe('[]');
  });
});

describe.each([-200, 0])('a middleware at position %i that allows everything', (position) => {
  const allows: VernLLMMiddleware = {
    name: 'allows',
    position,
    wrap: (_request, next, ctx) => {
      ctx.state.set(cacheScopeKey, () => ({ join: '', store: true }));
      return next();
    },
  };

  it('does not get a raw answer stored', async () => {
    const { second, stored } = await twice([pii()], false, { extra: [allows] });

    expect(second).toBe('got hello');
    expect(stored).not.toContain('jane@acme.com');
  });

  it('does not get a raw answer shared', async () => {
    const { client, calls, open } = gated();
    const { llm } = harness({ checks: [pii()] }, { client, middleware: [allows] });
    const both = ['mail jane@acme.com', 'hello'].map((text) => llm.cachedCall(cached(text)));
    await new Promise((resolve) => setImmediate(resolve));
    open();

    await expect(Promise.all(both)).resolves.toEqual(['got mail jane@acme.com', 'got hello']);
    expect(calls).toHaveLength(2);
  });
});

describe('a tool call answered to a target that was given the real value', () => {
  const tools = [{ name: 'mail', description: 'Sends mail', parameters: { type: 'object' } }];
  const toolCall = (to: string) => ({
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id: '1',
              type: 'function' as const,
              function: { name: 'mail', arguments: JSON.stringify({ to }) },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });

  it.each([
    ['not replayed to another caller', () => false, 2],
    ['replayed with tokens when the target got a token', () => true, 1],
  ])('is %s', async (_name, redactFor, calls) => {
    const { adapter, store } = memoryCache();
    const { llm, primary } = harness(
      { checks: [pii({ redactFor })] },
      { cache: adapter },
      { primary: (params) => toolCall(lastUserText(params).split(' ').at(-1)!) },
    );
    const ask = (userContent: string) =>
      llm.cachedCall({ cacheKey: 'k', ttl: 60_000, call: { userContent, tools } });

    const first = await ask('mail jane@acme.com');
    const second = await ask('mail bob@other.com');

    expect(JSON.stringify(first)).toContain('jane@acme.com');
    expect(JSON.stringify(second)).not.toContain('jane@acme.com');
    expect(JSON.stringify([...store.values()])).not.toContain('jane@acme.com');
    expect(primary.calls).toHaveLength(calls);
  });
});

describe('a tiered cache', () => {
  it.each([() => false, () => true])('holds no real value in either tier', async (redactFor) => {
    const local = memoryCache();
    const remote = memoryCache();
    const { llm } = harness(
      { checks: [pii({ redactFor })] },
      { cache: new TieredCacheAdapter(local.adapter, remote.adapter, 60) },
      { primary: echo },
    );

    await llm.cachedCall(cached('mail jane@acme.com'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(JSON.stringify([...local.store, ...remote.store])).not.toContain('jane@acme.com');
    expect(remote.store.size).toBe(redactFor() ? 1 : 0);
  });
});

describe('what shared calls are told apart by', () => {
  it('is in no stored value, event or log line', async () => {
    const { adapter, store } = memoryCache();
    const joins: string[] = [];
    const all: unknown[] = [];
    const probe: VernLLMMiddleware = {
      name: 'join-probe',
      wrap: (_request, next, ctx) => {
        joins.push(ctx.state.get(cacheScopeKey)!().join);
        return next();
      },
      onEvent: (event) => void all.push(event),
    };
    const log = (...line: unknown[]) => void all.push(line);
    const { llm } = harness(
      { checks: [pii({ redactFor: () => true })], logger: { debug: log, warn: log, error: log } },
      { cache: adapter, logger: { debug: log, warn: log, error: log }, middleware: [probe] },
      { primary: () => 'fine' },
    );

    await llm.cachedCall(cached('mail jane@acme.com'));
    await llm.cachedCall(cached('mail jane@acme.com'));

    expect(joins[0]!.length).toBeGreaterThan(20);
    expect(joins[1]).toBe(joins[0]);
    expect(JSON.stringify([all, [...store]])).not.toContain(joins[0]);
  });
});
