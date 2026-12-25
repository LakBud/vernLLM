import { describe, expect, it } from 'vitest';

import { redact, stream } from '../reviewStream.js';

describe('streamed JSON held in a string, cut inside an escape', () => {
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
