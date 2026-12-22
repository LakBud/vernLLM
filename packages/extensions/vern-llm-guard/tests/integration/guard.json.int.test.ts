import { describe, expect, it } from 'vitest';

import { guardMiddleware, keywords, patterns, type Check, type Detector } from '../../src/index.js';
import {
  createResponderClient,
  createStreamClient,
  harness,
  textDeltas,
  tokenIn,
  type Responder,
} from '../helpers.js';

import type { WireMessage, WireStreamChunk } from 'vern-llm';

const secret = 'AKIAIOSFODNN7EXAMPLE';
const pii = (action: 'redact' | 'block', extra: Partial<Check> = {}): Check => ({
  id: 'pii',
  detect: patterns(['secrets', 'email', 'card']),
  action,
  ...extra,
});
const guard = (...checks: Check[]) => guardMiddleware({ version: '1', checks });
const tokens = /x[0-9a-f]{6}@redacted\.invalid|\[[A-Z_]+_[0-9a-f]{4}\]/g;

const history = (args: string, result: string): WireMessage[] => [
  { role: 'user', content: 'hi' },
  {
    role: 'assistant',
    tool_calls: [{ id: '1', type: 'function', function: { name: 'send', arguments: args } }],
  },
  { role: 'tool', tool_call_id: '1', content: result },
];

/** The messages as a provider is sent them once `redact` checks have run. */
async function redacted(messages: WireMessage[], ...checks: Check[]) {
  const out = await guard(...(checks.length > 0 ? checks : [pii('redact')])).redact({ messages });
  return { ...out, args: () => out.messages![1], sent: JSON.stringify(out.messages) };
}
const argsOf = (messages: WireMessage[]) =>
  (messages[1] as Extract<WireMessage, { role: 'assistant' }>).tool_calls![0]!.function.arguments;

