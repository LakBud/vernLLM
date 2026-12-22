import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import {
  guardMiddleware,
  keywords,
  patterns,
  type Check,
  type Detector,
  type GuardOptions,
  type GuardResult,
} from '../../src/index.js';
import { captureLogger, harness, lastUserText, serverError } from '../helpers.js';

import type { WireMessage } from 'vern-llm';

const email: Check = { id: 'pii', detect: patterns(['email']), action: 'redact' };
const tokenOf = (text: string) => /x[0-9a-f]{6}@redacted\.invalid/.exec(text)?.[0];

function resultOf(events: { name: string; data: unknown }[]): GuardResult {
  const results = events.filter((event) => event.name === 'guard.result');
  expect(results).toHaveLength(1);
  return results[0]!.data as GuardResult;
}

/** Finds `part` wherever it is, as `label`, for spans that overlap on purpose. */
const finds =
  (part: string, label: string): Detector =>
  (segments) =>
    segments.flatMap((segment, index) => {
      const start = segment.text.indexOf(part);
      return start < 0 ? [] : [{ segment: index, start, end: start + part.length, label }];
    });
// `jane@acm` and `acme.com` overlap: dropping the second piece would send `e.com`.
const overlapping: Check[] = [
  { id: 'head', detect: finds('jane@acm', 'head'), action: 'redact' },
  { id: 'tail', detect: finds('acme.com', 'tail'), action: 'redact' },
];

describe('redact', () => {
  it('sends no part of overlapping findings, and gives the value back', async () => {
    const { llm, primary } = harness(
      { checks: overlapping },
      {},
      { primary: (params) => `Noted ${lastUserText(params)}` },
    );

    const answer = await llm.call({ userContent: 'mail jane@acme.com!', jsonMode: false });

    expect(lastUserText(primary.calls[0]!)).toMatch(/^mail \[HEAD_[0-9a-f]{4}\]!$/);
    expect(answer).toBe('Noted mail jane@acme.com!');
  });

  it('masks an echo of overlapping masked values, from a target given them raw', async () => {
    const { llm } = harness(
      {
        checks: [
          {
            id: 'a',
            detect: finds('abc', 'head'),
            action: 'redact',
            restore: false,
            redactFor: () => false,
          },
          {
            id: 'b',
            detect: finds('cdef', 'tail'),
            action: 'redact',
            restore: false,
            redactFor: () => false,
          },
        ],
      },
      {},
      { primary: () => 'it said xabcdefx' },
    );

    const answer = await llm.call({ userContent: 'say abcdef', jsonMode: false });

    expect(answer).toMatch(/^it said x\[(HEAD|TAIL)\]x$/);
  });

  it('masks an echo of the masked part of an overlap, from a target given it raw', async () => {
    const { llm } = harness(
      {
        checks: [overlapping[0]!, { ...overlapping[1]!, restore: false, redactFor: () => false }],
      },
      {},
      { primary: () => 'it is acme.com' },
    );

    const answer = await llm.call({ userContent: 'mail jane@acme.com!', jsonMode: false });

    expect(answer).toBe('it is [TAIL]');
  });

  it('restores a value that is also part of its own token', async () => {
    const { llm } = harness(
      { checks: [{ id: 'kw', detect: keywords(['KEYWORD']), action: 'redact', label: 'keyword' }] },
      {},
      { primary: (params) => `it said ${lastUserText(params)}` },
    );

    const answer = await llm.call({ userContent: 'say KEYWORD', jsonMode: false });

    expect(answer).toBe('it said say KEYWORD');
  });

  it('shows the provider a token and gives the caller the value back', async () => {
    const { llm, primary, events } = harness(
      { checks: [email] },
      {},
      { primary: (params) => `I will write to ${tokenOf(lastUserText(params))}.` },
    );

    const answer = await llm.call({ userContent: 'mail jane@acme.com', jsonMode: false });

    expect(lastUserText(primary.calls[0]!)).not.toContain('jane@acme.com');
    expect(tokenOf(lastUserText(primary.calls[0]!))).toBeDefined();
    expect(answer).toBe('I will write to jane@acme.com.');
    expect(resultOf(events)).toMatchObject({
      outcome: 'redacted',
      input: { checks: { pii: { found: 1 } } },
      output: { restored: 1, unrestored: 0 },
    });
  });

  it('keeps the same value on the same token across calls', async () => {
    const { llm, primary } = harness({ checks: [email] });

    await llm.call({ userContent: 'jane@acme.com', jsonMode: false });
    await llm.call({ userContent: 'jane@acme.com', jsonMode: false });

    expect(lastUserText(primary.calls[0]!)).toBe(lastUserText(primary.calls[1]!));
  });

  it('does not restore what restore: false keeps out of the answer', async () => {
    const { llm } = harness(
      { checks: [{ ...email, restore: false }] },
      {},
      { primary: (params) => `to ${tokenOf(lastUserText(params))}` },
    );

    const answer = await llm.call({ userContent: 'jane@acme.com', jsonMode: false });

    expect(answer).toBe('to [EMAIL]');
  });

  it('redacts only for the targets redactFor picks, and again for a fallback', async () => {
    const { llm, primary, b } = harness(
      { checks: [{ ...email, redactFor: (ctx) => ctx.isFallbackAttempt }] },
      {},
      { primary: () => serverError() },
    );

    await llm.call({ userContent: 'jane@acme.com', jsonMode: false });

    // The primary target is trusted with the value; the fallback gets a token.
    expect(lastUserText(primary.calls[0]!)).toBe('jane@acme.com');
    expect(lastUserText(b.calls[0]!)).not.toContain('jane@acme.com');
    expect(tokenOf(lastUserText(b.calls[0]!))).toBeDefined();
  });

  it('does not change the history the caller passed', async () => {
    const { llm } = harness({ checks: [email] });
    const history = [
      { role: 'user' as const, content: 'jane@acme.com' },
      { role: 'assistant' as const, content: 'ok' },
    ];

    await llm.call({ userContent: 'again', history, jsonMode: false });

    expect(history[0]!.content).toBe('jane@acme.com');
  });
});

