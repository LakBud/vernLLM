import { VernLLM, type StreamChunk } from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import { fakeStream, stubbedClient, type ConverseHandler, bedrockStop } from '../helpers.js';

async function drain(chunks: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

describe('VernLLM.call(stream: true) through fromBedrock, end to end', () => {
  it('streams live text-delta chunks and resolves finalResult to the same parsed/validated shape a non-streaming call would return', async () => {
    const converse = vi.fn<ConverseHandler>(async () => {
      throw new Error('non-streaming converse() should not be called for stream: true');
    });
    const converseStream = vi.fn(async (_params: unknown, _options: unknown) => ({
      stream: fakeStream([
        { messageStart: { role: 'assistant' } },
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: 'tool_1', name: 'location' } },
          },
        },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"city":' } } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '"Denver"}' } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: 'end_turn' } },
        { metadata: { usage: { inputTokens: 8, outputTokens: 5, totalTokens: 13 } } },
      ]),
    }));

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient({ converse, converseStream })),
      model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
    });

    // json_object is no longer supported on Bedrock (see fromBedrock's
    // docs): nothing in Converse mechanically enforces it, unlike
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
        usage: expect.objectContaining({ promptTokens: 8, completionTokens: 5, totalTokens: 13 }),
      },
    ]);

    await expect(finalResult).resolves.toEqual({ city: 'Denver' });
  });

  it('streams a toolUse block + input deltas that accumulate into the same validated ToolCall[] a non-streaming call would return', async () => {
    const converse = vi.fn<ConverseHandler>(async () => ({}));
    const converseStream = vi.fn(async () => ({
      stream: fakeStream([
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: 'tool_1', name: 'get_weather' } },
          },
        },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"city":' } } } },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '"Denver"}' } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        bedrockStop,
        { metadata: { usage: { inputTokens: 8, outputTokens: 6, totalTokens: 14 } } },
      ]),
    }));

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient({ converse, converseStream })),
      model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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
      toolCalls: [{ id: 'tool_1', name: 'get_weather', arguments: { city: 'Denver' } }],
    });
  });

  it('streams a jsonSchema-forced toolUse block, resolving finalResult to the schema-validated object, identically to the non-streaming path', async () => {
    const converse = vi.fn<ConverseHandler>(async () => ({}));
    const converseStream = vi.fn(async () => ({
      stream: fakeStream([
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: 'tool_1', name: 'extract' } },
          },
        },
        {
          contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"answer":' } } },
        },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '"42"}' } } } },
        bedrockStop,
        { metadata: { usage: { inputTokens: 6, outputTokens: 3, totalTokens: 9 } } },
      ]),
    }));

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient({ converse, converseStream })),
      model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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

    // The forced toolUse block is unwrapped into plain text-delta chunks,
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

