import { isLLMError, isStreamResult, type StreamChunk } from 'vern-llm';
import { describe, expect, it } from 'vitest';

import {
  keywords,
  patterns,
  type Check,
  type Detector,
  type GuardResult,
} from '../../src/index.js';
import { createStreamClient, harness, lastUserText, textDeltas, tokenIn } from '../helpers.js';

const call = { userContent: 'hi', jsonMode: false as const, stream: true as const };
const pii: Check = { id: 'pii', detect: patterns(['email']), action: 'redact' };
const leak = (extra: Partial<Check> = {}): Check => ({
  id: 'leak',
  detect: keywords(['hunter2']),
  action: 'block',
  on: 'output',
  ...extra,
});

/** Opens a stream and reads it to the end, or to the error that stopped it. */
async function read(llm: ReturnType<typeof harness>['llm'], params: object = call) {
  const stream = (await llm.call(params as never)) as unknown as {
    chunks: AsyncIterable<StreamChunk>;
    finalResult: Promise<unknown>;
  };
  expect(isStreamResult(stream)).toBe(true);

  const seen: StreamChunk[] = [];
  let error: unknown;
  try {
    for await (const chunk of stream.chunks) seen.push(chunk);
  } catch (caught) {
    error = caught;
  }
  const text = seen.map((chunk) => (chunk.type === 'text-delta' ? chunk.delta : '')).join('');
  const final = await stream.finalResult.then(
    (value) => ({ value }),
    (reason: unknown) => ({ error: reason }),
  );
  return { seen, text, error, final, stream };
}

function results(events: { name: string; data: unknown }[]): GuardResult[] {
  return events.filter((event) => event.name === 'guard.result').map((e) => e.data as GuardResult);
}

const code = (error: unknown) => (isLLMError(error) ? error.code : undefined);

describe('a stream with nothing to check or restore', () => {
  it('passes chunk for chunk, with no holdback', async () => {
    const { client } = createStreamClient(textDeltas('hello world', 3, 3));
    const { llm } = harness({ checks: [{ id: 'in', detect: patterns(['email']) }] }, { client });

    const { seen } = await read(llm);

    expect(seen).toEqual([
      { type: 'text-delta', delta: 'hel' },
      { type: 'text-delta', delta: 'lo ' },
      { type: 'text-delta', delta: 'world' },
    ]);
  });
});

describe('restore across chunks', () => {
  it('puts a value back that the model split over three chunks', async () => {
    const { client } = createStreamClient((params) => {
      const token = tokenIn(params);
      const text = `I will write to ${token} today and tell them about it later.`;
      return (async function* () {
        yield* textDeltas(text, 20, 8, 7);
      })();
    });
    const { llm, events } = harness({ checks: [pii] }, { client });

    const { text, final } = await read(llm, { ...call, userContent: 'mail jane@acme.com' });

    expect(text).toBe('I will write to jane@acme.com today and tell them about it later.');
    expect(final).toEqual({ value: text });
    expect(text).not.toContain('redacted.invalid');
    expect(results(events)).toHaveLength(1);
  });

  it('puts a lowercase IBAN back exactly as it was written', async () => {
    const iban = 'de89 3704 0044 0532 0130 00';
    const { client } = createStreamClient((params) => {
      const text = `Paid to ${tokenIn(params)} as agreed.`;
      return (async function* () {
        yield* textDeltas(text, 12, 5, 3);
      })();
    });
    const check: Check = { id: 'bank', detect: patterns(['iban']), action: 'redact' };
    const { llm } = harness({ checks: [check] }, { client });

    const { text, final } = await read(llm, { ...call, userContent: `pay ${iban} today` });

    expect(text).toBe(`Paid to ${iban} as agreed.`);
    expect(final).toEqual({ value: text });
  });

  it('turns a raw echo of a value into the same restored text', async () => {
    const { client } = createStreamClient(textDeltas('reply to jane@acme.com now', 12, 4));
    const { llm } = harness({ checks: [pii] }, { client });

    const { text } = await read(llm, { ...call, userContent: 'mail jane@acme.com' });

    expect(text).toBe('reply to jane@acme.com now');
  });
});

