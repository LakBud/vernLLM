import {
  captureTokenizerKey,
  InMemoryCacheAdapter,
  VernLLM,
  type CallParams,
  type LLMClient,
  type VernLLMMiddleware,
} from 'vern-llm';
import { describe, expect, it } from 'vitest';

import { guardMiddleware, patterns } from '../../src/index.js';
import { createResponderClient, createStreamClient, lastUserText, textDeltas } from '../helpers.js';

const EMAIL = 'jane@acme.com';
const PHONE = '+47 912 34 567';
const call = { userContent: `Write to ${EMAIL} or ${PHONE}`, jsonMode: false as const };

const emails = () =>
  guardMiddleware({
    version: '1',
    checks: [{ id: 'email', detect: patterns(['email']), action: 'redact' }],
  });
// One guard per instance is the rule, so a second one goes without the ref.
const phones = (): VernLLMMiddleware => ({
  ...guardMiddleware({
    version: '1',
    checks: [{ id: 'phone', detect: patterns(['phone']), action: 'redact' }],
  }),
  ref: undefined,
  name: 'guard-phones',
});

/** Reads the answer as a tracing middleware does, once the call has it. */
function recorder(position: 'outermost' | number = 'outermost') {
  const seen: { answer: unknown; recorded: unknown }[] = [];
  const middleware: VernLLMMiddleware = {
    name: 'recorder',
    position,
    wrap: async (_request, next, ctx) => {
      const result = await next();
      const note = (answer: unknown) => {
        const tokenize = ctx.state.get(captureTokenizerKey);
        seen.push({ answer, recorded: tokenize ? tokenize(answer) : answer });
      };
      const value = result.value as { finalResult?: Promise<unknown> };
      if (value?.finalResult) void value.finalResult.then(note, () => {});
      else note(result.value);
      return result;
    },
  };
  return { middleware, seen };
}

/** Answers with every token it was sent. */
const tokensOf = (text: string) =>
  text.match(/x[0-9a-f]+@redacted\.invalid|\[PHONE_[0-9a-f]+\]/g)!.join(' and ');

async function run(
  client: LLMClient,
  middleware: VernLLMMiddleware[],
  stream: boolean,
  options: { cached?: boolean; extra?: Partial<CallParams<string>>; llm?: object } = {},
) {
  const llm = new VernLLM({
    client,
    model: 'm',
    logger: 'silent',
    baseDelayMs: 1,
    cache: new InMemoryCacheAdapter(),
    middleware,
    ...options.llm,
  });
  return async (userContent = call.userContent): Promise<unknown> => {
    const params = { ...call, ...options.extra, userContent, stream } as CallParams<string>;
    const result = (await (options.cached
      ? llm.cachedCall({ cacheKey: 'k', ttl: 10_000, call: params })
      : llm.call(params))) as unknown;
    if (!stream) return result;
    const opened = result as { chunks: AsyncIterable<unknown>; finalResult: Promise<unknown> };
    for await (const chunk of opened.chunks) void chunk;
    return opened.finalResult;
  };
}

const echo = (stream: boolean) =>
  stream
    ? createStreamClient(async function* (params) {
        const text = tokensOf(lastUserText(params));
        // Split inside the first token.
        yield* textDeltas(text, 5);
      }).client
    : createResponderClient((params) => tokensOf(lastUserText(params))).client;

describe.each([false, true])('what may be recorded, stream: %s', (stream) => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const check = async (seen: { answer: unknown; recorded: unknown }[]) => {
    await settle();
    expect(seen.length).toBeGreaterThan(0);
    for (const { answer, recorded } of seen) {
      expect(JSON.stringify(answer)).toContain(EMAIL);
      expect(JSON.stringify(recorded)).not.toContain(EMAIL);
      expect(JSON.stringify(recorded)).toContain('@redacted.invalid');
    }
  };

  it.each([
    ['outside the guard', 'outermost' as const],
    ['inside the guard', 0],
  ])('holds the token for a recorder %s', async (_name, position) => {
    const { middleware, seen } = recorder(position);
    const go = await run(echo(stream), [emails(), middleware], stream);
    expect(await go()).toContain(EMAIL);
    await settle();
    expect(JSON.stringify(seen.map((entry) => entry.recorded))).not.toContain(EMAIL);
  });

  it.each([
    ['one order', () => [emails(), phones()]],
    ['the other', () => [phones(), emails()]],
  ])('covers the values of two guards, in %s', async (_name, guards) => {
    const { middleware, seen } = recorder();
    const go = await run(echo(stream), [...guards(), middleware], stream);
    await go();
    await check(seen);
    expect(JSON.stringify(seen[0]!.recorded)).not.toContain(PHONE);
  });

  it.each([-200, 5])('covers a returned rerun from a wrap at %s', async (position) => {
    const { middleware, seen } = recorder();
    const rerun: VernLLMMiddleware = {
      name: 'rerun',
      reruns: true,
      position,
      wrap: async (_request, next) => {
        await next();
        return next.again!();
      },
    };
    const go = await run(echo(stream), [emails(), rerun, middleware], stream);
    await go();
    await check(seen);
  });

  it('covers a fallback answer', async () => {
    const { middleware, seen } = recorder();
    const failing = createResponderClient(() => Object.assign(new Error('x'), { status: 500 }));
    // eslint-disable-next-line require-yield
    const failingStream = createStreamClient(async function* () {
      throw Object.assign(new Error('x'), { status: 500 });
    });
    const go = await run(
      stream ? failingStream.client : failing.client,
      [emails(), middleware],
      stream,
      { llm: { maxRetries: 0, fallback: [{ client: echo(stream), model: 'n', name: 'b' }] } },
    );
    await go();
    await check(seen);
  });

  it.each(['hit', 'join'])('covers a cachedCall %s', async (mode) => {
    const { middleware, seen } = recorder();
    const go = await run(echo(stream), [emails(), middleware], stream, { cached: true });
    if (mode === 'join') await Promise.all([go(), go()]);
    else {
      await go();
      await go();
    }
    await check(seen);
    expect(seen).toHaveLength(2);
  });
});

