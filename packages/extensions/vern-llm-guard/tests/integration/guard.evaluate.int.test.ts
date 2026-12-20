import { describe, expect, it, vi } from 'vitest';

import {
  guardMiddleware,
  keywords,
  patterns,
  type Check,
  type Detector,
  type Finding,
  type ImageDetector,
} from '../../src/index.js';
import { harness } from '../helpers.js';

const pii: Check = { id: 'pii', detect: patterns(['email']) };
const secrets: Check = { id: 'secrets', detect: patterns(['secrets']), action: 'block' };
const awsKey = 'AKIAIOSFODNN7EXAMPLE';

describe('evaluate', () => {
  it('gives the result a call would have, and makes no call', async () => {
    const { guard, primary } = harness({ checks: [pii, secrets] });

    const result = await guard.evaluate({
      messages: [{ role: 'user', content: 'write to jane@acme.com' }],
    });

    expect(result).toMatchObject({
      v: 1,
      version: 'v1',
      outcome: 'labeled',
      labels: ['pii'],
      input: { checks: { pii: { found: 1, kinds: ['email'] }, secrets: { found: 0 } } },
    });
    expect(result.output).toBeUndefined();
    expect(primary.calls).toHaveLength(0);
  });

  it('treats text as a user message, and reports a block', async () => {
    const { guard } = harness({ checks: [pii, secrets] });

    const result = await guard.evaluate({ text: `key ${awsKey}` });

    expect(result).toMatchObject({
      outcome: 'blocked',
      input: { checks: { secrets: { found: 1 } } },
    });
  });

  it('reports redact as redacted, and audit checks as what they would do', async () => {
    const { guard } = harness({
      checks: [
        { id: 'r', detect: patterns(['email']), action: 'redact' },
        { id: 'a', detect: keywords(['x']), action: 'block', mode: 'audit' },
      ],
    });

    const result = await guard.evaluate({ text: 'jane@acme.com and x' });

    expect(result.outcome).toBe('redacted');
    expect(result.input.audit).toEqual({ a: 'block' });
  });

  it("checks an answer with phase 'output', against the checks on output only", async () => {
    const out: Check = { id: 'out', detect: keywords(['hunter2']), action: 'block', on: 'output' };
    const { guard } = harness({ checks: [pii, out] });

    const clean = await guard.evaluate({ text: 'jane@acme.com', phase: 'output' });
    const bad = await guard.evaluate({ text: 'the word is hunter2', phase: 'output' });

    expect(clean.outcome).toBe('passed');
    expect(clean.output).toMatchObject({
      checks: { out: { found: 0 } },
      restored: 0,
      unrestored: 0,
    });
    expect(bad).toMatchObject({ outcome: 'blocked', output: { checks: { out: { found: 1 } } } });
  });

  it('runs a check that is marked parallel too, and reads the context for when', async () => {
    const detect = vi.fn<Detector>(() => [{ segment: 0 }]);
    const { guard } = harness({
      checks: [
        {
          id: 'p',
          detect,
          action: 'block',
          parallel: true,
          when: (ctx) => (ctx.context as { tenant?: string } | undefined)?.tenant === 'acme',
        },
      ],
    });

    expect((await guard.evaluate({ text: 'x' })).outcome).toBe('passed');
    expect((await guard.evaluate({ text: 'x', context: { tenant: 'acme' } })).outcome).toBe(
      'blocked',
    );
  });

  it('says labels are unknown when a labeling check cannot answer', async () => {
    const broken: Detector = () => {
      throw new Error('boom');
    };
    const { guard } = harness({ checks: [{ id: 'b', detect: broken }] });

    const result = await guard.evaluate({ text: 'x' });

    expect(result.labels).toBeUndefined();
    expect(result.input.errors).toEqual([{ check: 'b', name: 'Error' }]);
  });

  it.each([
    ['neither', {}],
    ['both', { text: 'a', messages: [{ role: 'user' as const, content: 'a' }] }],
    [
      'messages for output',
      { messages: [{ role: 'user' as const, content: 'a' }], phase: 'output' as const },
    ],
    ['a bad phase', { text: 'a', phase: 'both' as never }],
  ])('rejects %s', async (_name, input) => {
    const { guard } = harness({ checks: [] });

    await expect(guard.evaluate(input)).rejects.toThrow(/^guardMiddleware: evaluate/);
  });

  it('rejects something that is not an object', async () => {
    const { guard } = harness({ checks: [] });
    await expect(guard.evaluate(null as never)).rejects.toThrow(/evaluate needs an object/);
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

describe('redactText', () => {
  const checks: Check[] = [
    { id: 'pii', detect: patterns(['email']), action: 'redact' },
    secrets,
    { id: 'label', detect: keywords(['project-x']) },
    { id: 'audit', detect: keywords(['audited']), action: 'block', mode: 'audit' },
  ];

  it('masks what redact and block checks find, wherever they are pointed', () => {
    const { guard } = harness({ checks });

    expect(guard.redactText(`mail jane@acme.com with ${awsKey}`)).toBe(
      'mail [EMAIL] with [SECRETS]',
    );
    expect(guard.redactText('mail jane@acme.com')).toBe('mail [EMAIL]');
  });

  it('leaves alone what only labels or only audits, and text with nothing in it', () => {
    const { guard } = harness({ checks });

    expect(guard.redactText('project-x is audited')).toBe('project-x is audited');
    expect(guard.redactText('')).toBe('');
  });

  it('masks overlapping findings as one, so no part of either is left', () => {
    const guard = guardMiddleware({
      version: 'v1',
      logger: 'silent',
      checks: [
        { id: 'head', detect: finds('jane@acm', 'head'), action: 'redact' },
        { id: 'tail', detect: finds('acme.com', 'tail'), action: 'redact' },
      ],
    });

    expect(guard.redactText('mail jane@acme.com!')).toBe('mail [HEAD]!');
  });

  it('skips a check that answers with a promise, because it must be synchronous', () => {
    const slow: Detector = async () => [{ segment: 0, start: 0, end: 1 }];
    const { guard } = harness({ checks: [{ id: 's', detect: slow, action: 'block' }] });

    expect(guard.redactText('abc')).toBe('abc');
  });

  it('masks the whole text when a check that must not fail breaks, or finds something unlocated', () => {
    const broken: Detector = () => {
      throw new Error('boom');
    };
    const unlocated: Detector = () => [{ segment: 0 }];
    const closed = harness({ checks: [{ id: 'b', detect: broken, action: 'block' }] });
    const open = harness({
      checks: [{ id: 'b', detect: broken, action: 'block', onError: 'open' }],
    });
    const where = harness({ checks: [{ id: 'u', detect: unlocated, action: 'redact' }] });

    expect(closed.guard.redactText('secret')).toBe('[REDACTED]');
    expect(open.guard.redactText('secret')).toBe('secret');
    expect(where.guard.redactText('secret')).toBe('[REDACTED]');
  });

  it('follows an update', () => {
    const { guard } = harness({ checks: [] });
    expect(guard.redactText('jane@acme.com')).toBe('jane@acme.com');

    guard.update({
      version: 'v2',
      checks: [{ id: 'pii', detect: patterns(['email']), action: 'redact' }],
    });

    expect(guard.redactText('jane@acme.com')).toBe('[EMAIL]');
  });
});

describe('evaluate with images', () => {
  const messages = [
    {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'is this ok' },
        { type: 'image' as const, data: 'VIOLENT', mimeType: 'image/png' },
        { type: 'image' as const, data: 'calm', mimeType: 'image/png' },
      ],
    },
  ];
  const violent: ImageDetector = Object.assign(
    (segments: Parameters<ImageDetector>[0]): Finding[] =>
      segments.flatMap((segment, index): Finding[] =>
        'image' in segment && segment.image.data === 'VIOLENT'
          ? [{ segment: index, label: 'violent' }]
          : [],
      ),
    { images: true as const },
  );

  it('reads the images of a request with a check that takes them', async () => {
    const { guard } = harness({ checks: [{ id: 'pic', detect: violent, action: 'block' }] });

    const result = await guard.evaluate({ messages });

    expect(result).toMatchObject({
      outcome: 'blocked',
      input: { checks: { pic: { found: 1 } }, unscanned: 0 },
    });
  });

  it('counts them as unscanned when no check takes them', async () => {
    const { guard } = harness({ checks: [pii] });

    expect((await guard.evaluate({ messages })).input.unscanned).toBe(2);
  });
});

describe('evaluate after restore', () => {
  it('flags an email token in an answer, and the address the user sent once it is restored', async () => {
    const guard = guardMiddleware({
      version: 'v1',
      logger: 'silent',
      checks: [
        { id: 'pii', detect: patterns(['email']), action: 'redact' },
        { id: 'leak', detect: patterns(['email']), on: 'output' },
      ],
    });
    const { text, session } = await guard.redact({ text: 'mail jane@acme.com' });
    const answer = `I will write to ${/x[0-9a-f]{6}@redacted\.invalid/.exec(text!)![0]}.`;

    // A token is shaped like an address on purpose, so a check on the answer finds it.
    const onTokens = await guard.evaluate({ text: answer, phase: 'output' });
    const restored = guard.restore(answer, session).text;
    const onValues = await guard.evaluate({ text: restored, phase: 'output' });

    expect(restored).toBe('I will write to jane@acme.com.');
    expect(onTokens.output!.checks.leak!.found).toBe(1);
    expect(onValues.output!.checks.leak!.found).toBe(1);
  });
});
