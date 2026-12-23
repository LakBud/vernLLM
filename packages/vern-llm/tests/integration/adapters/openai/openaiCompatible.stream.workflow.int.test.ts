import { describe, expect, it, vi } from 'vitest';

import { fromMistral, fromOpenAICompatible } from '../../../../src/adapters/index.js';
import { type StreamChunk, VernLLM } from '../../../../src/index.js';
import { openAIStop } from '../../../helpers.js';

/** A fake OpenAI-shaped SSE stream, as `chat.completions.create({ stream: true })` returns. */
function fakeOpenAIStream(chunks: unknown[]): AsyncIterable<unknown> {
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
      };
    },
  };
}

async function drain(chunks: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

/** Matches an id VernLLM made for a call the provider sent none for. */
const madeId = (name: string) =>
  expect.stringMatching(new RegExp(`^${name}_[0-9a-f]{16}$`)) as string;

describe('VernLLM.call(stream: true) through fromOpenAICompatible, end to end', () => {
  it('streams live text-delta chunks and resolves finalResult to the same parsed/validated shape a non-streaming call would return', async () => {
    const create = vi.fn(async (params: Record<string, unknown>) => {
      if (params.stream) {
        return fakeOpenAIStream([
          { choices: [{ delta: { content: '{"city":' } }] },
          { choices: [{ delta: { content: '"Denver"}' } }] },
          {
            choices: [{ delta: {} }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
          openAIStop,
        ]);
      }
      throw new Error('non-streaming create() should not be called for stream: true');
    });

    const llm = new VernLLM({
      client: fromOpenAICompatible({ chat: { completions: { create } } }),
      model: 'test-model',
    });

    const { chunks, finalResult } = await llm.call<{ city: string }>({
      userContent: 'where?',
      jsonMode: true,
      stream: true,
    });

    const collected = await drain(chunks);

    expect(collected).toEqual([
      { type: 'text-delta', delta: '{"city":' },
      { type: 'text-delta', delta: '"Denver"}' },
      {
        type: 'usage',
        usage: expect.objectContaining({ promptTokens: 10, completionTokens: 5, totalTokens: 15 }),
      },
    ]);

    await expect(finalResult).resolves.toEqual({ city: 'Denver' });
  });

  it('streams tool_call_delta chunks that accumulate into the same validated ToolCall[] a non-streaming call would return', async () => {
    const create = vi.fn(async () =>
      fakeOpenAIStream([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    function: { name: 'get_weather', arguments: '{"city":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: '"Denver"}' } }] } },
          ],
        },
        openAIStop,
      ]),
    );

    const llm = new VernLLM({
      client: fromOpenAICompatible({ chat: { completions: { create } } }),
      model: 'test-model',
    });

    const { chunks, finalResult } = await llm.call({
      userContent: 'weather in Denver?',
      tools: [
        {
          name: 'get_weather',
          description: 'Gets the current weather for a city',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      ],
      stream: true,
    });

    await drain(chunks);

    await expect(finalResult).resolves.toEqual({
      type: 'tool_calls',
      toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Denver' } }],
    });
  });

  describe('tool calls from compatible endpoints that leave out index or id, as Gemini can', () => {
    const tools = ['get_weather', 'get_time'].map((name) => ({
      name,
      description: `Gets the ${name.slice(4)}`,
      parameters: { type: 'object', properties: {} },
    }));

    const weather = { id: 'call_a', name: 'get_weather', arguments: { city: 'Oslo' } };
    const time = { id: 'call_b', name: 'get_time', arguments: { tz: 'UTC' } };

    function toolChunk(...toolCalls: unknown[]) {
      return { choices: [{ delta: { tool_calls: toolCalls } }] };
    }

    function call(id: string, name: string | undefined, args: string, index?: number) {
      return { ...(index === undefined ? {} : { index }), id, function: { name, arguments: args } };
    }

    async function streamToolCalls(chunks: unknown[]) {
      const create = vi.fn(async () => fakeOpenAIStream([...chunks, openAIStop]));
      const llm = new VernLLM({
        client: fromOpenAICompatible({ chat: { completions: { create } } }),
        model: 'test-model',
      });
      const { chunks: live, finalResult } = await llm.call({
        userContent: 'weather and time?',
        tools,
        stream: true,
      });
      const collected = await drain(live);
      return {
        // What a live renderer sees: each delta's index, and an id only once it is final.
        deltas: collected.flatMap((chunk) =>
          chunk.type === 'tool_call_delta' ? [[chunk.index, chunk.id]] : [],
        ),
        result: await finalResult,
      };
    }

    it.each([
      {
        shape: 'each call whole in its own chunk, told apart by id',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":"Oslo"}')),
          toolChunk(call('call_b', 'get_time', '{"tz":"UTC"}')),
        ],
        deltas: [
          [0, 'call_a'],
          [1, 'call_b'],
        ],
        toolCalls: [weather, time],
      },
      {
        shape: 'both calls in one chunk, told apart by name since the second id is empty',
        chunks: [
          toolChunk(
            call('call_a', 'get_weather', '{"city":"Oslo"}'),
            call('', 'get_time', '{"tz":"UTC"}'),
          ),
        ],
        deltas: [
          [0, 'call_a'],
          [1, undefined],
          [1, madeId('get_time')],
        ],
        toolCalls: [weather, { ...time, id: madeId('get_time') }],
      },
      {
        shape: 'each call whole with an empty id, given its name and position once the stream ends',
        chunks: [
          toolChunk(call('', 'get_weather', '{"city":"Oslo"}')),
          toolChunk(call('', 'get_time', '{"tz":"UTC"}')),
        ],
        deltas: [
          [0, undefined],
          [1, undefined],
          [0, madeId('get_weather')],
          [1, madeId('get_time')],
        ],
        toolCalls: [
          { ...weather, id: madeId('get_weather') },
          { ...time, id: madeId('get_time') },
        ],
      },
      {
        shape: 'two calls to the same tool, both with an empty id',
        chunks: [
          toolChunk(call('', 'get_weather', '{"city":"Oslo"}')),
          toolChunk(call('', 'get_weather', '{"city":"Paris"}')),
        ],
        deltas: [
          [0, undefined],
          [1, undefined],
          [0, madeId('get_weather')],
          [1, madeId('get_weather')],
        ],
        toolCalls: [
          { ...weather, id: madeId('get_weather') },
          { ...weather, id: madeId('get_weather'), arguments: { city: 'Paris' } },
        ],
      },
      {
        shape: 'an empty id next to a provider id for the same tool',
        chunks: [
          toolChunk(call('get_time#1', 'get_time', '{"tz":"UTC"}')),
          toolChunk(call('', 'get_time', '{"tz":"CET"}')),
        ],
        deltas: [
          [0, 'get_time#1'],
          [1, undefined],
          [1, madeId('get_time')],
        ],
        toolCalls: [
          { ...time, id: 'get_time#1' },
          { ...time, id: madeId('get_time'), arguments: { tz: 'CET' } },
        ],
      },
      {
        shape: 'an index only on the first delta of each call',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":', 0)),
          toolChunk({ function: { arguments: '"Oslo"}' } }),
          toolChunk(call('call_b', 'get_time', '{"tz":', 1)),
          toolChunk({ function: { arguments: '"UTC"}' } }),
        ],
        deltas: [
          [0, 'call_a'],
          [0, undefined],
          [1, 'call_b'],
          [1, undefined],
        ],
        toolCalls: [weather, time],
      },
      {
        shape: 'calls interleaved by index, returning to a call without its id',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":', 0)),
          toolChunk(call('call_b', 'get_time', '{"tz":"UTC"}', 1)),
          toolChunk({ index: 0, function: { name: 'get_weather', arguments: '"Oslo"}' } }),
        ],
        deltas: [
          [0, 'call_a'],
          [1, 'call_b'],
          [0, undefined],
        ],
        toolCalls: [weather, time],
      },
      {
        shape: 'a call without an index, then one with an index the first already took',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":"Oslo"}')),
          toolChunk(call('call_b', 'get_time', '{"tz":"UTC"}', 0)),
        ],
        deltas: [
          [0, 'call_a'],
          [1, 'call_b'],
        ],
        toolCalls: [weather, time],
      },
      {
        shape: 'calls without an index interleaved, told apart by their ids',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":')),
          toolChunk(call('call_b', 'get_time', '{"tz":"UTC"}')),
          toolChunk(call('call_a', undefined, '"Oslo"}')),
        ],
        deltas: [
          [0, 'call_a'],
          [1, 'call_b'],
          [0, 'call_a'],
        ],
        toolCalls: [weather, time],
      },
    ])('keeps parallel calls apart with $shape', async ({ chunks, deltas, toolCalls }) => {
      const streamed = await streamToolCalls(chunks);

      expect(streamed.deltas).toEqual(deltas);
      expect(streamed.result).toEqual({ type: 'tool_calls', toolCalls });
    });

    it.each([
      {
        shape: 'fragments that carry no id or name',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":')),
          toolChunk({ function: { arguments: '"Oslo"}' } }),
        ],
        deltas: [
          [0, 'call_a'],
          [0, undefined],
        ],
        id: 'call_a',
      },
      {
        shape: 'fragments that repeat the id and name',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":')),
          toolChunk(call('call_a', 'get_weather', '"Oslo"}')),
        ],
        deltas: [
          [0, 'call_a'],
          [0, 'call_a'],
        ],
        id: 'call_a',
      },
      {
        shape: 'indexed fragments that repeat an empty id and the name',
        chunks: [
          toolChunk(call('', 'get_weather', '{"city":', 0)),
          toolChunk(call('', 'get_weather', '"Oslo"}', 0)),
        ],
        deltas: [
          [0, undefined],
          [0, undefined],
          [0, madeId('get_weather')],
        ],
        id: madeId('get_weather'),
      },
      {
        shape: 'an indexed call whose id arrives on a later delta',
        chunks: [
          toolChunk({ index: 0, function: { name: 'get_weather', arguments: '{"city":' } }),
          toolChunk({ index: 0, id: 'call_a', function: { arguments: '"Oslo"}' } }),
        ],
        deltas: [
          [0, undefined],
          [0, 'call_a'],
        ],
        id: 'call_a',
      },
      {
        shape: 'a call whose name arrives after an empty id',
        chunks: [
          toolChunk(call('', undefined, '{"city":')),
          toolChunk({ function: { name: 'get_weather', arguments: '"Oslo"}' } }),
        ],
        deltas: [
          [0, undefined],
          [0, undefined],
          [0, madeId('get_weather')],
        ],
        id: madeId('get_weather'),
      },
      {
        shape: 'a first delta without an index, then index 0 with the same id',
        chunks: [
          toolChunk(call('call_a', 'get_weather', '{"city":')),
          toolChunk(call('call_a', undefined, '"Oslo"}', 0)),
        ],
        deltas: [
          [0, 'call_a'],
          [0, 'call_a'],
        ],
        id: 'call_a',
      },
    ])('keeps one call together across $shape', async ({ chunks, deltas, id }) => {
      const streamed = await streamToolCalls(chunks);

      expect(streamed.deltas).toEqual(deltas);
      expect(streamed.result).toEqual({ type: 'tool_calls', toolCalls: [{ ...weather, id }] });
    });
  });

  it('sends stream_options.include_usage by default end to end', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }, openAIStop]);
    });

    const llm = new VernLLM({
      client: fromOpenAICompatible({ chat: { completions: { create } } }),
      model: 'test-model',
    });

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
    });

    await drain(chunks);
    await expect(finalResult).resolves.toBe('hi');
    expect(receivedParams).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('omits stream_options end to end when supportsStreamUsage is disabled', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }, openAIStop]);
    });

    const llm = new VernLLM({
      client: fromOpenAICompatible(
        { chat: { completions: { create } } },
        { supportsStreamUsage: false },
      ),
      model: 'test-model',
    });

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
    });

    await drain(chunks);
    await expect(finalResult).resolves.toBe('hi');
    expect(receivedParams).toMatchObject({ stream: true });
    expect(receivedParams).not.toHaveProperty('stream_options');
  });

  it('sends stream_options.include_usage through fromMistral end to end, since Mistral supports it', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }, openAIStop]);
    });

    const llm = new VernLLM({
      client: fromMistral({ chat: { completions: { create } } }),
      model: 'test-model',
    });

    const { chunks, finalResult } = await llm.call({
      userContent: 'hi',
      jsonMode: false,
      stream: true,
    });

    await drain(chunks);
    await expect(finalResult).resolves.toBe('hi');
    expect(receivedParams).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });
});
