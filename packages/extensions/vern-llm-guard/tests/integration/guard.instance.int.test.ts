import { describe, expect, it } from 'vitest';

import { keywords, patterns, type Check, type Detector } from '../../src/index.js';
import { createStreamClient, harness, textDeltas, tokenIn, type Responder } from '../helpers.js';

const mail = 'jane@example.com';
const pii = (action: 'redact' | 'block', extra: Partial<Check> = {}): Check => ({
  id: 'pii',
  detect: patterns(['email']),
  action,
  ...extra,
});
const out = pii('block', { on: 'output' });

class Answer {
  constructor(fields: object) {
    Object.assign(this, fields);
  }
  get greeting() {
    return `to ${(this as unknown as { to: string }).to}`;
  }
}

const schemaOf = (make: (value: never) => unknown) => ({
  safeParse: (value: never) => ({ success: true as const, data: make(value) }),
  parse: make,
});

const asAnswer = schemaOf((value: object) => new Answer(value));
const echo: Responder = (params) => JSON.stringify({ to: tokenIn(params) });

/** Calls with a schema whose result is `make` of the answer. */
function call(
  make: (value: never) => unknown,
  checks: Check[] = [out],
  primary: Responder = () => `{"to":"${mail}"}`,
  userContent = 'q',
) {
  const { llm } = harness({ checks }, {}, { primary });
  return llm.call({ userContent, schema: schemaOf(make) } as never) as Promise<unknown>;
}
const blocked = { code: 'content_blocked' };
const restore = <T>(make: (value: never) => T) =>
  call(make, [pii('redact')], echo, mail) as Promise<T>;

