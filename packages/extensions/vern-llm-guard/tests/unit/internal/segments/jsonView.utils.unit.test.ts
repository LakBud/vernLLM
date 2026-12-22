import { describe, expect, it } from 'vitest';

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