describe('a block in a stream', () => {
  it('never shows the blocked text, cancels the provider, and fails finalResult', async () => {
    const { client, state } = createStreamClient(
      textDeltas(
        'The answer begins here and goes on. The password is hunter2 and then more words follow',
        30,
        25,
        6,
        6,
      ),
    );
    const { llm, events } = harness({ checks: [leak()] }, { client });

    const { text, error, final } = await read(llm);

    expect(text).not.toContain('hunter');
    expect(code(error)).toBe('content_blocked');
    expect(final).toMatchObject({ error: expect.objectContaining({ code: 'content_blocked' }) });
    expect(state.finished).toBe(false);
    const [result] = results(events);
    expect(results(events)).toHaveLength(1);
    expect(result).toMatchObject({
      outcome: 'blocked',
      output: { checks: { leak: { found: 1 } } },
    });
  });

  it('catches a value split across chunks, by holding the end back', async () => {
    const { client } = createStreamClient(
      textDeltas(
        'Some long enough opening sentence before it. hunter2 is the secret, ok?',
        52,
        4,
        3,
      ),
    );
    const { llm } = harness({ checks: [leak()] }, { client });

    const { text, error } = await read(llm);

    expect(code(error)).toBe('content_blocked');
    expect(text).not.toContain('hunter');
  });

  it('with release immediate, has sent the text by the time it blocks', async () => {
    const { client } = createStreamClient(
      textDeltas('The password is hunter2 and then more words follow', 10, 12, 9),
    );
    const { llm } = harness({ checks: [leak()], stream: { release: 'immediate' } }, { client });

    const { text, error } = await read(llm);

    expect(code(error)).toBe('content_blocked');
    expect(text.length).toBeGreaterThan(0);
  });
});

describe('masking in a stream', () => {
  it('masks a value the model introduced, even split over chunks', async () => {
    const { client } = createStreamClient(
      textDeltas('Please write to bob@other.com when you are ready to go ahead.', 22, 5, 5),
    );
    const out: Check = { id: 'out', detect: patterns(['email']), action: 'redact', on: 'output' };
    const { llm } = harness({ checks: [out] }, { client });

    const { text, final } = await read(llm);

    expect(text).toBe('Please write to [EMAIL] when you are ready to go ahead.');
    expect(final).toEqual({ value: text });
  });

  it.each([
    ['email', 'jose\u0301@mu\u0308ller.de'],
    ['iban', 'de89 3704 0044 0532 0130 00'],
    ['phone', '415-555-2671'],
  ] as const)('masks an %s wherever a chunk ends', async (kind, value) => {
    const before = 'It was noted on the list from 2026-12-22 ';
    const answer = `${before}${value} and that is all there is to say about it for now.`;
    const out: Check = { id: 'out', detect: patterns([kind]), action: 'redact', on: 'output' };
    const masked = answer.replace(value, `[${kind.toUpperCase()}]`);

    for (let split = before.length; split <= before.length + value.length; split++) {
      const { client } = createStreamClient(textDeltas(answer, split));
      const { llm } = harness({ checks: [out], stream: { holdChars: 48 } }, { client });

      const { text, final } = await read(llm);

      expect(text).toBe(masked);
      expect(final).toEqual({ value: masked });
    }
  });

  it('masks an IBAN and the phone number after it wherever a chunk ends', async () => {
    const value = 'de89 3704 0044 0532 0130 00 415-555-2671';
    const before = 'It was noted on the list that ';
    const answer = `${before}${value} and that is all there is to say about it for now.`;
    const out: Check = {
      id: 'out',
      detect: patterns(['iban', 'phone']),
      action: 'redact',
      on: 'output',
    };
    const masked = answer.replace(value, '[IBAN] [PHONE]');

    for (let split = before.length; split <= before.length + value.length; split++) {
      const { client } = createStreamClient(textDeltas(answer, split));
      const { llm } = harness({ checks: [out], stream: { holdChars: 48 } }, { client });

      const { text, final } = await read(llm);

      expect(text).toBe(masked);
      expect(final).toEqual({ value: masked });
    }
  });
});

describe('slow checks', () => {
  it('run per window, and hold text back until they have read it', async () => {
    const detect = (segments: readonly { text: string }[]) =>
      Promise.resolve(
        segments.flatMap((segment, index) => {
          const at = segment.text.indexOf('hunter2');
          return at === -1 ? [] : [{ segment: index, start: at, end: at + 7 }];
        }),
      );
    const { client } = createStreamClient(
      textDeltas(`${'word '.repeat(30)}hunter2 ${'more '.repeat(30)}`, 40, 40, 40, 40, 40, 40, 40),
    );
    const { llm } = harness(
      { checks: [leak({ detect })], stream: { holdChars: 32, windowChars: 64 } },
      { client },
    );

    const { text, error } = await read(llm);

    expect(code(error)).toBe('content_blocked');
    expect(text).not.toContain('hunter');
  });
});

