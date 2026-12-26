import { describe, expect, it, vi } from 'vitest';

import { type AnthropicClient, fromAnthropic } from '../../../../src/adapters/index.js';
import { type StreamChunk, VernLLM } from '../../../../src/index.js';

/** A fake Anthropic SSE stream, as `messages.create({ stream: true })` returns. */
function fakeAnthropicStream(events: unknown[]): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          if (index >= events.length) return { done: true, value: undefined };
          const value = events[index];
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

describe('VernLLM.call(stream: true) through fromAnthropic, end to end', () => {
  it('streams live text-delta chunks and resolves finalResult to the same parsed/validated shape a non-streaming call would return', async () => {
    const create = vi.fn(async (params: Record<string, unknown>) => {
      if (params.stream) {
        return fakeAnthropicStream([
          { type: 'message_start', message: { usage: { input_tokens: 10 } } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'toolu_1', name: 'location' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"city":' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '"Denver"}' },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 5 },
          },
          { type: 'message_stop' },
        ]);
      }
      throw new Error('non-streaming create() should not be called for stream: true');
    });

    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } } as unknown as AnthropicClient),
      model: 'claude-x',
    });

    // json_object ("respond with JSON only" as a system-prompt instruction)
    // is no longer supported on Anthropic (see fromAnthropic's docs): there
    // is nothing in the Anthropic API that mechanically enforces it, unlike
    // `jsonSchema`, which constrains generation for real (here, via the
    // legacy forced-single-tool-call path, since this fake client has no
    // native-structured-output override set).
    const { chunks, finalResult } = await llm.call<{ city: string }>({
      userContent: 'where?',
      jsonSchema: { name: 'location', schema: { type: 'object' } },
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

    // The default config resolves a temperature, which the adapter leaves out.
    expect('temperature' in create.mock.calls[0]![0]).toBe(false);
  });

  it('streams tool_use blocks that accumulate into the same validated ToolCall[] a non-streaming call would return', async () => {
    const create = vi.fn(async () =>
      fakeAnthropicStream([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"city":' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"Denver"}' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } },
      ]),
    );

    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } } as unknown as AnthropicClient),
      model: 'claude-x',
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

    const collected = await drain(chunks);

    expect(collected).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'toolu_1', name: 'get_weather' },
      { type: 'tool_call_delta', index: 0, id: undefined, name: undefined, argsDelta: '{"city":' },
      {
        type: 'tool_call_delta',
        index: 0,
        id: undefined,
        name: undefined,
        argsDelta: '"Denver"}',
      },
      {
        type: 'usage',
        usage: {
          promptTokens: 10,
          completionTokens: 8,
          totalTokens: 18,
          requestId: expect.any(String),
          model: 'claude-x',
          provider: 'primary',
          usedFallback: false,
        },
      },
    ]);

    await expect(finalResult).resolves.toEqual({
      type: 'tool_calls',
      toolCalls: [{ id: 'toolu_1', name: 'get_weather', arguments: { city: 'Denver' } }],
    });
  });

  it('streams a jsonSchema-forced tool_use block, resolving finalResult to the schema-validated object, identically to the non-streaming path', async () => {
    const create = vi.fn(async () =>
      fakeAnthropicStream([
        { type: 'message_start', message: { usage: { input_tokens: 6 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'extract' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"answer":' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"42"}' },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      ]),
    );

    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } } as unknown as AnthropicClient),
      model: 'claude-x',
    });

    const { chunks, finalResult } = await llm.call<{ answer: string }>({
      userContent: 'question',
      jsonSchema: {
        name: 'extract',
        schema: {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
        },
      },
      stream: true,
    });

    const collected = await drain(chunks);

    // The forced tool_use block is unwrapped into plain text-delta chunks,
    // not tool_call_delta, matching how create() unwraps it into content.
    expect(collected).toEqual([
      { type: 'text-delta', delta: '{"answer":' },
      { type: 'text-delta', delta: '"42"}' },
      {
        type: 'usage',
        usage: expect.objectContaining({ promptTokens: 6, completionTokens: 3, totalTokens: 9 }),
      },
    ]);

    await expect(finalResult).resolves.toEqual({ answer: '42' });
  });
});

