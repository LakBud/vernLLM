import { VernLLM } from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import {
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
});