describe('redactFor that throws', () => {
  it('redacts, because the safe answer is to hide the value', async () => {
    const { llm, primary } = harness({
      checks: [
        {
          ...email,
          redactFor: () => {
            throw new Error('boom');
          },
        },
      ],
    });

    await llm.call({ userContent: 'jane@acme.com', jsonMode: false });

    expect(lastUserText(primary.calls[0]!)).not.toContain('jane@acme.com');
  });
});

describe('when the output gate itself fails', () => {
  const card: Check = { id: 'card', detect: patterns(['card']), action: 'redact', on: 'output' };
  const mask = (label: string) => {
    if (label === 'card') throw new Error('mask broke');
    return `[${label.toUpperCase()}]`;
  };
  const answerer = (params: Parameters<typeof lastUserText>[0]) =>
    `to ${tokenOf(lastUserText(params))} card 4111 1111 1111 1111`;

  it('fails open with the values restored, never with tokens', async () => {
    const { llm } = harness(
      { checks: [email, card], onError: 'open', mask } as never,
      {},
      { primary: answerer },
    );

    const answer = await llm.call({ userContent: 'mail jane@acme.com', jsonMode: false });

    expect(answer).toContain('jane@acme.com');
    expect(answer).not.toContain('redacted.invalid');
  });

  it('fails open with a raw echo of a restore: false value still masked', async () => {
    const { llm } = harness(
      { checks: [{ ...email, restore: false }, card], onError: 'open', mask } as never,
      {},
      { primary: () => 'to jane@acme.com card 4111 1111 1111 1111' },
    );

    const answer = await llm.call({ userContent: 'mail jane@acme.com', jsonMode: false });

    expect(answer).toBe('to [EMAIL] card 4111 1111 1111 1111');
  });

  it('fails open with a plain answer untouched when there was nothing to restore', async () => {
    const { llm } = harness(
      { checks: [card], onError: 'open', mask } as never,
      {},
      { primary: () => 'card 4111 1111 1111 1111' },
    );

    await expect(llm.call({ userContent: 'hi', jsonMode: false })).resolves.toBe(
      'card 4111 1111 1111 1111',
    );
  });

  it('fails closed by default', async () => {
    const { llm } = harness({ checks: [email, card], mask } as never, {}, { primary: answerer });

    await expect(
      llm.call({ userContent: 'mail jane@acme.com', jsonMode: false }),
    ).rejects.toMatchObject({ code: 'content_blocked' });
  });
});

