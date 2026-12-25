// Shared by the guard.review* integration files, split so their long sweeps run in parallel.
import { patterns, type Check, type GuardOptions } from '../src/index.js';
import { createStreamClient, harness, textDeltas } from './helpers.js';

export const card = '4111 1111 1111 1111';

export const redact: Check = {
  id: 'pii',
  detect: patterns(['secrets', 'email', 'card', 'phone']),
  action: 'redact',
  on: 'output',
};

export async function stream(json: string, size = 9, checks = [redact], holdChars = 32) {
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
