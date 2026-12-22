import { describe, expect, it } from 'vitest';

import { keywords, patterns, type Check, type GuardOptions } from '../../src/index.js';
import { quoteEnd } from '../../src/internal/tokens/jsonEscapes.utils.js';
import { createStreamClient, harness, textDeltas, tokenIn, type Responder } from '../helpers.js';

const mail = 'jane@example.com';
const kinds = patterns(['secrets', 'email', 'card', 'phone']);
const redact: Check = { id: 'pii', detect: kinds, action: 'redact', on: 'output' };
const block: Check = { ...redact, action: 'block' };
const card = '4111 1111 1111 1111';
const pad = 'pad '.repeat(100);

async function stream(json: string, size = 9, checks = [redact], holdChars = 32) {
  const sizes = Array<number>(Math.floor(json.length / size)).fill(size);
  const { client } = createStreamClient(textDeltas(json, ...sizes));
  const options: Pick<GuardOptions, 'checks' | 'stream'> = { checks, stream: { holdChars } };
  const { llm } = harness(options, { client });
  const result = (await llm.call({
    userContent: 'q',
    jsonMode: true,
    stream: true,
  })) as unknown as {
    chunks: AsyncIterable<{ delta?: string }>;
    finalResult: Promise<unknown>;
  };
  let text = '';
  for await (const chunk of result.chunks) text += chunk.delta ?? '';
  return { text, final: await result.finalResult };
}

describe('a streamed string that only looks like JSON', () => {
  it.each([
    [`[urgent] card ${card} ok`],
    [`[x] mail ${mail} now. ${pad}`],
    [`[x] card ${card} ok. ${pad}`],
    [`[a] ${card}`],
    [`{name} paid with ${card}. ${pad}`],
    [`["a"] mail ${mail} now. ${pad}`],
    [`[1] ${mail} ${pad}`],
    [`{"a": nope ${mail} ${pad}`],
    [`say "setup" now. ${pad}see "x" C:\\Users\\tom@corp.com done ${pad}`],
    [`run "a" \\ then ${pad}see "x" C:\\new\\tom@corp.com. ${pad}`],
  ])('is redacted as text, the same in chunks as at the end: %s', async (note) => {
    const json = JSON.stringify({ note });
    const { text, final } = await stream(json);
    expect(JSON.parse(text)).toEqual(final);
    expect(text).not.toMatch(/4111|corp\.com|example\.com/);
    expect(text).not.toContain('\\"[');
  });

  it.each([
    ['an object', JSON.stringify({ a: [`x\n${mail}`], b: pad, c: true, d: -1.5e3, e: {}, f: [] })],
    ['an array', JSON.stringify([[pad, `x\n${mail}`], null])],
    ['two levels', JSON.stringify([JSON.stringify([pad, `x\n${mail}`, pad])])],
  ])('is still read as JSON when it is %s', async (_name, inner) => {
    const json = JSON.stringify({ inner, after: pad });
    for (const size of [3, 7, 11]) {
      const { text, final } = await stream(json, size);
      expect(JSON.parse(text)).toEqual(final);
      expect(text).not.toContain('example.com');
    }
  });
});