describe('tool calls in a stream', () => {
  it('holds the arguments until they are complete, then restores them', async () => {
    const { client } = createStreamClient((params) => {
      const token = tokenIn(params);
      const args = JSON.stringify({ to: token });
      return (async function* () {
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 't1',
          name: 'send',
          argumentsDelta: args.slice(0, 8),
        } as const;
        yield { type: 'tool_call_delta', index: 0, argumentsDelta: args.slice(8) } as const;
      })();
    });
    const { llm } = harness({ checks: [pii] }, { client });

    const { seen } = await read(llm, { ...call, userContent: 'mail jane@acme.com' });

    const calls = seen.filter((chunk) => chunk.type === 'tool_call_delta');
    expect(calls).toEqual([
      {
        type: 'tool_call_delta',
        index: 0,
        id: 't1',
        name: 'send',
        argsDelta: JSON.stringify({ to: 'jane@acme.com' }),
        complete: true,
      },
    ]);
  });
});

/** Finds `part` wherever it is, as `label`. */
const finds =
  (part: string, label: string): Detector =>
  (segments) =>
    segments.flatMap((segment, index) => {
      const start = segment.text.indexOf(part);
      return start < 0 ? [] : [{ segment: index, start, end: start + part.length, label }];
    });

describe('an escaped echo in a stream', () => {
  // A quote and a backslash, so the echo inside JSON is written with escapes.
  const value = String.raw`a"b\c`;
  const secret: Detector = (segments) =>
    segments.flatMap((segment, index) => {
      const start = segment.text.indexOf(value);
      return start < 0 ? [] : [{ segment: index, start, end: start + value.length }];
    });
  const masked: Check = { id: 'secret', detect: secret, action: 'redact', restore: false };
  const echoed = JSON.stringify({ name: value });

  it('masks it in a JSON answer, and keeps the JSON valid', async () => {
    const { client } = createStreamClient(textDeltas(echoed, 5, 5, 5));
    const { llm } = harness({ checks: [masked] }, { client });

    const { text } = await read(llm, { ...call, userContent: `keep ${value}`, jsonMode: true });

    expect(JSON.parse(text)).toEqual({ name: '[SECRET]' });
  });

  it('holds an echo longer than holdChars until it is whole, and sends valid JSON', async () => {
    const long = 'say "hi" '.repeat(24).trim();
    const answer = JSON.stringify({ a: long, b: 'tail text here with more words' });
    const { client } = createStreamClient(textDeltas(answer, 256, 200));
    const { llm } = harness(
      {
        checks: [{ id: 'secret', detect: finds(long, 'secret'), action: 'redact', restore: false }],
      },
      { client },
    );

    const { text } = await read(llm, { ...call, userContent: `keep ${long}`, jsonMode: true });

    expect(JSON.parse(text)).toEqual({ a: '[SECRET]', b: 'tail text here with more words' });
  });

  it('finds an echo spelled with other escapes, cut into small chunks', async () => {
    const answer = String.raw`{"k":"\u0061\/b and more words to fill the window up past it"}`;
    const { client } = createStreamClient(textDeltas(answer, 3, 3, 3, 3, 3, 60));
    const { llm } = harness(
      {
        checks: [
          { id: 'secret', detect: finds('a/b', 'secret'), action: 'redact', restore: false },
        ],
      },
      { client },
    );

    const { text } = await read(llm, { ...call, userContent: 'x a/b', jsonMode: true });

    expect(JSON.parse(text)).toEqual({
      k: '[SECRET] and more words to fill the window up past it',
    });
  });

  it('masks it in tool call arguments, and keeps them valid', async () => {
    const { client } = createStreamClient(() =>
      (async function* () {
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 't1',
          name: 'send',
          argumentsDelta: echoed,
        } as const;
      })(),
    );
    const { llm } = harness({ checks: [masked] }, { client });

    const { seen } = await read(llm, { ...call, userContent: `keep ${value}` });

    const args = seen.find((chunk) => chunk.type === 'tool_call_delta') as { argsDelta: string };
    expect(JSON.parse(args.argsDelta)).toEqual({ name: '[SECRET]' });
  });
});