describe('fromAnthropic structured output, plain and streamed alike', () => {
  const tool = (index: number, parts: string | string[], stopReason: string | null) => {
    const deltas = [parts].flat();
    const json = deltas.join('');
    const input = json.endsWith('}') ? (JSON.parse(json) as Record<string, unknown>) : {};
    return {
      block: { type: 'tool_use' as const, id: `t${index}`, name: 'r', input },
      events: [
        {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: `t${index}`, name: 'r', input: {} },
        },
        ...deltas.map((part) => ({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: part },
        })),
        { type: 'content_block_stop', index },
      ],
      stopReason,
    };
  };

  async function run(
    inputs: (string | string[])[],
    stream: boolean,
    stopReason: string | null = 'tool_use',
  ) {
    const tools = inputs.map((json, i) => tool(i, json, stopReason));
    const client = {
      messages: {
        create: async (body: { stream?: boolean }) =>
          body.stream
            ? (async function* () {
                for (const t of tools) yield* t.events;
                yield { type: 'message_delta', delta: { stop_reason: stopReason }, usage: {} };
                // A second delta must not repeat the answer.
                yield { type: 'message_delta', delta: { stop_reason: stopReason }, usage: {} };
              })()
            : { content: tools.map((t) => t.block), stop_reason: stopReason },
      },
    };
    const llm = new VernLLM({
      client: fromAnthropic(client as never),
      model: 'claude-sonnet-4-5',
      maxRetries: 0,
      logger: 'silent',
    });
    const jsonSchema = { name: 'r', schema: { type: 'object' } };

    if (!stream) return llm.call({ userContent: 'hi', jsonSchema });
    const { finalResult } = await llm.call({ userContent: 'hi', jsonSchema, stream: true });
    return finalResult;
  }

  it.each(['refusal', 'pause_turn', 'a_new_reason'])(
    'keeps the input of a plain call that stopped on %s',
    async (stopReason) => {
      await expect(run(['{"a":1}'], false, stopReason)).resolves.toEqual({ a: 1 });
    },
  );

  describe.each([false, true])('stream: %s', (stream) => {
    it.each(['tool_use', 'end_turn', 'stop_sequence'])(
      'returns {} for a finished empty tool input (%s)',
      async (stopReason) => {
        await expect(run([''], stream, stopReason)).resolves.toEqual({});
      },
    );

    it.each([
      [['{"a":1}', '{"a":2}'], { a: 1 }],
      [['', '{"a":2}'], {}],
      [['{"a":1}', ''], { a: 1 }],
    ])('takes the first of two tool blocks %j', async (inputs, expected) => {
      await expect(run(inputs, stream)).resolves.toEqual(expected);
    });

    it.each(['refusal'])('fails an empty tool input as refused on %s', async (stopReason) => {
      await expect(run([''], stream, stopReason)).rejects.toMatchObject({ code: 'model_refused' });
      await expect(run(['', '{"a":2}'], stream, stopReason)).rejects.toMatchObject({
        code: 'model_refused',
      });
    });

    it.each(['pause_turn', 'a_new_reason'])(
      'fails an empty tool input as an empty response on %s',
      async (stopReason) => {
        await expect(run([''], stream, stopReason)).rejects.toMatchObject({
          type: 'api',
          message: 'Empty LLM response',
        });
      },
    );

    describe.each([
      ['explicit', '{}'],
      ['split', ['{', '}']],
      ['spaced', [' ', '{\n', '', ' }']],
    ])('%s empty object input', (_, input) => {
      it.each(['tool_use', 'end_turn', 'stop_sequence'])('returns {} on %s', async (stopReason) => {
        await expect(run([input], stream, stopReason)).resolves.toEqual({});
      });

      it('fails as refused on refusal', async () => {
        await expect(run([input], stream, 'refusal')).rejects.toMatchObject({
          code: 'model_refused',
        });
      });

      it.each(['pause_turn', 'a_new_reason'])(
        'fails as an empty response on %s',
        async (stopReason) => {
          await expect(run([input], stream, stopReason)).rejects.toMatchObject({
            type: 'api',
            message: 'Empty LLM response',
          });
        },
      );
    });

    it('never reads a half sent object as {} on a stream', async () => {
      await expect(run(['{'], true, 'tool_use')).rejects.toMatchObject({ type: 'parse' });
    });

    it('returns an input that only starts like an empty object', async () => {
      await expect(run([['{', '"a":1}']], stream, 'a_new_reason')).resolves.toEqual({ a: 1 });
    });

    it.each(['max_tokens', 'model_context_window_exceeded'])(
      'still fails an empty tool input cut off by %s',
      async (stopReason) => {
        await expect(run([''], stream, stopReason)).rejects.toMatchObject(
          // A plain call hands core the unfinished `{`, a stream has no text at all.
          stream ? { code: 'response_truncated' } : { type: 'parse' },
        );
      },
    );
  });
});

