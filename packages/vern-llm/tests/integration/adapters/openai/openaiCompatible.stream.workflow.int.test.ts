import { describe, expect, it, vi } from 'vitest';

import { fromMistral, fromOpenAICompatible } from '../../../../src/adapters/index.js';
import { type StreamChunk, VernLLM } from '../../../../src/index.js';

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

  describe('tool calls streamed without an index, as Gemini sends them', () => {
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

    async function streamToolCalls(chunks: unknown[]) {
      const create = vi.fn(async () => fakeOpenAIStream(chunks));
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
        indexes: collected.flatMap((chunk) =>
          chunk.type === 'tool_call_delta' ? [chunk.index] : [],
        ),
        result: await finalResult,
      };
    }

    it.each([
      {
        shape: 'each call whole in its own chunk, told apart by id',
        chunks: [
          toolChunk({
            id: 'call_a',
            function: { name: 'get_weather', arguments: '{"city":"Oslo"}' },
          }),
          toolChunk({ id: 'call_b', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }),
        ],
        indexes: [0, 1],
        toolCalls: [weather, time],
      },
      {
        shape: 'both calls in one chunk, told apart by name since the second id is empty',
        chunks: [
          toolChunk(
            { id: 'call_a', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } },
            { id: '', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } },
          ),
        ],
        indexes: [0, 1],
        toolCalls: [weather, { ...time, id: 'get_time#1' }],
      },
      {
        shape: 'each call whole with an empty id, given a fallback id by name and position',
        chunks: [
          toolChunk({ id: '', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } }),
          toolChunk({ id: '', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }),
        ],
        indexes: [0, 1],
        toolCalls: [
          { ...weather, id: 'get_weather#0' },
          { ...time, id: 'get_time#1' },
        ],
      },
      {
        shape: 'two calls to the same tool, both with an empty id',
        chunks: [
          toolChunk({ id: '', function: { name: 'get_weather', arguments: '{"city":"Oslo"}' } }),
          toolChunk({ id: '', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }),
        ],
        indexes: [0, 1],
        toolCalls: [
          { ...weather, id: 'get_weather#0' },
          { ...weather, id: 'get_weather#1', arguments: { city: 'Paris' } },
        ],
      },
      {
        shape: 'an index only on the first delta of each call',
        chunks: [
          toolChunk({
            index: 0,
            id: 'call_a',
            function: { name: 'get_weather', arguments: '{"city":' },
          }),
          toolChunk({ function: { arguments: '"Oslo"}' } }),
          toolChunk({
            index: 1,
            id: 'call_b',
            function: { name: 'get_time', arguments: '{"tz":' },
          }),
          toolChunk({ function: { arguments: '"UTC"}' } }),
        ],
        indexes: [0, 0, 1, 1],
        toolCalls: [weather, time],
      },
    ])('keeps parallel calls apart with $shape', async ({ chunks, indexes, toolCalls }) => {
      const streamed = await streamToolCalls(chunks);

      expect(streamed.indexes).toEqual(indexes);
      expect(streamed.result).toEqual({ type: 'tool_calls', toolCalls });
    });

    it.each([
      {
        shape: 'fragments that carry no id or name',
        id: 'call_a',
        chunks: [
          toolChunk({ id: 'call_a', function: { name: 'get_weather', arguments: '{"city":' } }),
          toolChunk({ function: { arguments: '"Oslo"}' } }),
        ],
      },
      {
        shape: 'fragments that repeat the id and name',
        id: 'call_a',
        chunks: [
          toolChunk({ id: 'call_a', function: { name: 'get_weather', arguments: '{"city":' } }),
          toolChunk({ id: 'call_a', function: { name: 'get_weather', arguments: '"Oslo"}' } }),
        ],
      },
      {
        shape: 'indexed fragments that repeat an empty id and the name',
        id: 'get_weather#0',
        chunks: [
          toolChunk({ index: 0, id: '', function: { name: 'get_weather', arguments: '{"city":' } }),
          toolChunk({ index: 0, id: '', function: { name: 'get_weather', arguments: '"Oslo"}' } }),
        ],
      },
    ])('keeps one call together across $shape', async ({ chunks, id }) => {
      const streamed = await streamToolCalls(chunks);

      expect(streamed.indexes).toEqual([0, 0]);
      expect(streamed.result).toEqual({ type: 'tool_calls', toolCalls: [{ ...weather, id }] });
    });
  });

  it('sends stream_options.include_usage by default end to end', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const create = vi.fn(async (params: Record<string, unknown>) => {
      receivedParams = params;
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }]);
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
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }]);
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
      return fakeOpenAIStream([{ choices: [{ delta: { content: 'hi' } }] }]);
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