describe('fromBedrock structured output, plain and streamed alike', () => {
  async function run(inputs: (string | string[])[], stream: boolean, stopReason = 'tool_use') {
    const client = stubbedClient({
      converse: async () => ({
        output: {
          message: {
            content: inputs.map((parts, i) => {
              const json = [parts].flat().join('');
              return {
                toolUse: {
                  toolUseId: `t${i}`,
                  name: 'r',
                  input: json.endsWith('}') ? (JSON.parse(json) as unknown) : {},
                },
              };
            }),
          },
        },
        stopReason,
      }),
      converseStream: async () => ({
        stream: fakeStream([
          ...inputs.flatMap((json, i) => [
            {
              contentBlockStart: {
                contentBlockIndex: i,
                start: { toolUse: { toolUseId: `t${i}`, name: 'r' } },
              },
            },
            ...[json].flat().map((input) => ({
              contentBlockDelta: { contentBlockIndex: i, delta: { toolUse: { input } } },
            })),
            { contentBlockStop: { contentBlockIndex: i } },
          ]),
          { messageStop: { stopReason } },
        ]),
      }),
    });
    const llm = new VernLLM({
      client: fromBedrock(client),
      model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      maxRetries: 0,
      logger: 'silent',
    });
    const jsonSchema = { name: 'r', schema: { type: 'object' } };

    if (!stream) return llm.call({ userContent: 'hi', jsonSchema });
    const { finalResult } = await llm.call({ userContent: 'hi', jsonSchema, stream: true });
    return finalResult;
  }

  it.each([
    'guardrail_intervened',
    'content_filtered',
    'refusal',
    'malformed_tool_use',
    'malformed_model_output',
    'a_new_reason',
  ])('keeps the input of a plain call that stopped on %s', async (stopReason) => {
    await expect(run(['{"a":1}'], false, stopReason)).resolves.toEqual({ a: 1 });
  });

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

    it.each(['guardrail_intervened', 'content_filtered', 'refusal'])(
      'fails an empty tool input as refused on %s',
      async (stopReason) => {
        await expect(run([''], stream, stopReason)).rejects.toMatchObject({
          code: 'model_refused',
        });
        await expect(run(['', '{"a":2}'], stream, stopReason)).rejects.toMatchObject({
          code: 'model_refused',
        });
      },
    );

    it.each(['malformed_tool_use', 'malformed_model_output', 'a_new_reason'])(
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

      it.each(['guardrail_intervened', 'content_filtered', 'refusal'])(
        'fails as refused on %s',
        async (stopReason) => {
          await expect(run([input], stream, stopReason)).rejects.toMatchObject({
            code: 'model_refused',
          });
        },
      );

      it.each(['malformed_tool_use', 'malformed_model_output', 'a_new_reason'])(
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

describe('fromBedrock, a forced tool with no input and no stop reason', () => {
  it.each([false, true])('fails as an empty response (stream: %s)', async (stream) => {
    const client = stubbedClient({
      converse: async () => ({
        output: { message: { content: [{ toolUse: { toolUseId: 't', name: 'r', input: {} } }] } },
      }),
      converseStream: async () => ({
        stream: fakeStream([
          {
            contentBlockStart: {
              contentBlockIndex: 0,
              start: { toolUse: { toolUseId: 't', name: 'r' } },
            },
          },
          { messageStop: {} },
        ]),
      }),
    });
    const llm = new VernLLM({
      client: fromBedrock(client),
      model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      maxRetries: 0,
      logger: 'silent',
    });
    const jsonSchema = { name: 'r', schema: { type: 'object' } };
    const call = stream
      ? llm.call({ userContent: 'hi', jsonSchema, stream: true }).then((r) => r.finalResult)
      : llm.call({ userContent: 'hi', jsonSchema });

    await expect(call).rejects.toMatchObject({ type: 'api', message: 'Empty LLM response' });
  });
});

describe('fromBedrock, dropped deltas next to a forced tool', () => {
  const start = (contentBlockIndex: number) => ({
    contentBlockStart: {
      contentBlockIndex,
      start: { toolUse: { toolUseId: `t${contentBlockIndex}`, name: 'r' } },
    },
  });
  const json = (contentBlockIndex: number, input: string) => ({
    contentBlockDelta: { contentBlockIndex, delta: { toolUse: { input } } },
  });

  it.each([
    ['a second forced tool block', json(1, ' ')],
    ['text', { contentBlockDelta: { contentBlockIndex: 2, delta: { text: 'x' } } }],
  ])('keeps the stream alive while dropping %s', async (_, dropped) => {
    vi.useFakeTimers();
    try {
      const client = stubbedClient({
        converse: async () => ({}),
        converseStream: async () => ({
          stream: (async function* () {
            yield start(0);
            yield json(0, '{"a":1}');
            yield start(1);
            // Each gap is under the timeout, all of them together are over it.
            for (let i = 0; i < 4; i++) {
              await new Promise((resolve) => setTimeout(resolve, 60));
              yield dropped;
            }
            yield { messageStop: { stopReason: 'tool_use' } };
          })(),
        }),
      });
      const llm = new VernLLM({
        client: fromBedrock(client),
        model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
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