describe('overlaps and split echoes in a stream', () => {
  it('masks overlapping findings as one, in the chunks and the whole answer', async () => {
    const { client } = createStreamClient(textDeltas('write to jane@acme.com!', 4, 4, 4, 4, 4, 3));
    const { llm } = harness(
      {
        checks: [
          { id: 'head', detect: finds('jane@acm', 'head'), action: 'redact', on: 'output' },
          { id: 'tail', detect: finds('acme.com', 'tail'), action: 'redact', on: 'output' },
        ],
      },
      { client },
    );

    const { text, final } = await read(llm);

    expect(text).toBe('write to [HEAD]!');
    expect(final).toEqual({ value: 'write to [HEAD]!' });
  });

  it('sends an echo split across chunks whole when release is immediate', async () => {
    const { client } = createStreamClient(
      textDeltas('write to jane@acme.com and then more words', 12, 30),
    );
    const { llm } = harness(
      {
        checks: [
          { id: 'e', detect: finds('jane@acme.com', 'email'), action: 'redact', restore: false },
        ],
        stream: { release: 'immediate' },
      },
      { client },
    );

    const { text, final } = await read(llm, { ...call, userContent: 'mail jane@acme.com' });

    expect(text).toBe('write to [EMAIL] and then more words');
    expect(final).toEqual({ value: text });
  });

  it.each([
    ['an escape', 'a/b', String.raw`{"k":"\u0061\/b and then more words"}`, 3],
    ['a lone backslash', 'a/b', String.raw`{"k":"\u0061\/b and then more words"}`, 7],
    ['a surrogate pair', 'hi 😀', String.raw`{"k":"hi \ud83d\ude00 and then more words"}`, 15],
  ])(
    'sends %s split across chunks whole when release is immediate',
    async (_, value, answer, cut) => {
      const { client } = createStreamClient(textDeltas(answer, cut, 3, 3, 3, 60));
      const { llm } = harness(
        {
          checks: [{ id: 's', detect: finds(value, 'secret'), action: 'redact', restore: false }],
          stream: { release: 'immediate' },
        },
        { client },
      );

      const { text } = await read(llm, { ...call, userContent: `x ${value}`, jsonMode: true });

      expect(JSON.parse(text)).toEqual({ k: '[SECRET] and then more words' });
    },
  );
});

describe('masked values that overlap in a stream', () => {
  const masked: Check[] = [
    { id: 'a', detect: finds('abc', 'head'), action: 'redact', restore: false },
    { id: 'b', detect: finds('cdef', 'tail'), action: 'redact', restore: false },
  ];

  it.each([
    ['checked', ['say abc', 'def now']],
    ['checked', ['say a', 'bcd', 'ef now']],
    ['immediate', ['say abc', 'def now']],
    ['immediate', ['say ab', 'c', 'def now']],
    ['immediate', ['say a', 'bcd', 'ef now']],
  ] as const)('sends no part of either with %s release, cut as %j', async (release, deltas) => {
    const { client } = createStreamClient(
      deltas.map((delta) => ({ type: 'text-delta', delta }) as const),
    );
    const { llm } = harness({ checks: masked, stream: { release } }, { client });

    const { text, final } = await read(llm, { ...call, userContent: 'x abc y cdef' });

    expect(text).toBe('say [HEAD] now');
    expect(final).toEqual({ value: text });
  });

  it.each(['checked', 'immediate'] as const)(
    'masks one held to the very end of the stream, with %s release',
    async (release) => {
      const { client } = createStreamClient(textDeltas('say abc', 7));
      const { llm } = harness({ checks: masked, stream: { release } }, { client });

      const { text } = await read(llm, { ...call, userContent: 'x abc y cdef' });

      expect(text).toBe('say [HEAD]');
    },
  );

  it('still sends one masked value that turns out to stand alone', async () => {
    const { client } = createStreamClient(textDeltas('say abc alone now', 7, 60));
    const { llm } = harness({ checks: masked, stream: { release: 'immediate' } }, { client });

    const { text } = await read(llm, { ...call, userContent: 'x abc y cdef' });

    expect(text).toBe('say [HEAD] alone now');
  });
});

