import { describe, expect, it } from 'vitest';

import { card, redact, stream } from '../reviewStream.js';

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