describe('class instances from a schema', () => {
  it('are checked', async () => {
    await expect(call((v: object) => new Answer(v))).rejects.toMatchObject(blocked);
  });

  it('are restored in a copy of the same class', async () => {
    let made: Answer | undefined;
    const value = await restore((v: object) => (made = new Answer(v)));

    expect(value).toBeInstanceOf(Answer);
    expect(value.greeting).toBe(`to ${mail}`);
    expect(value).not.toBe(made);
    expect((made as unknown as { to: string }).to).toContain('@redacted.invalid');
  });

  it('stay frozen, and keep what is not enumerable', async () => {
    const value = await restore((v: { to: string }) =>
      Object.freeze(Object.defineProperty(new Answer(v), 'hidden', { value: v.to })),
    );
    expect(Object.isFrozen(value)).toBe(true);
    expect(value).toMatchObject({ to: mail });
    expect((value as unknown as { hidden: string }).hidden).toBe(mail);
    expect(Object.keys(value)).toEqual(['to']);
  });

  it('are read through Map, Set and arrays, keys included', async () => {
    class Tags extends Set<string> {}
    const value = await restore(
      (v: { to: string }) =>
        new Answer({ map: new Map([[v.to, [{ to: v.to }]]]), tags: new Tags([v.to]) }),
    );
    const { map, tags } = value as unknown as { map: Map<string, unknown>; tags: Set<string> };
    expect([...map]).toEqual([[mail, [{ to: mail }]]]);
    expect(tags).toBeInstanceOf(Tags);
    expect([...tags]).toEqual([mail]);
    await expect(call((v: { to: string }) => new Map([[v.to, 1]]))).rejects.toMatchObject(blocked);
    await expect(call((v: { to: string }) => new Set([v.to]))).rejects.toMatchObject(blocked);
  });

  it('keep every entry of a Map and Set when text becomes the same', async () => {
    const value = (await call(
      () =>
        Object.freeze(
          new Answer({ m: new Map([['a@x.com', 'b@x.com']]), s: new Set(['a@x.com', 'c@x.com']) }),
        ),
      [pii('redact', { on: 'output' })],
    )) as { m: Map<string, string>; s: Set<string> };
    expect([...value.m]).toEqual([['[EMAIL]', '[EMAIL]']]);
    expect([...value.s]).toEqual(['[EMAIL]', '[EMAIL] (2)']);
    expect(Object.isFrozen(value)).toBe(true);
  });

  class Hidden {
    #to = mail;
    get to() {
      return this.#to;
    }
  }
  it.each([
    ['only private fields', () => new Hidden()],
    ['a URL', () => new URL(`mailto:${mail}`)],
    ['bytes', () => new Answer({ raw: Buffer.from(mail) })],
    ['an ArrayBuffer', () => new ArrayBuffer(4)],
    ['boxed text', () => new Answer({ text: new String(mail) })],
    ['a pattern', () => new Answer({ pattern: /jane@example.com/ })],
    ['a getter of its own', () => Object.defineProperty(new Answer({}), 'to', { get: () => mail })],
    ['text under a symbol', () => Object.assign(new Answer({ a: 1 }), { [Symbol('to')]: mail })],
    ['a Map with properties', () => Object.assign(new Map(), { to: mail })],
  ])('refuse an answer holding %s, which no check can read', async (_name, make) => {
    await expect(call(make)).rejects.toMatchObject(blocked);
  });

  it('pass what holds no text', async () => {
    const make = () =>
      new Answer({ at: new Date(), run: () => 1, n: 1, [Symbol('s') as never]: 2 });
    await expect(call(make)).resolves.toBeInstanceOf(Answer);
    await expect(call(() => new Date())).resolves.toBeInstanceOf(Date);
  });

  it.each([
    ['an audit check', pii('block', { on: 'output', mode: 'audit' })],
    ['a check that fails open', pii('block', { on: 'output', onError: 'open' })],
    ['a label check', { id: 'l', detect: keywords(['x']), on: 'output' } as Check],
    ['a check that does not apply', pii('block', { on: 'output', when: () => false })],
    ['an input check', pii('block')],
  ])('are not refused by %s', async (_name, check) => {
    await expect(call(() => new Hidden(), [check])).resolves.toBeInstanceOf(Hidden);
  });

  it('stay without a prototype, and a Map stays frozen', async () => {
    const value = await restore((v: { to: string }) =>
      Object.assign(Object.create(null) as object, { map: Object.freeze(new Map([[1, v.to]])) }),
    );
    const { map } = value as { map: Map<number, string> };
    expect(Object.getPrototypeOf(value)).toBe(null);
    expect(Object.isFrozen(map)).toBe(true);
    expect([...map]).toEqual([[1, mail]]);
  });

  it('are checked when streamed', async () => {
    const { client } = createStreamClient(textDeltas(`{"to":"${mail}"}`));
    const { llm } = harness({ checks: [out] }, { client });
    const stream = (await llm.call({
      userContent: 'q',
      schema: asAnswer,
      stream: true,
    } as never)) as unknown as { finalResult: Promise<unknown> };
    await expect(stream.finalResult).rejects.toMatchObject(blocked);
  });

  it('are checked by cachedCall', async () => {
    const { llm } = harness({ checks: [out] }, {}, { primary: () => `{"to":"${mail}"}` });
    await expect(
      llm.cachedCall({ cacheKey: 'k', call: { userContent: 'q', schema: asAnswer } } as never),
    ).rejects.toMatchObject(blocked);
  });
});

const redact = pii('redact', { on: 'output' });

describe('an object reached by a deep and by a shallow way', () => {
  it('is read as far as the shallow way allows', async () => {
    const make = () => {
      const shared: Record<string, unknown> = { a: { b: { c: { to: mail } } } };
      shared.self = undefined;
      let deep: unknown = shared;
      for (let level = 0; level < 61; level++) deep = { deep };
      return { deep, shared };
    };
    const value = (await call(make, [redact])) as {
      shared: { a: { b: { c: { to: string } } } };
    };
    expect(value.shared.a.b.c.to).toBe('[EMAIL]');
  });
});