describe('the recorded form of an answer', () => {
  /** The function a call leaves behind, for a request holding `userContent`. */
  async function tokenizerFor(userContent: string, checks = emails()) {
    let tokenize!: (value: unknown) => unknown;
    const spy: VernLLMMiddleware = {
      name: 'spy',
      position: 'outermost',
      wrap: async (_request, next, ctx) => {
        const result = await next();
        tokenize = ctx.state.get(captureTokenizerKey)!;
        return result;
      },
    };
    let sent = '';
    const { client } = createResponderClient((params) => {
      sent = lastUserText(params);
      return 'ok';
    });
    await new VernLLM({ client, model: 'm', logger: 'silent', middleware: [checks, spy] }).call({
      userContent,
      jsonMode: false,
    });
    return { tokenize, sent };
  }

  it('finds a value at any depth, in keys, classes and JSON inside strings', async () => {
    const { tokenize, sent } = await tokenizerFor(`mail ${EMAIL}`);
    const token = tokensOf(sent);
    class Contact {
      to = EMAIL;
    }
    const answer = {
      type: 'tool_calls',
      toolCalls: [{ id: '1', name: 'send', arguments: { to: [EMAIL], who: new Contact() } }],
      [EMAIL]: new Map([[EMAIL, EMAIL]]),
      set: new Set([EMAIL]),
      nested: JSON.stringify({ inner: JSON.stringify({ to: EMAIL }) }),
      quoted: JSON.stringify(EMAIL),
      prose: `I sent {"to":"${EMAIL.replace('@', '\\u0040')}"} today`,
      shown: { toJSON: () => EMAIL },
      count: 3,
      none: null,
    };
    const before = answer.toolCalls[0]!.arguments.to[0];

    const recorded = tokenize(answer) as Record<string, unknown>;

    expect(JSON.stringify(recorded)).not.toContain('jane');
    expect(recorded[token]).toEqual({});
    expect(recorded.shown).toBe(token);
    expect(recorded.count).toBe(3);
    expect(answer.toolCalls[0]!.arguments.to[0]).toBe(before);
    expect(tokenize(undefined)).toBeUndefined();
    expect(tokenize(`to ${EMAIL}`)).toBe(`to ${token}`);
  });

  it('leaves text without a value as it was, escapes included', async () => {
    const { tokenize } = await tokenizerFor(`mail ${EMAIL}`);
    const text = 'a \\u0041 path and {"a": 1}';
    expect(tokenize(text)).toBe(text);
    expect(tokenize('{ "a" : 1 }')).toBe('{ "a" : 1 }');
  });

  it('returns the value untouched when the call had nothing to redact', async () => {
    const { tokenize } = await tokenizerFor('hi');
    const value = new Map();
    expect(tokenize(value)).toBe(value);
  });

  it('throws for what JSON cannot hold, so it is not recorded', async () => {
    const { tokenize } = await tokenizerFor(`mail ${EMAIL}`);
    const cyclic: Record<string, unknown> = { to: EMAIL };
    cyclic.self = cyclic;
    expect(() => tokenize(cyclic)).toThrow(TypeError);
  });

  it('takes a number that is a value', async () => {
    const digits = guardMiddleware({
      version: '1',
      checks: [{ id: 'id', detect: patterns({ id: /\d{8}/g }), action: 'redact' }],
    });
    const { tokenize } = await tokenizerFor('order 12345678', digits);
    expect(tokenize({ order: 12_345_678 })).not.toEqual({ order: 12_345_678 });
  });

  it('knows a restored value that shows a masked one inside it', async () => {
    const both = guardMiddleware({
      version: '1',
      checks: [
        { id: 'who', detect: patterns({ who: /Jane at \S+/g }), action: 'redact' },
        // Only where it is announced, so it is not found inside the other check's value.
        {
          id: 'email',
          detect: patterns({ email: /(?<=contact )\S+@\S+\.com/g }),
          action: 'redact',
          restore: false,
        },
      ],
    });
    const { tokenize, sent } = await tokenizerFor(
      `contact ${EMAIL} and ask Jane at ${EMAIL}`,
      both,
    );
    const [, emailToken, whoToken] = /^contact (\S+) and ask (\S+)$/.exec(sent)!;

    expect(tokenize('Jane at [EMAIL]')).toBe(whoToken);
    expect(tokenize(`Jane at ${EMAIL}`)).toBe(whoToken);
    expect(tokenize(`Jane at ${emailToken}`)).toBe(whoToken);
    expect(tokenize(`ask Jane at ${EMAIL}, not ${EMAIL}`)).toBe(
      `ask ${whoToken}, not ${emailToken}`,
    );
    expect(tokenize(JSON.stringify({ to: `Jane at ${EMAIL}` }))).toBe(
      JSON.stringify({ to: whoToken }),
    );
  });
});
