import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';

import { patterns, type Check } from '../../src/index.js';
import { createStreamClient, harness, type CreateParams } from '../helpers.js';

import type { WireStreamChunk } from 'vern-llm';

/** How many answers are tried. Set `FUZZ_SEEDS` to try more. */
const SEEDS = Number(process.env['FUZZ_SEEDS'] ?? 10);

const SECRETS = [
  'AKIAIOSFODNN7EXAMPLE',
  'bob@corp.com',
  '4111 1111 1111 1111',
  `ghp_${'a1B2'.repeat(9)}`,
];
const PIECES = [
  ...['[', ']', '{', '}', '"', '\\', '\\\\', '\n', '\t', ' ', ':', ',', '{"', '[info] '],
  ...['é', '\u0001', '😀', '\u2028', 'a', 'word ', 'pad ', '12', '\\u0041', '\\n', '/', '. '],
];
const redact: Check = {
  id: 'pii',
  detect: patterns(['secrets', 'email', 'card']),
  action: 'redact',
  on: 'output',
};

/** A repeatable source of numbers, so a failure names the seed that made it. */
function random(seed: number) {
  let state = seed;
  return (below: number) => (state = (state * 48271) % 2147483647) % below;
}
type Random = ReturnType<typeof random>;

function text(rnd: Random, secrets: boolean, most = 12): string {
  let out = '';
  for (let piece = rnd(most); piece > 0; piece--) {
    out +=
      secrets && rnd(8) === 0 ? ` ${SECRETS[rnd(SECRETS.length)]} ` : PIECES[rnd(PIECES.length)];
  }
  return out;
}

/** Objects, arrays and strings, some of which hold JSON of their own. */
function value(rnd: Random, secrets: boolean, depth: number): unknown {
  const kind = rnd(depth > 2 ? 4 : 8);
  if (kind === 0) return rnd(1000);
  if (kind === 1) return [true, null, -1500, 0][rnd(4)];
  if (kind < 4) return text(rnd, secrets);
  if (kind === 4) return JSON.stringify(value(rnd, secrets, depth + 1));
  if (kind === 5) return Array.from({ length: rnd(4) }, () => value(rnd, secrets, depth + 1));
  return object(rnd, secrets, depth + 1);
}

function object(rnd: Random, secrets: boolean, depth: number): object {
  const entries = Array.from({ length: 1 + rnd(4) }, (_, at) => [
    rnd(4) === 0 ? `${text(rnd, secrets, 5)}${at}` : `k${at}`,
    value(rnd, secrets, depth),
  ]);
  return Object.fromEntries(entries) as object;
}

/** Writes some characters inside strings as `\u` escapes, which mean the same. */
function respell(rnd: Random, json: string): string {
  const escape = (part: string) =>
    part.length === 1 && rnd(25) === 0 && part.charCodeAt(0) < 0xd800
      ? `\\u${part.charCodeAt(0).toString(16).padStart(4, '0')}`
      : part;
  return json.replace(
    /"(?:[^"\\]|\\.)*"/g,
    (string) =>
      `"${string.slice(1, -1).replace(/\\u[0-9a-f]{4}|\\.|[\s\S]/g, (part) => escape(part))}"`,
  );
}

function split(rnd: Random, json: string): WireStreamChunk[] {
  const most = 4 + rnd(40);
  const chunks: WireStreamChunk[] = [];
  for (let at = 0; at < json.length;) {
    const size = 1 + rnd(most);
    chunks.push({ type: 'text-delta', delta: json.slice(at, at + size) });
    at += size;
  }
  return chunks;
}

async function stream(chunks: WireStreamChunk[], holdChars: number) {
  const { client } = createStreamClient(async function* (_params: CreateParams) {
    yield* chunks;
  });
  const { llm } = harness({ checks: [redact], stream: { holdChars } }, { client });
  const result = (await llm.call({
    userContent: 'q',
    jsonMode: true,
    stream: true,
  })) as unknown as {
    chunks: AsyncIterable<{ delta?: string }>;
    finalResult: Promise<unknown>;
  };
  let joined = '';
  for await (const chunk of result.chunks) joined += chunk.delta ?? '';
  return { joined, final: await result.finalResult };
}

/** Every string and name in a value, and in the JSON its strings hold. */
function strings(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') {
    out.push(node);
    if (/^\s*[[{]/.test(node)) {
      try {
        strings(JSON.parse(node), out);
      } catch {
        // Text that only starts like JSON.
      }
    }
  } else if (typeof node === 'object' && node !== null) {
    for (const [name, child] of Object.entries(node)) {
      strings(name, out);
      strings(child, out);
    }
  }
  return out;
}

/** What is wrong with how one answer was streamed, or nothing. */
async function problem(seed: number): Promise<string | undefined> {
  const rnd = random(seed);
  const secrets = rnd(4) !== 0;
  // Nested twice over at times, and long enough for the window to be trimmed inside it.
  const items = Array.from({ length: 1 + rnd(3) }, () => object(rnd, secrets, 0));
  const inner = JSON.stringify({ items });
  const json = respell(rnd, JSON.stringify(rnd(2) === 0 ? { data: inner } : [inner, ...items]));
  try {
    const { joined, final } = await stream(split(rnd, json), 64 + rnd(100));
    const sent = JSON.parse(joined) as unknown;
    if (!isDeepStrictEqual(sent, final)) return `seed ${seed}: chunks differ from the final value`;
    if (strings(sent).some((part) => SECRETS.some((secret) => part.includes(secret)))) {
      return `seed ${seed}: a secret was streamed`;
    }
    if (!secrets && joined !== json) return `seed ${seed}: a harmless answer was changed`;
  } catch (error) {
    return `seed ${seed}: ${(error as Error).message}`;
  }
  return undefined;
}

describe('streamed nested JSON, at random', () => {
  it('is redacted alike in chunks and at the end, and never blocked', { timeout: 0 }, async () => {
    const problems: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const found = await problem(seed * 7919);
      if (found !== undefined) problems.push(found);
    }
    expect(problems.slice(0, 5), `${problems.length} of ${SEEDS}`).toEqual([]);
  });
});
