import { VernLLM } from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import {
  bedrockStop,
  collect,
  fakeStream,
  stubbedClient,
  type ConverseHandler,
  type ConverseStreamHandler,
} from '../helpers.js';

describe('Bedrock adapter integration', () => {
  it('maps the Converse API into LLMClient format', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: { message: { content: [{ text: '{"answer":"ok"}' }] } },
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      })),
    };

    const client = fromBedrock(stubbedClient(bedrock));

    const result = await client.chat.completions.create(
      {
        model: 'anthropic.claude-test',
        temperature: 0.2,
        max_tokens: 100,
        messages: [
          { role: 'system', content: 'Return JSON' },
          { role: 'user', content: 'hello' },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.choices?.[0]?.message?.content).toBe('{"answer":"ok"}');

    expect(result.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
      prompt_tokens_details: {},
    });

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'anthropic.claude-test',
        system: expect.arrayContaining([expect.objectContaining({ text: 'Return JSON' })]),
      }),
      expect.anything(),
    );
  });

  it('sends prior assistant turns through instead of dropping them', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: { message: { content: [{ text: 'About 2.1 million.' }] } },
        usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
      })),
    };

    const client = fromBedrock(stubbedClient(bedrock));

    await client.chat.completions.create(
      {
        model: 'anthropic.claude-test',
        temperature: 0.2,
        max_tokens: 100,
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: "What's the capital of France?" },
          { role: 'assistant', content: 'Paris.' },
          { role: 'user', content: "What's its population?" },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          { role: 'user', content: [{ text: "What's the capital of France?" }] },
          { role: 'assistant', content: [{ text: 'Paris.' }] },
          { role: 'user', content: [{ text: "What's its population?" }] },
        ],
      }),
      expect.anything(),
    );
  });

  it('forces tool-use via toolConfig for json_schema structured output instead of prompt injection', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: { message: { content: [{ toolUse: { name: 'Summary', input: { ok: true } } }] } },
        usage: { inputTokens: 14, outputTokens: 4, totalTokens: 18 },
      })),
    };

    const client = fromBedrock(stubbedClient(bedrock));

    const result = await client.chat.completions.create(
      {
        model: 'anthropic.claude-test',
        temperature: 0.2,
        max_tokens: 100,
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'Summary', schema: { type: 'object' } },
        },
        messages: [{ role: 'user', content: 'hello' }],
      },
      { signal: new AbortController().signal },
    );

    expect(result.choices?.[0]?.message?.content).toBe(JSON.stringify({ ok: true }));

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        toolConfig: expect.objectContaining({
          tools: [
            expect.objectContaining({ toolSpec: expect.objectContaining({ name: 'Summary' }) }),
          ],
          toolChoice: { tool: { name: 'Summary' } },
        }),
      }),
      expect.anything(),
    );
  });

  it('passes multimodal user content into Bedrock Converse image blocks', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: { message: { content: [{ text: 'I see an image.' }] } },
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      })),
    };

    const client = fromBedrock(stubbedClient(bedrock));

    const result = await client.chat.completions.create(
      {
        model: 'anthropic.claude-test',
        temperature: 0.2,
        max_tokens: 100,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: "What's in this image?" },
              { type: 'image', data: 'ZmFrZWJhc2U2NA==', mimeType: 'image/png' },
            ],
          },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(result.choices?.[0]?.message?.content).toBe('I see an image.');

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [
              { text: "What's in this image?" },
              {
                image: {
                  format: 'png',
                  source: {
                    bytes: new Uint8Array(Buffer.from('ZmFrZWJhc2U2NA==', 'base64')),
                  },
                },
              },
            ],
          },
        ],
      }),
      expect.anything(),
    );
  });

  it('rejects nameless toolUse blocks with a validation error', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: {
          message: {
            content: [
              {
                toolUse: {
                  input: { city: 'New York' },
                },
              },
            ],
          },
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      })),
    };

    const client = fromBedrock(stubbedClient(bedrock));

    await expect(
      client.chat.completions.create(
        {
          model: 'anthropic.claude-test',
          temperature: 0.2,
          max_tokens: 100,
          messages: [{ role: 'user', content: 'weather?' }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'Gets weather',
                parameters: {
                  type: 'object',
                  properties: {
                    city: { type: 'string' },
                  },
                },
              },
            },
          ],
        },
        { signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({
      type: 'validation',
      message: expect.stringContaining('toolUse block without a name'),
    });
  });

  it('maps tool error results into Bedrock Converse toolResult status', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: { message: { content: [{ text: 'ok' }] } },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      })),
    };

    const client = fromBedrock(stubbedClient(bedrock));

    await client.chat.completions.create(
      {
        model: 'anthropic.claude-test',
        temperature: 0.2,
        max_tokens: 100,
        tools: [
          { type: 'function', function: { name: 'get_weather', description: 'd', parameters: {} } },
        ],
        messages: [
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'get_weather',
                  arguments: JSON.stringify({ city: 'New York' }),
                },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'call_1',
            content: 'weather lookup failed',
            is_error: true,
          },
        ],
      },
      { signal: new AbortController().signal },
    );

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          expect.objectContaining({
            role: 'assistant',
            content: [
              expect.objectContaining({
                toolUse: {
                  toolUseId: 'call_1',
                  name: 'get_weather',
                  input: { city: 'New York' },
                },
              }),
            ],
          }),
          {
            role: 'user',
            content: [
              {
                toolResult: {
                  toolUseId: 'call_1',
                  content: [{ text: 'weather lookup failed' }],
                  status: 'error',
                },
              },
            ],
          },
        ],
      }),
      expect.anything(),
    );
  });

  describe('output modes on a provider with no plain JSON mode', () => {
    it('a plain call answers in text and sends no output format', async () => {
      const converse = vi.fn<ConverseHandler>(async () => ({
        output: { message: { content: [{ text: 'plain answer, not JSON' }] } },
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      }));

      const llm = new VernLLM({
        client: fromBedrock(stubbedClient({ converse })),
        model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      });

      const result = await llm.call<string>({ userContent: 'hi' });

      expect(result).toBe('plain answer, not JSON');
      expect(converse.mock.calls[0]?.[0]).not.toHaveProperty('outputConfig');
      const system = converse.mock.calls[0]?.[0]?.system;
      expect(system).toBeUndefined();
    });

    it('`jsonMode: true` alone throws a clear invalid_params error', async () => {
      const converse = vi.fn();

      const llm = new VernLLM({
        client: fromBedrock(stubbedClient({ converse })),
        model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: true })).rejects.toMatchObject({
        name: 'LLMError',
        type: 'invalid_params',
        code: 'unsupported_capability',
      });
      expect(converse).not.toHaveBeenCalled();
    });

    it('`schema` alone is enforced through a tool made from it', async () => {
      const converse = vi.fn<ConverseHandler>(async () => ({
        output: {
          message: {
            content: [{ toolUse: { toolUseId: 't1', name: 'response', input: { name: 'Ada' } } }],
          },
        },
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      }));
      const llm = new VernLLM({
        client: fromBedrock(stubbedClient({ converse })),
        model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      });
      const wire = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      };
      // What a Zod 4 schema looks like to vern-llm.
      const schema = {
        safeParse: (data: unknown) => ({ success: true as const, data: data as { name: string } }),
        '~standard': { jsonSchema: { input: () => wire } },
      };

      await expect(llm.call({ userContent: 'hi', schema })).resolves.toEqual({ name: 'Ada' });
      expect(converse.mock.calls[0]?.[0]?.toolConfig).toMatchObject({
        tools: [{ toolSpec: { name: 'response', inputSchema: { json: wire } } }],
        toolChoice: { tool: { name: 'response' } },
      });
    });
  });

  describe('temperature', () => {
    // A call with the default config resolves temperature 0.2 and sends it unless the model rejects it.
    async function sentTemperature(
      model: string,
      options?: Parameters<typeof fromBedrock>[1],
    ): Promise<number | undefined> {
      const converse = vi.fn<ConverseHandler>(async () => ({
        output: { message: { content: [{ text: 'ok' }] } },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }));

      const llm = new VernLLM({
        client: fromBedrock(stubbedClient({ converse }), options),
        model,
      });

      await llm.call({ userContent: 'hi', jsonMode: false });

      return converse.mock.calls[0]?.[0]?.inferenceConfig?.temperature;
    }

    // The same call over ConverseStreamCommand, which builds its request the same way.
    async function sentStreamTemperature(model: string): Promise<number | undefined> {
      const converseStream = vi.fn<ConverseStreamHandler>(async () => ({
        stream: fakeStream([
          { messageStart: { role: 'assistant' } },
          { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'ok' } } },
          { contentBlockStop: { contentBlockIndex: 0 } },
          { messageStop: { stopReason: 'end_turn' } },
          { metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
        ]),
      }));

      const llm = new VernLLM({
        client: fromBedrock(stubbedClient({ converseStream })),
        model,
      });

      const { chunks, finalResult } = await llm.call({
        userContent: 'hi',
        jsonMode: false,
        stream: true,
      });
      await collect(chunks);
      await finalResult;

      return converseStream.mock.calls[0]?.[0]?.inferenceConfig?.temperature;
    }

    it.each([
      ['anthropic.claude-haiku-4-5-20251001-v1:0', 0.2],
      ['anthropic.claude-test', 0.2],
      ['amazon.nova-pro-v1:0', 0.2],
      ['anthropic.claude-opus-4-7-v1:0', undefined],
      ['us.anthropic.claude-haiku-5-5-v1:0', undefined],
      [
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5-v1:0',
        undefined,
      ],
    ])('%s sends temperature %s by default', async (model, expected) => {
      expect(await sentTemperature(model)).toBe(expected);
    });

    it.each([
      ['anthropic.claude-haiku-4-5-20251001-v1:0', 0.2],
      ['anthropic.claude-opus-4-7-v1:0', undefined],
    ])('%s streams with temperature %s by default', async (model, expected) => {
      expect(await sentStreamTemperature(model)).toBe(expected);
    });

    it('temperatureUnsupportedModels as a list replaces the built in rule', async () => {
      const options = { temperatureUnsupportedModels: ['anthropic.claude-test'] };

      expect(await sentTemperature('anthropic.claude-test', options)).toBeUndefined();
      expect(await sentTemperature('anthropic.claude-opus-4-7-v1:0', options)).toBe(0.2);
    });

    it('temperatureUnsupportedModels as a predicate replaces the built in rule', async () => {
      const options = { temperatureUnsupportedModels: (model: string) => model.includes('nova') };

      expect(await sentTemperature('amazon.nova-pro-v1:0', options)).toBeUndefined();
      expect(await sentTemperature('anthropic.claude-haiku-5-5-v1:0', options)).toBe(0.2);
    });
  });

  /** A client that answers both commands, and the input of the only one it was sent. */
  const answeringClient = () => {
    const converse = vi.fn<ConverseHandler>(async () => ({
      output: { message: { content: [{ text: 'ok' }] } },
    }));
    const converseStream = vi.fn<ConverseStreamHandler>(async () => ({
      stream: fakeStream([
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'ok' } } },
        bedrockStop,
      ]),
    }));

    return {
      client: fromBedrock(stubbedClient({ converse, converseStream })),
      sentInput: (stream: boolean) => {
        expect([converse, converseStream].map((fn) => fn.mock.calls.length)).toEqual(
          stream ? [0, 1] : [1, 0],
        );
        return stream ? converseStream.mock.calls[0]![0] : converse.mock.calls[0]![0];
      },
    };
  };

  it.each(
    [
      { added: 'SAFETY RULE', block: { text: 'SAFETY RULE' } },
      { added: [{ cachePoint: { type: 'default' } }], block: { cachePoint: { type: 'default' } } },
    ].flatMap((c) => [false, true].map((stream) => ({ ...c, stream }))),
  )(
    'sends every system message as system blocks, in order (stream: $stream)',
    async ({ added, block, stream }) => {
      const { client, sentInput } = answeringClient();
      const llm = new VernLLM({
        client,
        model: 'anthropic.claude-test',
        middleware: [
          {
            name: 'safety',
            transform: ({ messages }) => ({
              messages: [
                messages[0]!,
                { role: 'system', content: added as string },
                { role: 'system', content: '' },
                ...messages.slice(1),
              ],
            }),
          },
        ],
      });
      const params = { systemPrompt: 'You are a bot', userContent: 'hi' };

      if (stream) {
        const { chunks, finalResult } = await llm.call({ ...params, stream: true });
        await collect(chunks);
        await finalResult;
      } else {
        await llm.call(params);
      }

      expect(sentInput(stream).system).toEqual([{ text: 'You are a bot' }, block]);
    },
  );

  it.each([new Error('socket closed'), undefined])(
    'leaves a thrown %s that is no stream exception as it was',
    async (thrown) => {
      const converseStream = vi.fn<ConverseStreamHandler>(async () => ({
        stream: (async function* () {
          yield { messageStart: { role: 'assistant' } };
          throw thrown;
        })(),
      }));
      const chunks = fromBedrock(stubbedClient({ converseStream })).chat.completions.createStream!(
        { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
        { signal: new AbortController().signal },
      );

      await expect(collect(chunks)).rejects.toBe(thrown);
    },
  );

  it('makes a safe id of at most 40 characters for a tool call Bedrock sent none for', async () => {
    const name = 'mcp.github.create_pull_request_review_thread';
    const converse = vi.fn<ConverseHandler>(async () => ({
      output: { message: { content: [{ toolUse: { name, input: {} } }] } },
      stopReason: 'tool_use',
    }));

    const result = await fromBedrock(stubbedClient({ converse })).chat.completions.create(
      {
        model: 'anthropic.claude-test',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'q' }],
      },
      { signal: new AbortController().signal },
    );

    const id = result.choices![0]!.message!.tool_calls![0]!.id;
    expect(id).toMatch(/^mcp_github_create_pull__[0-9a-f]{16}$/);
    expect(id).toHaveLength(40);
  });

  const sentIds = async (messages: unknown[], stream = false) => {
    const { client, sentInput } = answeringClient();
    const { completions } = client.chat;
    const params = {
      model: 'anthropic.claude-test',
      max_tokens: 10,
      tools: [
        {
          type: 'function' as const,
          function: { name: 'get_time', description: 'd', parameters: {} },
        },
      ],
      messages: messages as never,
    };
    const options = { signal: new AbortController().signal };

    if (stream) await collect(completions.createStream!(params, options));
    else await completions.create(params, options);

    const blocks = sentInput(stream).messages!.flatMap((m) => m.content!);
    return {
      calls: blocks.flatMap((b) => (b.toolUse ? [b.toolUse.toolUseId] : [])),
      results: blocks.flatMap((b) =>
        b.toolResult ? [[b.toolResult.toolUseId, b.toolResult.content?.[0]?.text]] : [],
      ),
    };
  };
  const toolTurn = (id: string, ...contents: string[]) => [
    {
      role: 'assistant',
      tool_calls: contents.map(() => ({
        id,
        type: 'function',
        function: { name: 'get_time', arguments: '{}' },
      })),
    },
    ...contents.map((content) => ({ role: 'tool', tool_call_id: id, content })),
  ];

  it.each([false, true])(
    'rewrites stored tool ids Converse rejects, within 64 characters (stream: %s)',
    async (stream) => {
      const long = 'a'.repeat(70);
      const ids = ['get_time#0', 'get_time#0', 'tooluse_Ab-1', long, long];

      const { calls, results } = await sentIds(
        [{ role: 'user', content: 'q' }, ...ids.flatMap((id, i) => toolTurn(id, `result ${i}`))],
        stream,
      );

      expect(calls).toEqual([
        'get_time_0',
        'get_time_0_2',
        'tooluse_Ab-1',
        'a'.repeat(64),
        `${'a'.repeat(62)}_2`,
      ]);
      expect(results).toEqual(calls.map((id, i) => [id, `result ${i}`]));
    },
  );

  it.each([false, true])(
    'never rewrites a call to the id of a result without a call (stream: %s)',
    async (stream) => {
      const { calls, results } = await sentIds(
        [
          { role: 'user', content: 'q' },
          toolTurn('a#', 'unanswered')[0],
          { role: 'tool', tool_call_id: 'a_', content: 'unrelated' },
          ...toolTurn('b#', 'noon'),
        ],
        stream,
      );

      expect(calls).toEqual(['a__2', 'b_']);
      expect(results).toEqual([
        ['a_', 'unrelated'],
        ['b_', 'noon'],
      ]);
    },
  );

  it('pairs each result with its own call when one turn repeats an id', async () => {
    const { calls, results } = await sentIds([
      { role: 'user', content: 'q' },
      ...toolTurn('dup', 'first', 'second'),
      // A call left unanswered must not pass its new id on to a later result.
      toolTurn('dup', 'unanswered')[0],
      ...toolTurn('dup', 'third', 'fourth'),
    ]);

    expect(calls).toEqual(['dup', 'dup_2', 'dup_3', 'dup_4', 'dup_5']);
    expect(results).toEqual([
      ['dup', 'first'],
      ['dup_2', 'second'],
      ['dup_4', 'third'],
      ['dup_5', 'fourth'],
    ]);
  });

  it.each(['get_time#0', 'a'.repeat(70)])(
    'rewrites a long history that repeats the id %s in linear time',
    async (id) => {
      const messages = Array.from({ length: 2000 }, () => toolTurn(id, 'noon')).flat();
      const has = vi.spyOn(Set.prototype, 'has');

      const { calls } = await sentIds([{ role: 'user', content: 'q' }, ...messages]);
      const lookups = has.mock.calls.length;
      has.mockRestore();

      expect(new Set(calls).size).toBe(2000);
      // A search that restarts at _2 for every turn needs millions.
      expect(lookups).toBeLessThan(50_000);
    },
  );
});