describe('secrets in JSON text', () => {
  it.each([
    ['a newline', JSON.stringify({ body: `key:\n${secret}` })],
    ['a tab', JSON.stringify({ body: `key:\t${secret}` })],
    ['a \\u escape', `{"body":"\\u0041${secret.slice(1)}"}`],
    ['JSON held in a string', JSON.stringify({ body: JSON.stringify({ b: `k\n${secret}` }) })],
    ['JSON nested twice', JSON.stringify([JSON.stringify([JSON.stringify([`k\n${secret}`])])])],
  ])('are found after %s, in tool arguments and in tool results', async (_name, json) => {
    for (const messages of [history(json, 'ok'), history('{}', json)]) {
      const { result } = await guard(pii('block')).redact({ messages });
      expect(result.outcome).toBe('blocked');
    }
  });

  it('are found in tool arguments that do not parse', async () => {
    const { result } = await guard(pii('block')).redact({
      messages: history(`{"body":"key:\\n${secret}`, 'ok'),
    });
    expect(result.outcome).toBe('blocked');
  });

  it('are replaced past an escape JSON does not have', async () => {
    const { messages } = await redacted(history('{"a":"\\q jane@example.com', 'ok'));
    expect(argsOf(messages!)).toMatch(/^\{"a":"\\q x[0-9a-f]{6}@redacted\.invalid$/);
  });

  it('that a check cannot locate still count in JSON', async () => {
    const somewhere: Detector = () => [{ segment: 0 }];
    const { result } = await guard({ id: 'any', detect: somewhere, action: 'redact' }).redact({
      text: '{"a":"b"}',
    });
    expect(result.outcome).toBe('blocked');
  });

  it('are replaced where they are, and nothing else is rewritten', async () => {
    const json =
      '{ "n": 1.0, "big": 12345678901234567890123, "a":1, "a":2,\n  "to": "Hi\\njane\\u0040example.com \\u00e9" }';
    const { messages, session, sent } = await redacted(history(json, json));
    const token = sent.match(tokens)![0];
    const expected = json.replace('jane\\u0040example.com', token);

    expect(argsOf(messages!)).toBe(expected);
    expect(messages![2]!.content).toBe(expected);
    expect(session.tokens).toBe(1);
  });

  it('leaves JSON with no findings byte for byte', async () => {
    expect(argsOf((await redacted(history('', 'ok'))).messages!)).toBe('');

    const json = ' {"a" : "x\\u0041\\/y", "b":1e3, "b":-0.0} ';
    const { messages } = await redacted(history(json, json));
    expect(argsOf(messages!)).toBe(json);
    expect(messages![2]!.content).toBe(json);
  });

  it('quotes what replaces a number, and replaces the whole of it', async () => {
    const { messages } = await redacted(
      history('{"card":4111111111111111}', '[-4111111111111111.5]'),
    );
    expect(argsOf(messages!)).toMatch(/^\{"card":"\[CARD_[0-9a-f]{4}\]"\}$/);
    expect(messages![2]!.content).toMatch(/^\["\[CARD_[0-9a-f]{4}\]"\]$/);
  });

  it('keeps nested JSON valid', async () => {
    const inner = JSON.stringify({ to: 'x\njane@example.com', card: 4111111111111111 });
    const { messages } = await redacted(history(JSON.stringify({ inner }), 'ok'));
    const outer = JSON.parse(argsOf(messages!)) as { inner: string };
    expect(Object.values(JSON.parse(outer.inner) as object).join()).toMatch(
      /^x\nx[0-9a-f]{6}@redacted\.invalid,\[CARD_[0-9a-f]{4}\]$/,
    );
  });

  it('restores a value with a newline, found decoded', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
    const g = guard(pii('redact'));
    const { text, session } = await g.redact({ text: JSON.stringify({ pem }) });
    expect(text).not.toContain('abc');
    expect(JSON.parse(g.restore(text!, session, { json: true }).text)).toEqual({ pem });
  });

  it('refuses a redaction that runs across JSON syntax', async () => {
    const whole: Detector = (segments) =>
      segments.map((s, segment) => ({ segment, start: 0, end: s.text.length }));
    const { result } = await guard({ id: 'all', detect: whole, action: 'redact' }).redact({
      text: '{"a":"b"}',
    });
    expect(result.outcome).toBe('blocked');
    expect(guard({ id: 'all', detect: whole, action: 'redact' }).redactText('{"a":"b"}')).toBe(
      '[REDACTED]',
    );
  });

  it('reads plain text as it is written', async () => {
    const seen: string[] = [];
    const spy: Detector = (segments) => {
      seen.push(...segments.map((s) => s.text));
      return [];
    };
    const plain = ['C:\\new\\table', '"C:\\new" and "x"', '{not json \\n'];
    for (const text of plain)
      await guard({ id: 's', detect: spy, action: 'block' }).evaluate({ text });
    expect(seen).toEqual(plain);
  });

  it('are masked in a log line', () => {
    const masked = guard(pii('redact')).redactText(JSON.stringify({ to: 'a\njane@example.com' }));
    expect(JSON.parse(masked)).toEqual({ to: 'a\n[EMAIL]' });
  });
});

describe('secrets in the JSON a model writes', () => {
  const tool = {
    name: 'send',
    description: 'd',
    parameters: { type: 'object' },
  };
  const toolCall = (json: string, size: number) =>
    Array.from({ length: Math.ceil(json.length / size) }, (_, at) => ({
      type: 'tool_call_delta' as const,
      index: 0,
      ...(at === 0 && { id: 't', name: 'send' }),
      argumentsDelta: json.slice(at * size, (at + 1) * size),
    }));

  const fives = (json: string) =>
    textDeltas(json, ...Array<number>(Math.floor(json.length / 5)).fill(5));

  async function drain(check: Check, chunks: WireStreamChunk[], params: object, holdChars = 256) {
    const { client } = createStreamClient(chunks);
    const { llm } = harness({ checks: [check], stream: { holdChars } }, { client });
    const seen: string[] = [];
    let error: unknown;
    const result = await llm.call({ userContent: 'q', stream: true, ...params } as never);
    const stream = result as unknown as {
      chunks: AsyncIterable<{ delta?: string; argsDelta?: string }>;
      finalResult: Promise<unknown>;
    };
    try {
      for await (const chunk of stream.chunks) seen.push(chunk.delta ?? chunk.argsDelta ?? '');
    } catch (caught) {
      error = caught;
    }
    await stream.finalResult.catch(() => {});
    return { text: seen.join(''), error };
  }

  it.each([3, 1000])('never streams a tool argument a check blocks, %i at a time', async (size) => {
    const json = JSON.stringify({ body: `key:\n${secret}` });
    const out = pii('block', { on: 'output' });
    const { text, error } = await drain(out, toolCall(json, size), { tools: [tool] });
    expect(error).toMatchObject({ code: 'content_blocked' });
    expect(text).toBe('');
  });

  it('redacts streamed tool arguments where they are', async () => {
    const json = '{"n":1.0,"card":4111111111111111,"to":"a\\njane@example.com"}';
    const out = pii('redact', { on: 'output' });
    const { text } = await drain(out, toolCall(json, 7), { tools: [tool] });
    expect(text).toBe('{"n":1.0,"card":"[CARD]","to":"a\\n[EMAIL]"}');
  });

  it.each([
    ['a string', JSON.stringify({ pad: 'word '.repeat(60), body: `key:\n${secret}` })],
    [
      'JSON held in a string',
      JSON.stringify({ body: JSON.stringify({ pad: 'word '.repeat(60), k: `k\n${secret}` }) }),
    ],
  ])('never streams a JSON answer past a secret in %s', async (_name, json) => {
    const out = pii('block', { on: 'output' });
    const { text, error } = await drain(out, fives(json), { jsonMode: true }, 32);
    expect(error).toMatchObject({ code: 'content_blocked' });
    expect(text).not.toContain(secret.slice(0, 8));
  });

  it('keeps a streamed JSON answer valid when it redacts across windows', async () => {
    const json = JSON.stringify({ pad: 'word '.repeat(40), to: 'a\njane@example.com', n: 1 });
    const out = pii('redact', { on: 'output' });
    const { text } = await drain(out, fives(json), { jsonMode: true }, 32);
    expect(text).toBe(json.replace('jane@example.com', '[EMAIL]'));
  });
});

describe('secrets in property names', () => {
  const block = pii('block', { on: 'output' });
  const redact = pii('redact', { on: 'output' });
  const mail = 'jane@example.com';
  const answer = async (checks: Check[], primary: Responder, userContent = 'q') =>
    harness({ checks }, {}, { primary }).llm.call({ userContent, jsonMode: true });

  it.each([
    ['at the top', `{"${mail}":"owner"}`],
    ['nested', `{"a":[{"${mail}":1}]}`],
  ])('blocks one %s of a JSON answer', async (_name, json) => {
    await expect(answer([block], () => json)).rejects.toMatchObject({ code: 'content_blocked' });
  });

  it('restores tokens used as names', async () => {
    const value = await answer(
      [pii('redact')],
      (params) => `{"${tokenIn(params)}":{"${tokenIn(params)}":5}}`,
      `score ${mail}`,
    );
    expect(value).toEqual({ [mail]: { [mail]: 5 } });
  });

  it('keeps every entry when names become the same', async () => {
    const value = await answer(
      [redact],
      () => `{"a@x.com":{"b@x.com":1},"c@x.com":2,"[EMAIL]":3,"d@x.com":4}`,
    );
    expect(value).toEqual({
      '[EMAIL] (2)': { '[EMAIL]': 1 },
      '[EMAIL] (3)': 2,
      '[EMAIL]': 3,
      '[EMAIL] (4)': 4,
    });
  });

  it('keeps both entries when a token and an echo restore to one name', async () => {
    const value = await answer(
      [pii('redact')],
      (params) => `{"${tokenIn(params)}":1,"${mail}":2}`,
      mail,
    );
    expect(value).toEqual({ [mail]: 2, [`${mail} (2)`]: 1 });
  });

  it('takes __proto__ as a name like any other', async () => {
    const value = (await answer([redact], () => `{"__proto__":{"${mail}":1},"a":2}`)) as object;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(JSON.stringify(value)).toBe('{"__proto__":{"[EMAIL]":1},"a":2}');

    const named: Check = { ...redact, detect: keywords(['__proto__', 'secret']) };
    const other = (await answer([named], () => '{"secret":{"__proto__":1}}')) as object;
    expect(JSON.stringify(other)).toBe('{"[KEYWORD]":{"[KEYWORD]":1}}');
  });

  it('has nothing to read in an empty name', async () => {
    await expect(answer([redact], () => `{"":"${mail}"}`)).resolves.toEqual({ '': '[EMAIL]' });
  });

  it('does not take the names of the core for the text of the model', async () => {
    const named: Check = {
      id: 'k',
      detect: keywords(['id', 'name', 'arguments', 'toolCalls', 'content']),
      action: 'block',
      on: 'output',
    };
    const { client } = createResponderClient(() => ({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: 'c', type: 'function', function: { name: 'send', arguments: '{"to":"x"}' } },
            ],
          },
        },
      ],
    }));
    const { llm } = harness({ checks: [named] }, { client });
    const tool = { name: 'send', description: 'd', parameters: { type: 'object' } };
    await expect(llm.call({ userContent: 'q', tools: [tool] })).resolves.toMatchObject({
      type: 'tool_calls',
    });
  });

  it('keeps every entry of streamed tool arguments too', async () => {
    const json = '{"a@x.com" : 1, "b@x.com":{"c@x.com":2}, "k":"{", "k":"d@x.com"}';
    const { client } = createStreamClient([
      { type: 'tool_call_delta', index: 0, id: 't', name: 'send', argumentsDelta: json },
    ]);
    const { llm } = harness({ checks: [redact] }, { client });
    const tool = { name: 'send', description: 'd', parameters: { type: 'object' } };
    const stream = (await llm.call({
      userContent: 'q',
      stream: true,
      tools: [tool],
    })) as unknown as {
      chunks: AsyncIterable<{ argsDelta?: string }>;
    };
    let args = '';
    for await (const chunk of stream.chunks) args += chunk.argsDelta ?? '';
    expect(args).toBe('{"[EMAIL]" : 1, "[EMAIL] (2)":{"[EMAIL]":2}, "k":"{", "k":"[EMAIL]"}');
  });
});