describe('a Map or Set that a schema returns', () => {
  it('keeps the entries that did not change under their own keys', async () => {
    const map = await call(
      () =>
        new Map([
          ['a@x.com', 1],
          ['[EMAIL]', 2],
        ]),
      [redact],
    );
    expect([...(map as Map<string, number>)]).toEqual([
      ['[EMAIL] (2)', 1],
      ['[EMAIL]', 2],
    ]);
    const set = await call(() => new Set(['a@x.com', '[EMAIL]', 3]), [redact]);
    expect([...(set as Set<unknown>)]).toEqual(['[EMAIL] (2)', '[EMAIL]', 3]);
  });

  const changes: [string, (map: Map<string, string>, set: Set<string>) => void][] = [
    ['reordered', (map) => (map.delete('k'), map.set('k', mail))],
    ['given another value', (map) => map.set('k', 'new@x.com')],
    ['added to', (_map, set) => set.add('new@x.com')],
    ['emptied', (_map, set) => set.clear()],
  ];
  it.each(changes)('is refused when it was %s while it was checked', async (_name, change) => {
    const map = new Map([
      ['k', mail],
      ['z', 'fine'],
    ]);
    const set = new Set(['fine']);
    const found = redact.detect as Detector;
    const detect: Detector = async (segments, signal) => {
      await Promise.resolve();
      change(map, set);
      return found(segments, signal);
    };
    await expect(call(() => ({ map, set }), [{ ...redact, detect }])).rejects.toMatchObject({
      code: 'content_blocked',
    });
  });

  it('is refused when it changed and a token has to be restored in it', async () => {
    const map = new Map<string, string>();
    const make = (v: { to: string }) => map.set('k', v.to);
    const slow: Detector = async () => {
      await Promise.resolve();
      map.set('j', 'x');
      return [];
    };
    const checks: Check[] = [
      { ...redact, on: 'input' },
      { id: 'l', detect: slow, on: 'output' },
    ];
    await expect(call(make, checks, echo, mail)).rejects.toMatchObject({
      code: 'content_blocked',
    });
  });
});

describe('an object that is both in thinking and in content', () => {
  type Wrapper = { thinking: { note: unknown }[]; content: { note: unknown } };
  const shapes: [string, (shared: object) => object][] = [
    ['thinking first', (shared) => ({ type: 'content', thinking: [shared], content: shared })],
    ['content first', (shared) => ({ type: 'content', content: shared, thinking: [shared] })],
  ];

  it.each(shapes)('is masked in content only, with %s', async (_name, wrap) => {
    const shared = { note: { to: mail, all: new Set([mail]) }, [mail]: 1 };
    const value = (await call(() => wrap(shared), [redact])) as Wrapper;
    expect(value.content).toEqual({
      note: { to: '[EMAIL]', all: new Set(['[EMAIL]']) },
      '[EMAIL]': 1,
    });
    expect(value.thinking[0]).toBe(shared);
    expect(shared).toEqual({ note: { to: mail, all: new Set([mail]) }, [mail]: 1 });
  });

  it.each(shapes)('is restored in content only, with %s', async (_name, wrap) => {
    let shared: { to: string } | undefined;
    const value = (await restore((v: { to: string }) => wrap((shared = v)))) as unknown as Wrapper;
    expect(value.content).toEqual({ to: mail });
    expect(value.thinking[0]).toBe(shared);
    expect(shared!.to).toContain('@redacted.invalid');
  });

  it.each(shapes)('is still blocked, with %s', async (_name, wrap) => {
    await expect(call(() => wrap({ note: mail }))).rejects.toMatchObject(blocked);
  });

  it('is refused when it leads back to the answer', async () => {
    const make = () => {
      const shared: Record<string, unknown> = { note: mail };
      const value = { type: 'content', thinking: [shared], content: shared };
      shared.up = value;
      return value;
    };
    await expect(call(make, [redact])).rejects.toMatchObject(blocked);
  });
});