describe('redacting large containers', () => {
  const emails = Array.from({ length: 4000 }, (_, at) => `u${at}@ex.com`);

  it.each([
    ['a Set', () => ({ s: new Set(emails) })],
    ['a Map', () => ({ m: new Map(emails.map((email) => [email, email])) })],
    ['property names', () => Object.fromEntries(emails.map((email) => [email, 1]))],
  ])('takes %s of thousands at once', async (_name, make) => {
    const { llm } = harness({ checks: [redact] }, {}, { primary: () => '{"a":1}' });
    const schema = { safeParse: () => ({ success: true, data: make() }), parse: make };
    const started = performance.now();
    await llm.call({ userContent: 'q', schema } as never);
    // Quadratic work took over ten seconds.
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe('what a schema returns', () => {
  async function call(
    make: (value: never) => unknown,
    checks: Check[] = [redact],
    primary: Responder = () => '{"a":1}',
    userContent = 'q',
  ) {
    const { llm } = harness({ checks }, {}, { primary });
    const schema = { safeParse: (v: never) => ({ success: true, data: make(v) }), parse: make };
    return llm.call({ userContent, schema } as never) as Promise<unknown>;
  }
  const blocked = { code: 'content_blocked' };

  class Stamp extends Date {
    by = 'x';
  }
  class Unit {}
  class Named extends Map<string, string> {
    label = mail;
  }
  class Tree {
    kids: Tree[] = [];
    constructor(
      readonly name: string,
      readonly parent?: Tree,
    ) {}
  }
  const tree = (name: string) => {
    const root = new Tree(name);
    root.kids.push(new Tree('leaf', root), new Tree('other', root));
    return root;
  };

  it.each([
    ['a URL', () => new URL('https://a.com')],
    ['an error', () => new Error('boom', { cause: { code: 1 } })],
    ['an empty class', () => new Unit()],
    ['a tree with parents', () => tree('root')],
  ])('passes %s with nothing to find', async (_name, make) => {
    await expect(call(() => ({ x: make() }), [block])).resolves.toBeDefined();
    await expect(call(() => ({ x: make() }))).resolves.toBeDefined();
  });

  it.each([
    ['a URL', () => new URL(`mailto:${mail}`)],
    ['the message of an error', () => new Error(mail)],
    ['the name of an error', () => Object.assign(new Error('x'), { name: mail })],
    ['what an error carries', () => new Error('x', { cause: { to: mail } })],
    ['a property of an error', () => Object.assign(new Error('x'), { to: mail })],
    ['a tree with parents', () => tree(mail)],
    ['a Date with properties', () => new Stamp()],
  ])('refuses %s that would have to be rewritten', async (_name, make) => {
    await expect(call(() => ({ x: make() }))).rejects.toMatchObject(blocked);
  });

  it('refuses a token it cannot restore where it is', async () => {
    const make = (value: { to: string }) => new Error(value.to);
    const echo: Responder = (params) => JSON.stringify({ to: tokenIn(params) });
    const keep: Check = { ...redact, on: undefined as never };
    await expect(call(make as never, [keep], echo, mail)).rejects.toMatchObject(blocked);
  });

  it('copies an object once, however many ways lead to it', async () => {
    const value = (await call(() => {
      const shared = { to: mail };
      let chain: unknown = shared;
      for (let level = 0; level < 40; level++) chain = { left: chain, right: chain };
      return { chain, shared };
    })) as { chain: { left: unknown; right: unknown }; shared: { to: string } };
    expect(value.shared).toEqual({ to: '[EMAIL]' });
    expect(value.chain.left).toBe(value.chain.right);
  });

  it('keeps the properties of a Map beside its entries', async () => {
    const value = (await call(() => new Named([['k', mail]]))) as Named;
    expect(value).toBeInstanceOf(Named);
    expect([...value]).toEqual([['k', '[EMAIL]']]);
    expect(value.label).toBe('[EMAIL]');
  });
});

describe('restore without saying the text is JSON', () => {
  it.each([
    [
      'a newline',
      JSON.stringify({ k: `-----BEGIN PRIVATE KEY-----\nab\n-----END PRIVATE KEY-----` }),
    ],
    ['JSON in JSON', JSON.stringify({ i: '{"k":"a\\njane\\u0040example.com"}' })],
    ['an escape', '{"k":"jane\\u0040example.com"}'],
  ])('gives back JSON with %s as it was written', async (_name, json) => {
    const guard = harness({ checks: [{ ...redact, on: undefined as never }] }).guard;
    const { text, session } = await guard.redact({ text: json });
    expect(text).not.toBe(json);
    expect(guard.restore(text!, session).text).toBe(json);
  });
});

describe('a card number after other digits', () => {
  it.each([`order 12345 ${card}`, `12/27 ${card}`, `1 2 3 ${card}`, `99-${card} 123`])(
    'is found: %s',
    async (text) => {
      const guard = harness({ checks: [{ ...block, on: undefined as never }] }).guard;
      const { result } = await guard.redact({ text });
      expect(result.outcome).toBe('blocked');
      const masked = guard.redactText(text);
      expect(masked).not.toContain('1111 1111');
    },
  );
});

describe('a card number after any group of digits', () => {
  it('is covered to its end, whatever chance matches with the digits before', () => {
    const detect = patterns(['card']);
    for (let before = 1; before < 2000; before++) {
      const text = `${before} ${card}`;
      const [found, ...more] = detect([{ text, source: 'user' }], new AbortController().signal) as {
        start: number;
        end: number;
      }[];
      expect(more).toEqual([]);
      expect(found!.start).toBeLessThanOrEqual(text.length - card.length);
      expect(found!.end).toBe(text.length);
    }
  });
});

describe('streamed JSON held in a string', () => {
  const nested = (count: number) =>
    JSON.stringify({
      data: JSON.stringify({
        items: Array.from({ length: count }, (_, at) => ({
          note: `say "hi" to user${at}@corp.com or card ${card} "x"`,
        })),
      }),
    });

  it('is not blocked wherever the window is trimmed', async () => {
    const json = nested(12);
    for (let holdChars = 64; holdChars < 128; holdChars++) {
      const { text, final } = await stream(json, 7, [redact], holdChars);
      expect(JSON.parse(text)).toEqual(final);
    }
  });

  it('is read while the text so far ends in half an escape', async () => {
    const key = 'AKIAIOSFODNN7EXAMPLE';
    for (let length = 80; length <= 140; length++) {
      const inner = JSON.stringify({ a: `x\n${key} ${'y'.repeat(length)}`, next: 'z'.repeat(200) });
      const json = JSON.stringify({ data: inner });
      const { text } = await stream(json, 1, [redact], 128);
      expect(text).not.toContain(key);
    }
  }, 30_000);
});

describe('a secret three strings deep', () => {
  it('is read after the window has cut into the outer strings', async () => {
    const key = 'AKIAIOSFODNN7EXAMPLE';
    for (let length = 60; length <= 75; length++) {
      const names = Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`n${at}`, at]));
      const deepest = JSON.stringify({ ...names, c: `${'y '.repeat(length)}\n${key}` });
      const json = JSON.stringify({ a: JSON.stringify({ b: deepest }) });
      const { text } = await stream(json, 1, [redact], 64);
      expect(text).not.toContain(key);
    }
  }, 60_000);
});

describe('a huge string full of escapes', () => {
  it('is read, not refused', { timeout: 30_000 }, async () => {
    const guard = harness({ checks: [{ ...block, on: undefined as never }] }).guard;
    const json = JSON.stringify({ a: 'line "q" \\ x\n'.repeat(1_000_000) });
    const { result } = await guard.redact({ text: json });
    expect(result.outcome).toBe('passed');
  });
});

describe('numbers that are not a card', () => {
  const detect = patterns(['card']);
  const found = (text: string) =>
    (detect([{ text, source: 'user' }], new AbortController().signal) as unknown[]).length > 0;

  it.each([
    // The checksum holds for a part of each, which is not grouped like a card.
    '555 444 4111 111 111 111 111 111 999',
    '212-555-0199 415-555-2671',
  ])('are left alone: %s', (text) => {
    let guesses = 0;
    for (let lead = 1000; lead < 1200; lead++) if (found(`${lead} 9 ${text}`)) guesses++;
    expect(guesses).toBeLessThan(40);
  });

  it.each([
    '4111 1111-1111 1111 123',
    '41 1111 1111 1111 11 123',
    '1234 5678 9012 4111 11 11 1111 1111 1111',
  ])('are not guessed from odd groups: %s', (text) => {
    expect(found(text)).toBe(false);
  });

  it.each([
    'ref 3782 822463 10005',
    '3056 930902 5904 123',
    '99 4111-1111-1111-1111',
    '9 4111111111111111 99',
    '4222222222222 123',
  ])('leave a card grouped as cards are: %s', (text) => {
    expect(found(text)).toBe(true);
  });
});

describe('a number that a single pass over the text matches', () => {
  it('is checked as a whole, whatever its groups', () => {
    // The first fifteen digits fail the checksum, and the next match is a card grouped oddly.
    const text = '10000 10000 10000 30569 30902 59 04';
    const found = patterns(['card'])([{ text, source: 'user' }], new AbortController().signal) as {
      start: number;
      end: number;
    }[];
    expect(found.map(({ start, end }) => text.slice(start, end))).toEqual(['30569 30902 59 04']);
  });
});

describe('a card next to an IBAN', () => {
  const both: Check = { ...redact, detect: patterns(['card', 'iban']) };

  it.each([
    'DE89 3704 0044 0532 0130 00 4111 1111 1111 1111',
    'DE89 3704 0044 0532 0130 00 5500 0000 0000 0004',
  ])('is masked too: %s', (text) => {
    for (let lead = 0; lead < 100; lead++) {
      const spaced = text.replace(' 00 ', ` 00 ${lead} `);
      for (const line of [text, spaced]) {
        const masked = harness({ checks: [both] }).guard.redactText(line);
        expect(masked).toContain('[IBAN]');
        expect(masked).not.toMatch(/1111 1111|0000 0000/);
      }
    }
  });
});

describe('a streamed string that stops being JSON after the window was trimmed', () => {
  const marks: Check = { ...redact, detect: keywords(['MARK HERE']) };
  const long = 'word '.repeat(60);

  const nested = JSON.stringify([
    long,
    { a: `x\nMARK HERE ${long}`, b: [true, -1.5e3, null, {}, []] },
  ]);
  it.each([
    ['text after a string', `["${long}" MARK HERE ${long}`],
    ['text after the end', `["${long}"] MARK HERE ${long}`],
    ['a bare word', `["${long}", tru MARK HERE ${long}`],
    ['a wrong close', `{"a":"${long}"] MARK HERE ${long}`],
    ['a line break in a string', `["${long}\n${long}\\n MARK HERE ${long}"]`],
    ['an escape JSON does not have', `["${long}\\q ${long} \\u12 MARK HERE ${long}"]`],
    ['an end that never comes', `["${long}", "MARK HERE ${long}`],
    ['a comma too many', `["${long}", "MARK HERE ${long}",]`],
    ['two levels', JSON.stringify([`["${long}" MARK HERE ${long}`])],
    ['JSON to its end', nested],
    ['JSON in JSON to its end', JSON.stringify({ a: nested, c: long })],
  ])('is redacted the same in chunks as at the end: %s', async (_name, note) => {
    const json = JSON.stringify({ note, after: `y\nMARK HERE ${long}` });
    for (const size of [1, 7, 40]) {
      const { text, final } = await stream(json, size, [marks]);
      expect(JSON.parse(text)).toEqual(final);
      expect(text).not.toContain('MARK HERE');
    }
  });
});

describe('JSON with many strings and no backslash', () => {
  it('is read in linear time', () => {
    const text = `"a",`.repeat(700_000);
    const started = performance.now();
    let wrong = 0;
    for (let at = 0; at < text.length; at += 4) if (quoteEnd(text, at + 1) !== at + 2) wrong++;
    expect(wrong).toBe(0);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
