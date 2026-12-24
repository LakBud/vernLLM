import { describe, it, expect, vi } from 'vitest';

import { fromOpenAICompatible, fromMistral } from '../../../../src/adapters/index.js';
import { openAIStop } from '../../../helpers.js';

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

/** A fake OpenAI-shaped SSE stream, as `chat.completions.create({ stream: true })` returns. */
function fakeOpenAIStream(
  chunks: unknown[],
  onReturn?: () => void | Promise<void>,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          if (index >= chunks.length) return { done: true, value: undefined };
          const value = chunks[index];
          index++;
          return { done: false, value };
        },
        async return() {
          await onReturn?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

describe('fromOpenAICompatible().chat.completions.createStream', () => {
  it('translates a refusal delta into a refusal WireStreamChunk', async () => {
    const create = vi.fn(async (_params: unknown, _options: unknown) =>
      fakeOpenAIStream([
        { choices: [{ delta: { refusal: "I can't help with that." } }] },
        { choices: [{ delta: { content: null, refusal: null } }] },
        openAIStop,
      ]),
    );
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'refusal', delta: "I can't help with that." },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('translates content deltas into text-delta WireStreamChunks', async () => {
    const create = vi.fn(async (_params: unknown, _options: unknown) =>
      fakeOpenAIStream([
        { choices: [{ delta: { content: 'Hello, ' } }] },
        { choices: [{ delta: { content: 'world!' } }] },
        openAIStop,
      ]),
    );
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'test-model',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'text-delta', delta: 'Hello, ' },
      { type: 'text-delta', delta: 'world!' },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('translates tool_calls deltas, keyed by index, into tool_call_delta WireStreamChunks', async () => {
    const create = vi.fn(async () =>
      fakeOpenAIStream([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"ci' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"NYC"}' } }] } },
          ],
        },
        openAIStop,
      ]),
    );
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'test-model',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'weather?' }],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      {
        type: 'tool_call_delta',
        index: 0,
        id: 'call_1',
        name: 'get_weather',
        argumentsDelta: '{"ci',
      },
      {
        type: 'tool_call_delta',
        index: 0,
        id: undefined,
        name: undefined,
        argumentsDelta: 'ty":"NYC"}',
      },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('translates a final usage block into a usage WireStreamChunk, requesting it via stream_options', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([
        { choices: [{ delta: { content: 'hi' } }] },
        {
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        },
        openAIStop,
      ]);
    });
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual({
      type: 'usage',
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
    expect(receivedParams).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('reports cache counts in the usage chunk, filling cached_tokens from DeepSeek when missing', async () => {
    const create = vi.fn(async () =>
      fakeOpenAIStream([
        { choices: [{ delta: { content: 'hi' } }] },
        {
          choices: [{ delta: {} }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 1,
            total_tokens: 101,
            prompt_cache_hit_tokens: 70,
            prompt_tokens_details: { cache_write_tokens: 10 },
          },
        },
        openAIStop,
      ]),
    );
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'usage',
        usage: expect.objectContaining({
          prompt_tokens_details: { cached_tokens: 70, cache_write_tokens: 10 },
        }),
      }),
    );
  });

  it('reports the billed cost in the usage chunk', async () => {
    const create = vi.fn(async () =>
      fakeOpenAIStream([
        { choices: [{ delta: { content: 'hi' } }] },
        {
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.002 },
        },
        openAIStop,
      ]),
    );
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'usage',
        usage: expect.objectContaining({ cost: 0.002 }),
      }),
    );
  });

  it('omits stream_options for providers configured without stream-usage support', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }, openAIStop]);
    });
    const adapted = fromOpenAICompatible(
      { chat: { completions: { create } } },
      { supportsStreamUsage: false },
    );

    await collect(
      adapted.chat.completions.createStream!(
        { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(receivedParams).toMatchObject({ stream: true });
    expect(receivedParams).not.toHaveProperty('stream_options');
  });

  it('fromMistral includes stream_options by default, since Mistral supports usage-in-stream', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }, openAIStop]);
    });
    const adapted = fromMistral({ chat: { completions: { create } } });

    await collect(
      adapted.chat.completions.createStream!(
        { model: 'test-model', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      ),
    );

    expect(receivedParams).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('applies the same ContentBlock[] -> image_url translation as create() before streaming', async () => {
    let receivedMessages: unknown;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedMessages = params.messages;
      return fakeOpenAIStream([openAIStop]);
    });
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'test-model',
          max_tokens: 100,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'what is this?' },
                { type: 'image', data: 'YWJj', mimeType: 'image/png' },
              ],
            },
          ],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(receivedMessages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
        ],
      },
    ]);
  });

  it("propagates .return() on the outer generator down to the underlying SDK stream's own .return()", async () => {
    const onReturn = vi.fn();
    const create = vi.fn(async (_params: unknown, _options: unknown) =>
      fakeOpenAIStream([{ choices: [{ delta: { content: 'partial' } }] }], onReturn),
    );
    const adapted = fromOpenAICompatible({ chat: { completions: { create } } });

    const stream = adapted.chat.completions.createStream!(
      { model: 'gpt-4o', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] },
      { signal: new AbortController().signal },
    );
    const iterator = stream[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.return?.(undefined);

    expect(onReturn).toHaveBeenCalledOnce();
  });
});