describe('a redact finding without a label', () => {
  const plain = (needle: string) => (segments: readonly { text: string }[]) =>
    segments.flatMap((segment, index) => {
      const at = segment.text.indexOf(needle);
      return at === -1 ? [] : [{ segment: index, start: at, end: at + needle.length }];
    });

  it('is tokenized under the label of its check, and comes back', async () => {
    const { llm, primary } = harness(
      { checks: [{ id: 'secret', detect: plain('hunter2'), action: 'redact' }] },
      {},
      { primary: (params) => `you said ${lastUserText(params)}` },
    );

    const answer = await llm.call({ userContent: 'my hunter2 here', jsonMode: false });

    expect(lastUserText(primary.calls[0]!)).toMatch(/\[SECRET_[0-9a-f]+\]/);
    expect(answer).toBe('you said my hunter2 here');
  });
});

describe('redact outside a call', () => {
  const phone = '+1 415 555 2671';
  const piiAndPhone: Check = { id: 'pii', detect: patterns(['email', 'phone']), action: 'redact' };
  const standalone = (options: Partial<GuardOptions> & Pick<GuardOptions, 'checks'>) =>
    guardMiddleware({ version: 'v1', logger: 'silent', ...options });
  // A name with quotes in it, which breaks JSON when it is put back raw.
  const quoted = 'Ann "Bee" Cole';
  const names: Detector = (segments) =>
    segments.flatMap((segment, index) => {
      const start = segment.text.indexOf(quoted);
      return start < 0
        ? []
        : [{ segment: index, start, end: start + quoted.length, label: 'name' }];
    });

  it('replaces values in text with tokens, and restore gives the text back exactly', async () => {
    const guard = standalone({ checks: [piiAndPhone] });
    const input = `mail jane@acme.com or call ${phone}`;

    const { text, session, result } = await guard.redact({ text: input });

    expect(text).not.toContain('jane@acme.com');
    expect(text).not.toContain(phone);
    expect(tokenOf(text!)).toBeDefined();
    expect(result.outcome).toBe('redacted');
    expect(guard.restore(text!, session)).toEqual({ text: input, restored: 2, unrestored: 0 });
  });

  it('replaces values in messages and tool call arguments, and json keeps arguments valid', async () => {
    const guard = standalone({
      checks: [piiAndPhone, { id: 'names', detect: names, action: 'redact' }],
    });
    const messages: WireMessage[] = [
      { role: 'user', content: `Book a table for ${quoted}` },
      {
        role: 'assistant',
        tool_calls: [
          {
            id: 't1',
            type: 'function',
            function: { name: 'mail', arguments: JSON.stringify({ to: 'jane@acme.com' }) },
          },
        ],
      },
    ];

    const { messages: sent, session } = await guard.redact({ messages });

    const args = (sent![1] as { tool_calls: { function: { arguments: string } }[] }).tool_calls[0]!
      .function.arguments;
    expect(args).not.toContain('jane@acme.com');
    expect(JSON.parse(guard.restore(args, session, { json: true }).text)).toEqual({
      to: 'jane@acme.com',
    });

    // The model calls a tool with the name, which holds quotes.
    const nameToken = /\[NAME_[0-9a-f]+\]/.exec(sent![0]!.content as string)![0];
    const answer = JSON.stringify({ guest: nameToken });
    expect(JSON.parse(guard.restore(answer, session, { json: true }).text)).toEqual({
      guest: quoted,
    });
    expect(() => JSON.parse(guard.restore(answer, session).text)).toThrow(SyntaxError);
  });

  it('replaces overlapping findings as one, and masks the whole when one check masks', async () => {
    const guard = standalone({ checks: overlapping });
    const masking = standalone({
      checks: [overlapping[0]!, { ...overlapping[1]!, restore: false }],
    });

    const { text, session } = await guard.redact({ text: 'mail jane@acme.com!' });
    const masked = await masking.redact({ text: 'mail jane@acme.com!' });

    expect(text).toMatch(/^mail \[HEAD_[0-9a-f]{4}\]!$/);
    // The merged value, and each finding on its own so an echo of just one is known.
    expect(session.tokens).toBe(3);
    expect(guard.restore(text!, session).text).toBe('mail jane@acme.com!');
    expect(masking.restore(masked.text!, masked.session).text).toBe('mail [TAIL]!');
    expect(masking.restore('it is acme.com', masked.session).text).toBe('it is [TAIL]');
  });

  it('masks a restore: false value shaped like a token, which was never issued', async () => {
    const guard = standalone({
      checks: [
        { id: 'note', detect: finds('[NOTE_abcd]', 'note'), action: 'redact', restore: false },
      ],
    });

    const { text, session } = await guard.redact({ text: 'ref [NOTE_abcd]' });

    expect(text).not.toContain('[NOTE_abcd]');
    expect(guard.restore('ref [NOTE_abcd]', session).text).toBe('ref [NOTE]');
  });

  it('masks an escaped newline inside JSON, and leaves a literal backslash n alone', async () => {
    const value = '\nsecret';
    const guard = standalone({
      checks: [{ id: 'secret', detect: finds(value, 'secret'), action: 'redact', restore: false }],
    });
    const { session } = await guard.redact({ text: `x${value}` });

    const escaped = guard.restore(JSON.stringify({ a: value }), session, { json: true }).text;
    // A literal backslash, then the value: the escape before it is finished.
    const after = guard.restore(JSON.stringify({ a: `\\${value}` }), session, { json: true }).text;
    const literal = guard.restore(JSON.stringify({ a: '\\nsecret' }), session, { json: true }).text;

    expect(JSON.parse(escaped)).toEqual({ a: '[SECRET]' });
    expect(JSON.parse(after)).toEqual({ a: '\\[SECRET]' });
    expect(JSON.parse(literal)).toEqual({ a: '\\nsecret' });

    // A value that restores is not found inside an escape either, so none is counted as restored.
    const open = standalone({
      checks: [{ id: 'secret', detect: finds(value, 'secret'), action: 'redact' }],
    });
    const kept = await open.redact({ text: `x${value}` });
    const echoed = JSON.stringify({ a: '\\nsecret' });
    expect(open.restore(echoed, kept.session, { json: true })).toEqual({
      text: echoed,
      restored: 0,
      unrestored: 0,
    });
  });

  it('masks an echo inside JSON however it is escaped, and leaves other escapes valid', async () => {
    const guard = standalone({
      checks: [{ id: 'secret', detect: finds('a/b', 'secret'), action: 'redact', restore: false }],
    });
    const emoji = standalone({
      checks: [{ id: 'face', detect: finds('hi 😀', 'face'), action: 'redact', restore: false }],
    });
    const { session } = await guard.redact({ text: 'x a/b' });
    const faces = await emoji.redact({ text: 'x hi 😀' });
    const restore = (text: string) => guard.restore(text, session, { json: true }).text;

    for (const spelled of [
      String.raw`a\/b`,
      String.raw`\u0061/b`,
      String.raw`\u0061\u002F\u0062`,
    ]) {
      expect(JSON.parse(restore(`{"k":"${spelled}"}`))).toEqual({ k: '[SECRET]' });
    }
    expect(
      JSON.parse(
        emoji.restore(String.raw`{"k":"hi \ud83d\ude00"}`, faces.session, { json: true }).text,
      ),
    ).toEqual({ k: '[FACE]' });
    // A value with a backslash is found only as JSON writes it: `\b` alone is another character.
    const slash = standalone({
      checks: [
        { id: 'path', detect: finds(String.raw`a\b`, 'path'), action: 'redact', restore: false },
      ],
    });
    const paths = await slash.redact({ text: String.raw`x a\b` });
    expect(
      slash.restore(String.raw`{"k":"a\b","j":"a\\b"}`, paths.session, { json: true }).text,
    ).toBe(String.raw`{"k":"a\b","j":"[PATH]"}`);
    // An escape JSON does not have is left as it was, and so is everything else.
    expect(restore(String.raw`{"k":"\x and \u00e9"}`)).toBe(String.raw`{"k":"\x and é"}`);
    // After one, and after half a surrogate pair, the value is still found.
    expect(restore(String.raw`{"k":"\uZZZZ \u0061/b"}`)).toBe(String.raw`{"k":"\uZZZZ [SECRET]"}`);
    expect(restore(String.raw`{"k":"\ud83da/b"}`)).toBe(String.raw`{"k":"\ud83d[SECRET]"}`);
    expect(restore(String.raw`{"k":"\ud83d and \u0061/b"}`)).toBe(
      String.raw`{"k":"\ud83d and [SECRET]"}`,
    );
  });

  it('keeps a value masked by a later turn masked inside a longer value, as echo or token', async () => {
    const guard = standalone({
      checks: [{ id: 'm', detect: finds('jane@acme.com', 'email'), action: 'redact' }],
    });
    const first = await guard.redact({ text: 'jane@acme.com' });

    guard.update({
      version: 'v2',
      checks: [{ id: 'd', detect: finds('acme.com', 'domain'), action: 'redact', restore: false }],
    });
    await guard.redact({ text: 'acme.com', session: first.session });

    expect(guard.restore('to jane@acme.com', first.session).text).toBe('to jane@[DOMAIN]');
    // A token given out before for the longer value, as from history, is masked inside too.
    expect(guard.restore(first.text!, first.session).text).toBe('jane@[DOMAIN]');
  });

  it('masks overlapping values later turns mask, inside an earlier token and in echoes', async () => {
    const guard = standalone({
      checks: [{ id: 'all', detect: finds('abcdef', 'all'), action: 'redact' }],
    });
    const first = await guard.redact({ text: 'x abcdef' });

    guard.update({
      version: 'v2',
      checks: [
        { id: 'a', detect: finds('abc', 'head'), action: 'redact', restore: false },
        { id: 'b', detect: finds('cdef', 'tail'), action: 'redact', restore: false },
        { id: 'c', detect: finds('de', 'inner'), action: 'redact', restore: false },
      ],
    });
    await guard.redact({ text: 'abc', session: first.session });
    await guard.redact({ text: 'cdef', session: first.session });
    await guard.redact({ text: 'de', session: first.session });

    // `abc` and `cdef` overlap on `c`, and `de` sits inside `cdef`: no part of any is left out.
    expect(guard.restore(first.text!, first.session).text).toBe('x [HEAD]');
    expect(guard.restore('x abcdef', first.session).text).toBe('x [HEAD]');
    expect(
      JSON.parse(
        guard.restore(JSON.stringify({ k: 'abcdef' }), first.session, { json: true }).text,
      ),
    ).toEqual({ k: '[HEAD]' });
  });

  it('masks a value that holds a token the session already gave out, whole', async () => {
    const guard = standalone({ checks: [email] });
    const first = await guard.redact({ text: 'mail jane@acme.com' });
    const token = tokenOf(first.text!)!;
    const secret = `code 7 ${token} 9`;

    guard.update({
      version: 'v2',
      checks: [{ id: 'm', detect: finds(secret, 'secret'), action: 'redact', restore: false }],
    });
    await guard.redact({ text: `keep ${secret}`, session: first.session });

    expect(guard.restore(`it is ${secret}`, first.session).text).toBe('it is [SECRET]');
    // The token alone is still the address it stood for.
    expect(guard.restore(`to ${token}`, first.session).text).toBe('to jane@acme.com');
  });

  it('masks a value that a later turn masks under another label, in echoes and old tokens', async () => {
    const guard = standalone({
      checks: [{ id: 'a', detect: finds('jane@acme.com', 'first'), action: 'redact' }],
    });
    const first = await guard.redact({ text: 'jane@acme.com' });

    guard.update({
      version: 'v2',
      checks: [
        { id: 'b', detect: finds('jane@acme.com', 'second'), action: 'redact', restore: false },
      ],
    });
    await guard.redact({ text: 'jane@acme.com', session: first.session });

    expect(guard.restore('to jane@acme.com', first.session).text).toBe('to [SECOND]');
    // An answer may still hold the earlier token, from history: masking wins there too.
    expect(guard.restore(first.text!, first.session).text).toBe('[SECOND]');
  });

  it('restores a value that is also part of its own token', async () => {
    const guard = standalone({
      checks: [{ id: 'kw', detect: keywords(['KEYWORD']), action: 'redact', label: 'keyword' }],
    });

    const { text, session } = await guard.redact({ text: 'say KEYWORD' });

    expect(text).toMatch(/^say \[KEYWORD_[0-9a-f]{4}\]$/);
    expect(guard.restore(`it said ${text}`, session).text).toBe('it said say KEYWORD');
  });

  it('masks a masked value that is also part of its own token, and keeps the token whole', async () => {
    const guard = standalone({
      checks: [
        {
          id: 'kw',
          detect: keywords(['KEYWORD']),
          action: 'redact',
          label: 'keyword',
          restore: false,
        },
      ],
    });

    const { text, session } = await guard.redact({ text: 'say KEYWORD' });

    expect(guard.restore(`it said ${text}`, session).text).toBe('it said say [KEYWORD]');
  });

  it('masks an escaped echo of a restore: false value inside JSON, and keeps it valid', async () => {
    const value = String.raw`a"b\c`;
    const guard = standalone({
      checks: [{ id: 'secret', detect: finds(value, 'secret'), action: 'redact', restore: false }],
    });
    const { session } = await guard.redact({ text: `keep ${value}` });

    const echoed = JSON.stringify({ name: value, other: 'x' });
    const restored = guard.restore(echoed, session, { json: true }).text;

    expect(restored).not.toContain('a\\"b');
    expect(JSON.parse(restored)).toEqual({ name: '[SECRET]', other: 'x' });
  });

  it('returns the messages it checked, even if the caller changes them during the scan', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const slow: Detector = async (segments, ctx) => {
      await pending;
      return finds('jane@acme.com', 'email')(segments, ctx);
    };
    const guard = standalone({ checks: [{ id: 'pii', detect: slow, action: 'redact' }] });
    const messages: WireMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'mail jane@acme.com' },
    ];

    const redacting = guard.redact({ messages });
    messages[0]!.content = 'secret bob@acme.com';
    release();
    const { messages: sent } = await redacting;

    expect(sent![0]).toEqual({ role: 'user', content: 'hello' });
    expect(sent![1]!.content).not.toContain('jane@acme.com');
  });

  it('leaves earlier tokens as they were when a mask throws', async () => {
    const guard = standalone({
      checks: [email],
      // The email mask is made first, then the second mask throws.
      mask: (label) => {
        if (label !== 'email') throw new RangeError('no mask');
        return `[${label}]`;
      },
    });
    const { text, session } = await guard.redact({ text: 'jane@acme.com' });

    guard.update({
      version: 'v2',
      checks: [
        { ...email, restore: false },
        { id: 'boom', detect: keywords(['boom']), action: 'redact', restore: false },
      ],
    });
    await expect(guard.redact({ text: 'jane@acme.com boom', session })).rejects.toThrow(RangeError);

    expect(session.tokens).toBe(1);
    expect(guard.restore(text!, session).text).toBe('jane@acme.com');
  });

  it('leaves earlier tokens as they were when the mask of an overlapped finding throws', async () => {
    const guard = standalone({
      checks: [email],
      // The merged piece and its first finding mask as email, then the tail mask throws.
      mask: (label) => {
        if (label !== 'email') throw new RangeError('no mask');
        return `[${label}]`;
      },
    });
    const { text, session } = await guard.redact({ text: 'jane@acme.com' });

    guard.update({
      version: 'v2',
      checks: [
        { ...email, restore: false },
        { id: 'tail', detect: finds('acme.com', 'tail'), action: 'redact', restore: false },
      ],
    });
    await expect(guard.redact({ text: 'jane@acme.com', session })).rejects.toThrow(RangeError);

    expect(guard.restore(text!, session).text).toBe('jane@acme.com');
  });

  it('does not change the messages it was given', async () => {
    const guard = standalone({ checks: [piiAndPhone] });
    const messages: WireMessage[] = [{ role: 'user', content: 'mail jane@acme.com' }];
    const before = structuredClone(messages);

    const { messages: sent } = await guard.redact({ messages });

    expect(messages).toEqual(before);
    expect(sent).not.toBe(messages);

    // Nothing found: still a new array, so changing the array cannot change the caller's.
    const clean: WireMessage[] = [{ role: 'user', content: 'hi' }];
    const { messages: same } = await guard.redact({ messages: clean });
    expect(same).toEqual(clean);
    expect(same).not.toBe(clean);
  });

  it('gives a restore: false value back as its mask, also when the answer echoes it raw', async () => {
    const guard = standalone({ checks: [{ ...email, restore: false }] });

    const { text, session } = await guard.redact({ text: 'mail jane@acme.com' });

    expect(guard.restore(`to ${tokenOf(text!)}`, session).text).toBe('to [EMAIL]');
    expect(guard.restore('to jane@acme.com', session).text).toBe('to [EMAIL]');
    // A raw echo before a token, and one after it.
    expect(guard.restore(`jane@acme.com, ${tokenOf(text!)}, jane@acme.com`, session).text).toBe(
      '[EMAIL], [EMAIL], [EMAIL]',
    );
  });

  it('gives no text when blocked, and keeps no value of the blocked input', async () => {
    const guard = standalone({
      checks: [email, { id: 'secrets', detect: patterns(['secrets']), action: 'block' }],
    });

    const output = await guard.redact({ text: 'jane@acme.com AKIAIOSFODNN7EXAMPLE' });

    expect(output.result.outcome).toBe('blocked');
    expect(output.text).toBeUndefined();
    expect(output.messages).toBeUndefined();
    expect(output.session.tokens).toBe(0);
  });

  it('never asks redactFor, and redacts anyway', async () => {
    const refuses = vi.fn(() => false);
    const throws = vi.fn((): boolean => {
      throw new Error('no target here');
    });
    const guard = standalone({
      checks: [
        { ...email, redactFor: refuses },
        { id: 'phone', detect: patterns(['phone']), action: 'redact', redactFor: throws },
      ],
    });

    const { text } = await guard.redact({ text: `jane@acme.com ${phone}` });

    expect(refuses).not.toHaveBeenCalled();
    expect(throws).not.toHaveBeenCalled();
    expect(text).not.toContain('jane@acme.com');
    expect(text).not.toContain(phone);
  });

  it('keeps one token per value across turns of one session, and restores every turn', async () => {
    const guard = standalone({ checks: [piiAndPhone] });

    const first = await guard.redact({ text: 'mail jane@acme.com' });
    const second = await guard.redact({
      text: `mail jane@acme.com or ${phone}`,
      session: first.session,
    });

    expect(second.session).toBe(first.session);
    expect(tokenOf(second.text!)).toBe(tokenOf(first.text!));
    expect(first.session.tokens).toBe(2);
    expect(guard.restore(first.text!, second.session).text).toBe('mail jane@acme.com');
  });

  it('gives two sessions the same token for a value, and each restores only its own', async () => {
    const guard = standalone({ checks: [email] });

    const a = await guard.redact({ text: 'jane@acme.com' });
    const b = await guard.redact({ text: 'bob@acme.com' });
    const same = await guard.redact({ text: 'jane@acme.com' });

    expect(same.text).toBe(a.text);
    expect(guard.restore(`${a.text} ${b.text}`, a.session)).toEqual({
      text: `jane@acme.com ${b.text}`,
      restored: 1,
      unrestored: 1,
    });
  });

  it('refuses a session from another guard or any other value, before any detector runs', async () => {
    const detect = vi.fn<Detector>(() => []);
    const guard = standalone({ checks: [{ id: 'pii', detect, action: 'redact' }] });
    const { session: foreign } = await standalone({ checks: [email] }).redact({ text: 'x' });

    for (const session of [foreign, { tokens: 0 }, 'session' as never]) {
      await expect(guard.redact({ text: 'x', session })).rejects.toThrow(
        new TypeError('guardMiddleware: session must come from redact on this guard'),
      );
      expect(() => guard.restore('x', session)).toThrow(TypeError);
    }
    expect(detect).not.toHaveBeenCalled();
  });

  it('shows only a count when a session is logged', async () => {
    const guard = standalone({ checks: [piiAndPhone] });

    const { session } = await guard.redact({ text: `jane@acme.com ${phone}` });

    expect(JSON.stringify(session)).toBe('{"tokens":2}');
    expect(inspect(session, { showHidden: true, depth: Infinity })).not.toMatch(/jane|415/);
  });

  it('rejects bad input with a TypeError naming the field, never the value', async () => {
    const { logger, errors } = captureLogger();
    const guard = standalone({ checks: [email], logger });
    const cases: [unknown, string][] = [
      [{ text: 'jane@acme.com', messages: [] }, 'redact needs text or messages'],
      [{}, 'redact needs text or messages'],
      [null, 'redact needs an object'],
      [{ text: 42 }, 'redact text must be a string'],
      [{ messages: 'jane@acme.com' }, 'redact messages must be an array'],
      [{ messages: [null] }, 'redact messages must be an array of objects'],
      [{ messages: ['jane@acme.com'] }, 'redact messages must be an array of objects'],
      [
        { messages: [{ role: 'user', content: () => 'jane' }] },
        'redact messages must be plain data',
      ],
      [{ text: 'x', context: ['jane@acme.com'] }, 'redact context must be an object'],
      [{ text: 'x', context: null }, 'redact context must be an object'],
    ];

    for (const [input, message] of cases) {
      const error: unknown = await guard.redact(input as never).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain('jane');
    }
    // A caller's mistake is not a failure of the guard, so nothing is logged.
    expect(errors()).toEqual([]);
    const { session } = await guard.redact({ text: 'x' });
    expect(() => guard.restore(42 as never, session)).toThrow('restore text must be a string');
    expect(() => guard.restore('x', session, null as never)).toThrow(
      'restore options must be an object',
    );
    expect(() => guard.restore('x', session, { json: 'yes' as never })).toThrow(
      'restore json must be a boolean',
    );
  });

  it('rejects when the guard itself fails, and logs only the kind of error', async () => {
    const { logger, errors, everything } = captureLogger();
    const guard = standalone({
      checks: [{ ...email, restore: false }],
      logger,
      mask: (label) => {
        if (label === 'email') throw new RangeError('cannot mask jane@acme.com');
        return `[${label}]`;
      },
    });

    await expect(guard.redact({ text: 'jane@acme.com' })).rejects.toThrow(RangeError);

    expect(errors()).toEqual(['[VernLLM] guard: redact failed']);
    expect(everything()).not.toContain('jane');
  });

  it('gives the result evaluate gives for the same input', async () => {
    const checks: Check[] = [
      { id: 'label', detect: keywords(['refund']) },
      email,
      { id: 'audit', detect: keywords(['x']), action: 'block', mode: 'audit' },
    ];
    const messages: WireMessage[] = [{ role: 'user', content: 'refund x to jane@acme.com' }];
    // Fresh guards, so neither answers from the other's memo. Time spent differs run to run.
    const timeless = (result: GuardResult) =>
      JSON.parse(JSON.stringify(result, (key, value: unknown) => (key === 'ms' ? 0 : value)));

    const { result } = await standalone({ checks }).redact({ messages });
    const evaluated = await standalone({ checks }).evaluate({ messages });

    expect(timeless(result)).toEqual(timeless(evaluated));
    expect(result).toMatchObject({ outcome: 'redacted', labels: ['label', 'pii'] });
    expect(result.input.audit).toEqual({ audit: 'block' });
  });

  it('runs a parallel block check before it returns', async () => {
    const guard = standalone({
      checks: [email, { id: 'p', detect: keywords(['secret']), action: 'block', parallel: true }],
    });

    const output = await guard.redact({ text: 'jane@acme.com secret' });

    expect(output.result).toMatchObject({
      outcome: 'blocked',
      input: { checks: { p: { found: 1 } } },
    });
    expect(output.text).toBeUndefined();
  });

  it('passes context to when', async () => {
    const guard = standalone({
      checks: [{ ...email, when: (ctx) => ctx.context?.tenantId === 'acme' }],
    });

    const acme = await guard.redact({ text: 'jane@acme.com', context: { tenantId: 'acme' } });
    const other = await guard.redact({ text: 'jane@acme.com', context: { tenantId: 'other' } });

    expect(acme.text).not.toContain('jane@acme.com');
    expect(other.text).toBe('jane@acme.com');
  });
});

describe('a card number with digits after it', () => {
  const card: Check = { id: 'card', detect: patterns(['card']), action: 'redact' };
  const sent = async (text: string) =>
    (await guardMiddleware({ version: '1', checks: [card] }).redact({ text })).text!.replace(
      /\[CARD_[0-9a-f]{4}\]/g,
      '#',
    );

  it.each([
    ['4111 1111 1111 1111 12/27 123', '# 12/27 123'],
    ['4111111111111111 123', '# 123'],
    ['4111-1111-1111-1111 12-27', '# 12-27'],
    ['378282246310005 4111 1111 1111 1111', '# #'],
    ['4222222222222 12345', '# 12345'],
  ])('is still found: %s', async (text, expected) => {
    expect(await sent(text)).toBe(expected);
  });

  it.each([
    // No digit group ends where the card would.
    '41111111111111110000',
    '411111111111111112',
    // Twelve digits pass the checksum but are too few.
    '4111 1111 1117 99',
    '4111 1111 1111 1112 12/27',
    // Passes the checksum, but only as a guess, and no card starts with a 1.
    '12 1111 1111 1111 1117',
    '1111 1111 1111 1117 12',
  ])('is not made up from %s', async (text) => {
    expect(await sent(text)).toBe(text);
  });
});