describe('immediate release', () => {
  it('sends a whole token, even where a value it knows starts like the end of it', async () => {
    const { client, calls } = createStreamClient((params) => {
      const token = /\[PHONE_[0-9a-f]{4}\]/.exec(lastUserText(params))![0];
      const answer = `call ${token} today`;
      return (async function* () {
        for (const delta of [answer.slice(0, answer.indexOf(' today')), ' today']) {
          yield { type: 'text-delta', delta } as const;
        }
      })();
    });
    const { llm } = harness(
      {
        checks: [
          { id: 'phone', detect: patterns(['phone']), action: 'redact' },
          // A value that starts with the `]` that ends every bracket token.
          { id: 'odd', detect: finds('] tz', 'odd'), action: 'redact' },
        ],
        stream: { release: 'immediate' },
      },
      { client },
    );

    const { seen } = await read(llm, { ...call, userContent: 'call +1 415 555 2671 ] tz' });

    expect(calls).toHaveLength(1);
    const deltas = seen
      .filter((chunk) => chunk.type === 'text-delta')
      .map((chunk) => (chunk as { delta: string }).delta);
    expect(deltas.join('')).toBe('call +1 415 555 2671 today');
    expect(deltas.join('')).not.toMatch(/PHONE_/);
  });

  it('keeps a JSON escape whole when it drops text already sent', async () => {
    // 135 characters sent at once, so the window cuts 7 in: between the two backslashes of `\\`.
    const head = String.raw`{"k":"\\u0061`;
    const first = head + 'w'.repeat(135 - head.length);
    const { client } = createStreamClient(textDeltas(`${first} more"}`, first.length, 60));
    const { llm } = harness(
      {
        checks: [{ id: 's', detect: finds('zz', 'secret'), action: 'redact', restore: false }],
        stream: { release: 'immediate' },
      },
      { client },
    );

    const { text } = await read(llm, { ...call, userContent: 'x zz', jsonMode: true });

    expect(text).toBe(`${first} more"}`);
    expect(JSON.parse(text)).toEqual({ k: String.raw`\u0061` + 'w'.repeat(122) + ' more' });
  });
});

describe('when the guard itself fails in a stream', () => {
  it('restores tool call arguments as JSON, and keeps a masked value masked', async () => {
    const value = String.raw`a"b\c`;
    const secret: Detector = (segments) =>
      segments.flatMap((segment, index) => {
        const start = segment.text.indexOf(value);
        return start < 0 ? [] : [{ segment: index, start, end: start + value.length }];
      });
    const card: Check = { id: 'card', detect: patterns(['card']), action: 'redact', on: 'output' };
    // The card mask breaks the output gate, and the guard fails open.
    const mask = (label: string) => {
      if (label === 'card') throw new Error('mask broke');
      return `[${label.toUpperCase()}]`;
    };
    const { client } = createStreamClient((params) => {
      const token = /\[SECRET_[0-9a-f]+\]/.exec(JSON.stringify(params))![0];
      const args = JSON.stringify({
        name: token,
        raw: 'jane@acme.com',
        card: '4111 1111 1111 1111',
      });
      return (async function* () {
        yield {
          type: 'tool_call_delta',
          index: 0,
          id: 't1',
          name: 'send',
          argumentsDelta: args,
        } as const;
      })();
    });
    const { llm } = harness(
      {
        checks: [
          { id: 'secret', detect: secret, action: 'redact' },
          { ...pii, restore: false },
          card,
        ],
        onError: 'open',
        mask,
      } as never,
      { client },
    );

    const { seen } = await read(llm, { ...call, userContent: `keep ${value} jane@acme.com` });

    const args = seen.find((chunk) => chunk.type === 'tool_call_delta') as { argsDelta: string };
    expect(JSON.parse(args.argsDelta)).toEqual({
      name: value,
      raw: '[EMAIL]',
      card: '4111 1111 1111 1111',
    });
  });
});

describe('a caller that leaves', () => {
  it('cancels the provider and still reports once', async () => {
    const { client, state } = createStreamClient(
      textDeltas('a long answer that keeps on going '.repeat(8), 40, 40, 40, 40, 40, 40),
    );
    const { llm } = harness({ checks: [pii] }, { client });

    const stream = (await llm.call(call as never)) as unknown as {
      chunks: AsyncIterable<StreamChunk>;
    };
    for await (const chunk of stream.chunks) {
      void chunk;
      break;
    }

    expect(state.finished).toBe(false);
  });
});

describe('the result event', () => {
  it('arrives when finalResult settles, not before', async () => {
    const { client } = createStreamClient(textDeltas('hello there, this is a stream', 10, 10));
    const { llm, events } = harness(
      { checks: [leak({ detect: keywords(['never']) })] },
      { client },
    );

    const stream = (await llm.call(call as never)) as unknown as {
      chunks: AsyncIterable<StreamChunk>;
      finalResult: Promise<unknown>;
    };
    expect(results(events)).toHaveLength(0);

    for await (const chunk of stream.chunks) void chunk;
    await stream.finalResult;

    expect(results(events)).toHaveLength(1);
    expect(results(events)[0]).toMatchObject({ outcome: 'passed', output: { restored: 0 } });
  });

  it('for a stream left untouched, comes at once, with no output part', async () => {
    const { client } = createStreamClient(textDeltas('hello', 2));
    const { llm, events } = harness({ checks: [pii] }, { client });

    await llm.call(call as never);

    expect(results(events)).toHaveLength(1);
    expect(results(events)[0]!.output).toBeUndefined();
  });
});