describe('fromAnthropic, a forced tool with no input and no stop reason', () => {
  const block = { type: 'tool_use', id: 't', name: 'r', input: {} };

  async function call(stream: boolean) {
    const client = {
      messages: {
        create: async () =>
          stream
            ? fakeAnthropicStream([
                { type: 'content_block_start', index: 0, content_block: block },
                { type: 'message_delta', delta: { stop_reason: null }, usage: {} },
              ])
            : { content: [block], stop_reason: null },
      },
    };
    const llm = new VernLLM({
      client: fromAnthropic(client as never),
      model: 'claude-sonnet-4-5',
      maxRetries: 0,
      logger: 'silent',
    });
    const jsonSchema = { name: 'r', schema: { type: 'object' } };
    if (!stream) return llm.call({ userContent: 'hi', jsonSchema });
    return (await llm.call({ userContent: 'hi', jsonSchema, stream: true })).finalResult;
  }

  it('fails a plain call as an empty response', async () => {
    await expect(call(false)).rejects.toMatchObject({ type: 'api', message: 'Empty LLM response' });
  });

  it('fails a stream as incomplete', async () => {
    await expect(call(true)).rejects.toMatchObject({ code: 'stream_incomplete' });
  });
});

describe('fromAnthropic, dropped deltas next to a forced tool', () => {
  const start = (index: number) => ({
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id: `t${index}`, name: 'r', input: {} },
  });
  const json = (index: number, partial_json: string) => ({
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json },
  });

  it.each([
    ['a second forced tool block', json(1, ' ')],
    ['text', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'x' } }],
  ])('keeps the stream alive while dropping %s', async (_, dropped) => {
    vi.useFakeTimers();
    try {
      const client = {
        messages: {
          create: async () =>
            (async function* () {
              yield start(0);
              yield json(0, '{"a":1}');
              yield start(1);
              // Each gap is under the timeout, all of them together are over it.
              for (let i = 0; i < 4; i++) {
                await new Promise((resolve) => setTimeout(resolve, 60));
                yield dropped;
              }
              yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} };
            })(),
        },
      };
      const llm = new VernLLM({
        client: fromAnthropic(client as never),
        model: 'claude-sonnet-4-5',
        maxRetries: 0,
        chunkIdleTimeoutMs: 100,
        logger: 'silent',
      });
      const jsonSchema = { name: 'r', schema: { type: 'object' } };
      const { finalResult } = await llm.call({ userContent: 'hi', jsonSchema, stream: true });
      const settled = expect(finalResult).resolves.toEqual({ a: 1 });

      await vi.advanceTimersByTimeAsync(240);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});