const mail = 'jane@example.com';
const all = patterns(['secrets', 'email', 'card']);
const masked: Check = { id: 'pii', detect: all, action: 'redact', on: 'output' };
const both: Check = { id: 'pii', detect: all, action: 'redact' };

const answer = (primary: Responder) =>
  harness({ checks: [masked] }, {}, { primary }).llm.call({ userContent: 'q' });

async function toolArgs(json: string, checks = [masked]) {
  const { client } = createStreamClient([
    { type: 'tool_call_delta', index: 0, id: 't', name: 'send', argumentsDelta: json },
  ]);
  const tool = { name: 'send', description: 'd', parameters: { type: 'object' } };
  const stream = (await harness({ checks }, { client }).llm.call({
    userContent: 'q',
    stream: true,
    tools: [tool],
  })) as unknown as { chunks: AsyncIterable<{ argsDelta?: string }> };
  let args = '';
  for await (const chunk of stream.chunks) args += chunk.argsDelta ?? '';
  return args;
}

describe('names that become the same in JSON text', () => {
  it('are told apart in an answer that is JSON without jsonMode', async () => {
    expect(await answer(() => '{"a@x.com": 1, "b@x.com":2}')).toBe(
      '{"[EMAIL]": 1, "[EMAIL] (2)":2}',
    );
  });

  it('are left alone in text around JSON and in one object per line', async () => {
    const lines = '{"a@x.com":1,"b@x.com":2}\n{"c@x.com":3}';
    const each = lines.replaceAll(/\w@x\.com/g, '[EMAIL]');
    expect(await answer(() => lines)).toBe(each);
    expect(await answer(() => `see ${lines}`)).toBe(`see ${each}`);
  });

  it('are told apart at every depth, and nothing else is rewritten', async () => {
    const deep = '{"a@x.com":4111111111111111,"b@x.com":["\\u0041"],"[EMAIL]":3}';
    const middle = `{ "l@x.com":1,"m@x.com":${JSON.stringify(deep)}}`;
    const json = `{"n":4111111111111111,"i":${JSON.stringify(middle)},"i":"{x"}`;
    const args = await toolArgs(json);

    const outer = JSON.parse(args.replace(',"i":"{x"', '')) as { i: string };
    expect(outer.i).toMatch(/^\{ "\[EMAIL\]":1,/);
    const inner = JSON.parse(outer.i) as Record<string, string>;
    expect(Object.keys(inner)).toEqual(['[EMAIL]', '[EMAIL] (2)']);
    expect(inner['[EMAIL] (2)']).toBe(
      '{"[EMAIL] (2)":"[CARD]","[EMAIL] (3)":["\\u0041"],"[EMAIL]":3}',
    );
  });

  it('are told apart in a name that is JSON itself', async () => {
    const name = JSON.stringify('{"a@x.com":1,"b@x.com":2}');
    const args = JSON.parse(await toolArgs(`{${name}:1}`)) as object;
    expect(Object.keys(args)).toEqual(['{"[EMAIL]":1,"[EMAIL] (2)":2}']);
  });

  it('are compared as a reader decodes them', async () => {
    const args = await toolArgs('{"a@x.com":1,"\\u005bEMAIL]":2,"b@x.com":3,"k":4,"\\u006b":5}');
    expect(args).toBe('{"[EMAIL] (2)":1,"\\u005bEMAIL]":2,"[EMAIL] (3)":3,"k":4,"\\u006b":5}');
  });
});

describe('a plain text value that adds JSON where it is restored', () => {
  it('goes back as it was, and names are still told apart', async () => {
    const value = 'x","y":"z';
    const odd: Check = { ...both, id: 'odd', detect: keywords([value]) };
    const echo: Responder = (params) => `{"a@x.com":1,"b@x.com":2,"k":"${tokenIn(params)}"}`;
    const { llm } = harness({ checks: [masked, odd] }, {}, { primary: echo });
    expect(await llm.call({ userContent: value })).toBe(
      '{"[EMAIL]":1,"[EMAIL] (2)":2,"k":"x","y":"z"}',
    );
  });
});

describe('names that become the same when the guard fails open', () => {
  it('are told apart too', async () => {
    const mask = () => {
      throw new Error('broken');
    };
    const checks = [both, { ...masked, id: 'out', detect: keywords(['owner']) }];
    const echo: Responder = (params) => `{"${tokenIn(params)}":1,"${mail}":"owner"}`;
    const { llm } = harness({ checks, mask, onError: 'open' } as never, {}, { primary: echo });
    const params = { userContent: mail };
    expect(await llm.call(params)).toBe(`{"${mail} (2)":1,"${mail}":"owner"}`);
  });
});

describe('a value restored at another depth of JSON', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\na"b\n-----END PRIVATE KEY-----';
  const at = (json: unknown) => JSON.stringify(json);
  it.each([
    ['deep first', at({ i: at({ k: pem }), k: pem })],
    ['shallow first', at({ k: pem, i: at({ k: pem, j: at([pem]) }) })],
  ])('is valid there, with and without options: %s', async (_name, json) => {
    const { guard } = harness({ checks: [both] });
    const { text, session } = await guard.redact({ text: json });
    expect(text).not.toContain('BEGIN');
    expect(guard.restore(text!, session).text).toBe(json);
    expect(guard.restore(text!, session, { json: true }).text).toBe(json);
  });
});

describe('a value whose own spelling is right at one depth only', () => {
  it('is spelled anew where its own would not be valid', async () => {
    const quote: Detector = (segments) =>
      segments.flatMap(({ text }, segment) => {
        const start = text.indexOf('ann"');
        return start === -1 ? [] : [{ segment, start, end: start + 5 }];
      });
    const { guard } = harness({ checks: [{ ...both, id: 'name', detect: quote }] });
    const { text, session } = await guard.redact({ text: '{"a":"\\u0061nn\\"b"}' });
    const token = (JSON.parse(text!) as { a: string }).a;
    const answer = JSON.stringify({ a: token, b: JSON.stringify([token]), c: '[NO_beef]' });

    const restored = guard.restore(answer, session);
    expect(restored).toMatchObject({ restored: 2, unrestored: 1 });
    expect(restored.text).toContain('"a":"\\u0061nn\\"b"');
    const value = JSON.parse(restored.text) as { a: string; b: string };
    expect([value.a, JSON.parse(value.b)]).toEqual(['ann"b', ['ann"b']]);
  });
});
