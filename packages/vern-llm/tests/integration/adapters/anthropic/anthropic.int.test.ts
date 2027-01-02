import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { fromAnthropic, type AnthropicClient } from '../../../../src/adapters/claude/index.js';
import { VernLLM } from '../../../../src/vernLLM.js';
import { anthropicStop, at, makeFakeAnthropicClient } from '../../../helpers.js';

describe('Anthropic adapter integration', () => {
  it('maps Anthropic messages API into LLMClient format', async () => {
    const anthropic = {
      messages: {
        create: vi.fn(async () => ({
          content: [
            {
              type: 'text',
              text: '{"answer":"ok"}',
            },
          ],
          usage: {
            input_tokens: 12,
            output_tokens: 8,
          },
        })),
      },
    };

    const client = fromAnthropic(anthropic);

    const result = await client.chat.completions.create(
      {
        model: 'claude-test',
        temperature: 0.2,
        max_tokens: 100,
        messages: [
          {
            role: 'system',
            content: 'Return JSON',
          },
          {
            role: 'user',
            content: 'hello',
          },
        ],
      },
      {
        signal: new AbortController().signal,
      },
    );

    expect(result.choices?.[0]?.message?.content).toBe('{"answer":"ok"}');

    expect(result.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
      prompt_tokens_details: {},
    });

    expect(anthropic.messages.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-test',
        max_tokens: 100,
        system: expect.stringContaining('JSON'),
      }),
      expect.anything(),
    );
  });

  it('sends prior assistant turns through instead of dropping them', async () => {
    const anthropic = {
      messages: {
        create: vi.fn(async () => ({
          content: [{ type: 'text', text: 'About 2.1 million.' }],
          usage: { input_tokens: 20, output_tokens: 6 },
        })),
      },
    };

    const client = fromAnthropic(anthropic);

    await client.chat.completions.create(
      {
        model: 'claude-test',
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

    expect(anthropic.messages.create).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          { role: 'user', content: "What's the capital of France?" },
          { role: 'assistant', content: 'Paris.' },
          { role: 'user', content: "What's its population?" },
        ],
      }),
      expect.anything(),
    );
  });

  it('forces tool-use for json_schema structured output instead of prompt injection', async () => {
    const anthropic = {
      messages: {
        create: vi.fn(async () => ({
          content: [{ type: 'tool_use', name: 'Summary', input: { ok: true } }],
          usage: { input_tokens: 14, output_tokens: 4 },
        })),
      },
    };

    const client = fromAnthropic(anthropic);

    const result = await client.chat.completions.create(
      {
        model: 'claude-test',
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

    expect(anthropic.messages.create).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [expect.objectContaining({ name: 'Summary' })],
        tool_choice: { type: 'tool', name: 'Summary' },
      }),
      expect.anything(),
    );
  });

  it('omits provider system field when VernLLM is called without systemPrompt', async () => {
    const { client, create } = makeFakeAnthropicClient('ok');

    const llm = new VernLLM({
      client: fromAnthropic(client),
      model: 'claude-test',
    });

    const result = await llm.call({
      userContent: 'hello',
      jsonMode: false,
    });

    expect(result).toBe('ok');

    const sentParams = at(create.mock.calls, 0)[0];

    expect(sentParams.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(sentParams.system).toBeUndefined();
  });

  it('passes multimodal user content through VernLLM into Anthropic image/text blocks', async () => {
    const anthropic = {
      messages: {
        create: vi.fn(async () => ({
          content: [{ type: 'text', text: 'I see an image.' }],
          usage: { input_tokens: 20, output_tokens: 5 },
        })),
      },
    };

    const llm = new VernLLM({
      client: fromAnthropic(anthropic),
      model: 'claude-test',
    });

    const result = await llm.call({
      userContent: [
        { type: 'text', text: "What's in this image?" },
        { type: 'image', data: 'ZmFrZWJhc2U2NA==', mimeType: 'image/png' },
      ],
      jsonMode: false,
    });

    expect(result).toBe('I see an image.');

    expect(anthropic.messages.create).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: "What's in this image?" },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'ZmFrZWJhc2U2NA==',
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
      const create = vi.fn<AnthropicClient['messages']['create']>(async () => ({
        content: [{ type: 'text', text: 'plain answer, not JSON' }],
        usage: { input_tokens: 5, output_tokens: 3 },
      }));

      const llm = new VernLLM({
        client: fromAnthropic({ messages: { create } }),
        model: 'claude-x',
      });

      const result = await llm.call<string>({ userContent: 'hi' });

      expect(result).toBe('plain answer, not JSON');
      expect(create.mock.calls[0]?.[0]).not.toHaveProperty('response_format');
      expect(create.mock.calls[0]?.[0]).not.toHaveProperty('output_config');
    });

    it('`jsonMode: true` alone throws a clear invalid_params error', async () => {
      const create = vi.fn();

      const llm = new VernLLM({
        client: fromAnthropic({ messages: { create } } as never),
        model: 'claude-x',
      });

      await expect(llm.call({ userContent: 'hi', jsonMode: true })).rejects.toMatchObject({
        name: 'LLMError',
        type: 'invalid_params',
        code: 'unsupported_capability',
        message: expect.stringMatching(/jsonMode: true.*jsonSchema/),
      });
      expect(create).not.toHaveBeenCalled();
    });

    it('jsonSchema still works normally, as a real constraint', async () => {
      const create = vi.fn<AnthropicClient['messages']['create']>(async () => ({
        content: [{ type: 'tool_use', id: 't1', name: 'answer', input: { ok: true } }],
        usage: { input_tokens: 5, output_tokens: 3 },
      }));

      const llm = new VernLLM({
        client: fromAnthropic({ messages: { create } }),
        model: 'claude-x',
      });

      const result = await llm.call<{ ok: boolean }>({
        userContent: 'hi',
        jsonSchema: { name: 'answer', schema: { type: 'object' } },
      });

      expect(result).toEqual({ ok: true });

      const sentParams = create.mock.calls[0]?.[0];
      expect(sentParams).toMatchObject({
        tools: [{ name: 'answer', input_schema: { type: 'object' } }],
        tool_choice: { type: 'tool', name: 'answer' },
      });
    });

    it('`schema` without `jsonSchema` still requires JSON parsing and throws if jsonMode: false is also set, same as before', async () => {
      const create = vi.fn();

      const llm = new VernLLM({
        client: fromAnthropic({ messages: { create } } as never),
        model: 'claude-x',
      });

      await expect(
        llm.call({ userContent: 'hi', jsonMode: false, schema: z.object({}) }),
      ).rejects.toMatchObject({ name: 'LLMError', type: 'invalid_params' });
      expect(create).not.toHaveBeenCalled();
    });

    it.each([
      ['claude-sonnet-4-5', 'a forced tool'],
      ['claude-opus-5-5', 'native output'],
    ])('`schema` alone is enforced on %s, through %s', async (model) => {
      const create = vi.fn<AnthropicClient['messages']['create']>(async (body) => ({
        content: (body as { tools?: unknown }).tools
          ? [{ type: 'tool_use', id: 't1', name: 'response', input: { name: 'Ada' } }]
          : [{ type: 'text', text: '{"name":"Ada"}' }],
        usage: { input_tokens: 5, output_tokens: 3 },
      }));
      const llm = new VernLLM({ client: fromAnthropic({ messages: { create } }), model });

      const result = await llm.call({ userContent: 'hi', schema: z.object({ name: z.string() }) });

      const schema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      };
      expect(result).toEqual({ name: 'Ada' });
      expect(create.mock.calls[0]?.[0]).toMatchObject(
        model === 'claude-opus-5-5'
          ? { output_config: { format: { type: 'json_schema', schema } } }
          : {
              tools: [{ name: 'response', input_schema: schema }],
              tool_choice: { type: 'tool', name: 'response' },
            },
      );
    });
  });

  it.each([
    {
      name: 'joins plain system messages in order',
      added: 'SAFETY RULE',
      system: 'You are a bot\n\nSAFETY RULE',
    },
    {
      name: 'keeps a block array system message, cache control included',
      added: [{ type: 'text', text: 'SAFETY RULE', cache_control: { type: 'ephemeral' } }],
      system: [
        { type: 'text', text: 'You are a bot' },
        { type: 'text', text: 'SAFETY RULE', cache_control: { type: 'ephemeral' } },
      ],
    },
    { name: 'ignores an empty system message', added: '', system: 'You are a bot' },
  ])('$name', async ({ added, system }) => {
    const create = vi.fn<AnthropicClient['messages']['create']>(async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));
    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } }),
      model: 'claude-test',
      middleware: [
        {
          name: 'safety',
          transform: ({ messages }) => ({
            messages: [
              messages[0]!,
              { role: 'system', content: added as string },
              ...messages.slice(1),
            ],
          }),
        },
      ],
    });

    await llm.call({ systemPrompt: 'You are a bot', userContent: 'hi' });

    expect(create.mock.calls[0]![0].system).toEqual(system);
  });

  const turn = (...ids: string[]) => [
    {
      role: 'assistant' as const,
      tool_calls: ids.map((id) => ({
        id,
        type: 'function' as const,
        function: { name: 'get_time', arguments: '{}' },
      })),
    },
    ...ids.map((id) => ({ role: 'tool' as const, tool_call_id: id, content: id })),
  ];

  it('rewrites stored tool ids Claude rejects, keeping each result with its call', async () => {
    const create = vi.fn<AnthropicClient['messages']['create']>(async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));

    await fromAnthropic({ messages: { create } }).chat.completions.create(
      {
        model: 'claude-test',
        max_tokens: 10,
        messages: [
          { role: 'user', content: 'q' },
          ...turn('get_time#0', 'toolu_1'),
          ...turn('get_time#0'),
          // Already valid, and what the first rewrite would otherwise produce.
          ...turn('get_time_0'),
          // Valid but already used.
          ...turn('toolu_1'),
          ...turn(''),
          // A result with no call is left for the API to reject.
          { role: 'tool', tool_call_id: 'orphan', content: 'x' },
        ],
      },
      { signal: new AbortController().signal },
    );

    const blocks = create.mock.calls[0]![0].messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    );
    const calls = blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : []));
    const results = blocks.flatMap((b) => (b.type === 'tool_result' ? [b.tool_use_id] : []));

    expect(calls).toEqual([
      'get_time_0_2',
      'toolu_1',
      'get_time_0_3',
      'get_time_0',
      'toolu_1_2',
      '_2',
    ]);
    expect(results).toEqual([...calls, 'orphan']);
  });

  const sentIds = async (messages: unknown[], stream = false) => {
    async function* events() {
      yield anthropicStop;
    }
    const create = vi.fn<AnthropicClient['messages']['create']>(async () =>
      stream ? (events() as never) : { content: [{ type: 'text', text: 'ok' }] },
    );
    const { completions } = fromAnthropic({ messages: { create } }).chat;
    const params = { model: 'claude-test', max_tokens: 10, messages: messages as never };
    const options = { signal: new AbortController().signal };

    if (stream) for await (const _ of completions.createStream!(params, options));
    else await completions.create(params, options);

    const blocks = create.mock.calls[0]![0].messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    );
    return {
      calls: blocks.flatMap((b) => (b.type === 'tool_use' ? [b.id] : [])),
      results: blocks.flatMap((b) =>
        b.type === 'tool_result' ? [[b.tool_use_id, b.content]] : [],
      ),
    };
  };

  it('pairs each result with its own call when one turn repeats an id', async () => {
    const twice = () => [
      {
        role: 'assistant',
        tool_calls: [1, 2].map(() => ({
          id: 'dup',
          type: 'function',
          function: { name: 'get_time', arguments: '{}' },
        })),
      },
      { role: 'tool', tool_call_id: 'dup', content: 'first' },
      { role: 'tool', tool_call_id: 'dup', content: 'second' },
    ];

    const { calls, results } = await sentIds([
      { role: 'user', content: 'q' },
      ...twice(),
      // A call left unanswered must not pass its new id on to a later result.
      { ...twice()[0] },
      ...twice(),
    ]);

    expect(calls).toEqual(['dup', 'dup_2', 'dup_3', 'dup_4', 'dup_5', 'dup_6']);
    expect(results).toEqual([
      ['dup', 'first'],
      ['dup_2', 'second'],
      ['dup_5', 'first'],
      ['dup_6', 'second'],
    ]);
  });

  it.each([false, true])(
    'never rewrites a call to the id of a result without a call (stream: %s)',
    async (stream) => {
      const { calls, results } = await sentIds(
        [
          { role: 'user', content: 'q' },
          turn('a#')[0],
          { role: 'tool', tool_call_id: 'a_', content: 'unrelated' },
          ...turn('b#'),
        ],
        stream,
      );

      expect(calls).toEqual(['a__2', 'b_']);
      expect(results).toEqual([
        ['a_', 'unrelated'],
        ['b_', 'b#'],
      ]);
    },
  );

  it('rewrites a long history that repeats one id in linear time', async () => {
    const messages = Array.from({ length: 2000 }, () => turn('get_time#0')).flat();
    const has = vi.spyOn(Set.prototype, 'has');

    const { calls } = await sentIds([{ role: 'user', content: 'q' }, ...messages]);
    const lookups = has.mock.calls.length;
    has.mockRestore();

    expect(calls.at(-1)).toBe('get_time_0_2000');
    // A search that restarts at _2 for every turn needs millions.
    expect(lookups).toBeLessThan(50_000);
  });

  it('does not send again when create fails for another reason', async () => {
    const create = vi.fn(() => {
      throw new Error('broken client');
    });
    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } }),
      model: 'claude-test',
      maxRetries: 0,
    });

    await expect(llm.call({ userContent: 'hi', jsonMode: false })).rejects.toThrow();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('sends again when an async wrapper rejects with the SDK refusal', async () => {
    const create = vi.fn(async (_body: unknown, options: { timeout?: number }) => {
      if (options.timeout === undefined) throw new Error('Streaming is required for operations');
      return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
    });
    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } }),
      model: 'claude-test',
      maxRetries: 0,
    });

    await expect(llm.call({ userContent: 'hi', jsonMode: false })).resolves.toBe('ok');
    expect(create).toHaveBeenCalledTimes(2);
  });
});
