import { describe, expect, it } from 'vitest';

import { isWhole, readJson } from '../../../../src/internal/segments/jsonState.utils.js';
import { declareJson, jsonViewOf } from '../../../../src/internal/segments/jsonView.utils.js';

/** Where `MARK` is found in a document that stops in the middle of a string holding `content`. */
function markIn(content: string) {
  const segment = {
    text: `{"s":${JSON.stringify(content).slice(0, -1)}`,
    source: 'output' as const,
  };
  declareJson(segment);
  const view = jsonViewOf(segment)!;
  const at = view.text.indexOf('MARK');
  return view.locate(at, at + 4);
}

describe('a string that is still arriving', () => {
  it.each([
    '["MARK',
    '{"a":1,"MARK',
    '[[1,{"a":[]},true,null,-2.5e+3],"MARK',
    '{"a":{},"b":"MARK',
    '["a", tru, "MARK'.replace('tru', 'true'),
  ])('is read as JSON when it can be its start: %s', (content) => {
    expect(markIn(content)?.depth).toBe(2);
  });

  it.each([
    '[x] MARK',
    '{"a" {"MARK',
    '["a"] MARK',
    '["a" "MARK',
    '["a": "MARK',
    '{"a", "MARK',
    '{"a" "b" MARK',
    '[1 {"MARK',
    '[1,,"MARK',
    '["a"},"MARK',
    '["a\\\nMARK',
    'see [MARK',
  ])('is read as text when it cannot: %s', (content) => {
    expect(markIn(content)?.depth ?? 1).toBe(1);
  });

  it('keeps its place after a surrogate pair written as two escapes', () => {
    const text = '{"a":"\\ud83d\\ude00 MARK"}';
    const view = jsonViewOf({ text, source: 'output' })!;
    const at = view.text.indexOf('MARK');
    const span = view.locate(at, at + 4)!;
    expect(text.slice(span.start, span.end)).toBe('MARK');
  });
});

describe('an escape that JSON does not have', () => {
  it.each(['\\q', '\\u12'])('stays as it is written: %s', (escape) => {
    const segment = { text: `{"a":"MARK ${escape}"}`, source: 'output' } as const;
    declareJson(segment);
    expect(jsonViewOf(segment)!.text).toBe(segment.text);
  });
});

describe('readJson', () => {
  const pieces = [
    ...[
      '{',
      '}',
      '[',
      ']',
      ':',
      ',',
      '"',
      '"a"',
      '"a":',
      ' ',
      '\n',
      '\u00a0',
      '\\',
      '\\n',
      '\\u00e9',
    ],
    ...['\\u1', '\\q', '1', '-', '0', '.5', 'e', 'E+2', 'true', 'nul', 'l', 'x', '[1,', '{"k":'],
  ];

  it('agrees with JSON.parse, in one read and in two', () => {
    let state = 7;
    const rnd = (below: number) => (state = (state * 48271) % 2147483647) % below;
    let whole = 0;
    for (let run = 0; run < 60_000; run++) {
      let text = rnd(2) === 0 ? '[' : '{';
      for (let left = rnd(7); left > 0; left--) text += pieces[rnd(pieces.length)];
      if (rnd(2) === 0) text += text.startsWith('[') ? ']' : '}';
      let valid = true;
      try {
        JSON.parse(text);
      } catch {
        valid = false;
      }
      const read = readJson(text);
      expect(read !== undefined && isWhole(read), text).toBe(valid);
      if (!valid) continue;
      whole++;

      for (let cut = 0; cut <= text.length; cut++) {
        const start = readJson(text.slice(0, cut));
        // A cut is never made inside an escape.
        if (start === undefined || /\\(?:u.{0,3})?$/.test(text.slice(0, cut))) continue;
        expect(readJson(text.slice(cut), start), `${text} at ${cut}`).toEqual(read);
      }
    }
    expect(whole).toBeGreaterThan(500);
  });

  it.each(['["a\\', '["a\\u', '["a\\u12', '["a", tr', '["a", -1.', '["a", 1e'])(
    'takes %s for a start of JSON',
    (text) => {
      expect(readJson(text)).toBeDefined();
    },
  );
});
