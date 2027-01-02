import { describe, expect, it, vi } from 'vitest';

import {
  fromAnthropic,
  fromFetch,
  fromGemini,
  fromOpenAICompatible,
} from '../../../src/adapters/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { at, createMockClient, FakeApiError, textResponse } from '../../helpers.js';

import type { ConversationTurn } from '../../../src/index.js';

describe('VernLLM + adapter integration: conversation history', () => {
  describe('OpenAI-compatible', () => {
    it('serializes structured assistant history content, including null, through the adapter', async () => {
      const openai = {
        chat: {
          completions: {
            create: vi.fn(async () => ({
              choices: [{ message: { content: 'ok' } }],
              usage: { prompt_tokens: 10, completion_tokens: 2 },
            })),
          },
        },
      };

      const llm = new VernLLM({
        client: fromOpenAICompatible(openai),
        model: 'openai-compatible-test',
      });

      await llm.call({
        userContent: 'continue',
        jsonMode: false,
        history: [
          { role: 'user', content: 'give me json' },
          { role: 'assistant', content: { name: 'Ada', skills: ['ts'] } },
          { role: 'user', content: 'and now nothing' },
          { role: 'assistant', content: null },
        ],
      });

      expect(openai.chat.completions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'user', content: 'give me json' },
            {
              role: 'assistant',
              content: JSON.stringify({ name: 'Ada', skills: ['ts'] }),
            },
            { role: 'user', content: 'and now nothing' },
            { role: 'assistant', content: JSON.stringify(null) },
            { role: 'user', content: 'continue' },
          ],
        }),
        expect.anything(),
      );
    });

    it('preserves both content and toolCalls on an assistant history turn through the adapter', async () => {
      const openai = {
        chat: {
          completions: {
            create: vi.fn(async () => ({
              choices: [{ message: { content: 'Sounds good.' } }],
              usage: { prompt_tokens: 10, completion_tokens: 2 },
            })),
          },
        },
      };

      const llm = new VernLLM({
        client: fromOpenAICompatible(openai),
        model: 'openai-compatible-test',
      });

      await llm.call({
        userContent: 'thanks',
        jsonMode: false,
        history: [
          { role: 'user', content: "What's the weather in Paris?" },
          {
            role: 'assistant',
            content: 'Let me check the weather.',
            toolCalls: [
              {
                id: 'call_1',
                name: 'get_weather',
                arguments: { city: 'Paris' },
              },
            ],
          },
          {
            role: 'tool',
            toolResults: [{ toolCallId: 'call_1', content: 'sunny' }],
          },
          { role: 'assistant', content: "It's sunny in Paris." },
        ],
      });

      expect(openai.chat.completions.create).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'user', content: "What's the weather in Paris?" },
            {
              role: 'assistant',
              content: 'Let me check the weather.',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'get_weather',
                    arguments: JSON.stringify({ city: 'Paris' }),
                  },
                },
              ],
            },
            {
              role: 'tool',
              tool_call_id: 'call_1',
              content: 'sunny',
            },
            { role: 'assistant', content: "It's sunny in Paris." },
            { role: 'user', content: 'thanks' },
          ],
        }),
        expect.anything(),
      );
    });
  });

  describe('Anthropic', () => {
    it('serializes structured assistant history content, including null, through the adapter', async () => {
      const anthropic = {
        messages: {
          create: vi.fn(async () => ({
            content: [{ type: 'text', text: 'ok' }],
            usage: {
              input_tokens: 10,
              output_tokens: 2,
            },
          })),
        },
      };

      const llm = new VernLLM({
        client: fromAnthropic(anthropic),
        model: 'anthropic-test',
      });

      await llm.call({
        userContent: 'continue',
        jsonMode: false,
        history: [
          { role: 'user', content: 'give me json' },
          { role: 'assistant', content: { name: 'Ada', skills: ['ts'] } },
          { role: 'user', content: 'and now nothing' },
          { role: 'assistant', content: null },
        ],
      });

      expect(anthropic.messages.create).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: 'give me json',
            },
            {
              role: 'assistant',
              content: JSON.stringify({
                name: 'Ada',
                skills: ['ts'],
              }),
            },
            {
              role: 'user',
              content: 'and now nothing',
            },
            {
              role: 'assistant',
              content: JSON.stringify(null),
            },
            {
              role: 'user',
              content: 'continue',
            },
          ],
        }),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('preserves both content and toolCalls on an assistant history turn through the adapter', async () => {
      const anthropic = {
        messages: {
          create: vi.fn(async () => ({
            content: [{ type: 'text', text: 'Sounds good.' }],
            usage: {
              input_tokens: 10,
              output_tokens: 2,
            },
          })),
        },
      };

      const llm = new VernLLM({
        client: fromAnthropic(anthropic),
        model: 'anthropic-test',
      });

      await llm.call({
        userContent: 'thanks',
        jsonMode: false,
        history: [
          {
            role: 'user',
            content: "What's the weather in Paris?",
          },
          {
            role: 'assistant',
            content: 'Let me check the weather.',
            toolCalls: [
              {
                id: 'call_1',
                name: 'get_weather',
                arguments: { city: 'Paris' },
              },
            ],
          },
          {
            role: 'tool',
            toolResults: [
              {
                toolCallId: 'call_1',
                content: 'sunny',
              },
            ],
          },
          {
            role: 'assistant',
            content: "It's sunny in Paris.",
          },
        ],
      });

      expect(anthropic.messages.create).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: "What's the weather in Paris?",
            },
            {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: 'Let me check the weather.',
                },
                {
                  type: 'tool_use',
                  id: 'call_1',
                  name: 'get_weather',
                  input: {
                    city: 'Paris',
                  },
                },
              ],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'call_1',
                  content: 'sunny',
                },
              ],
            },
            {
              role: 'assistant',
              content: "It's sunny in Paris.",
            },
            {
              role: 'user',
              content: 'thanks',
            },
          ],
        }),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );
    });
  });

  describe('Gemini', () => {
    it('serializes structured assistant history content, including null, through the adapter', async () => {
      const gemini = {
        generateContent: vi.fn(async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: 'ok' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 2,
          },
        })),
      };

      const llm = new VernLLM({
        client: fromGemini({ models: gemini }),
        model: 'gemini-test',
      });

      await llm.call({
        userContent: 'continue',
        jsonMode: false,
        history: [
          { role: 'user', content: 'give me json' },
          {
            role: 'assistant',
            content: { name: 'Ada', skills: ['ts'] },
          },
          { role: 'user', content: 'and now nothing' },
          { role: 'assistant', content: null },
        ],
      });

      expect(gemini.generateContent).toHaveBeenCalledWith(
        expect.objectContaining({
          contents: [
            {
              role: 'user',
              parts: [{ text: 'give me json' }],
            },
            {
              role: 'model',
              parts: [
                {
                  text: JSON.stringify({
                    name: 'Ada',
                    skills: ['ts'],
                  }),
                },
              ],
            },
            {
              role: 'user',
              parts: [{ text: 'and now nothing' }],
            },
            {
              role: 'model',
              parts: [{ text: JSON.stringify(null) }],
            },
            {
              role: 'user',
              parts: [{ text: 'continue' }],
            },
          ],
        }),
      );
    });

    it('preserves both content and toolCalls on an assistant history turn through the adapter', async () => {
      const gemini = {
        generateContent: vi.fn(async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: 'Sounds good.' }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 2,
          },
        })),
      };

      const llm = new VernLLM({
        client: fromGemini({ models: gemini }),
        model: 'gemini-test',
      });

      await llm.call({
        userContent: 'thanks',
        jsonMode: false,
        history: [
          {
            role: 'user',
            content: "What's the weather in Paris?",
          },
          {
            role: 'assistant',
            content: 'Let me check the weather.',
            toolCalls: [
              {
                id: 'call_1',
                name: 'get_weather',
                arguments: { city: 'Paris' },
              },
            ],
          },
          {
            role: 'tool',
            toolResults: [
              {
                toolCallId: 'call_1',
                content: 'sunny',
              },
            ],
          },
          {
            role: 'assistant',
            content: "It's sunny in Paris.",
          },
        ],
      });

      expect(gemini.generateContent).toHaveBeenCalledWith(
        expect.objectContaining({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: "What's the weather in Paris?",
                },
              ],
            },
            {
              role: 'model',
              parts: [
                {
                  text: 'Let me check the weather.',
                },
                {
                  functionCall: {
                    id: 'call_1',
                    name: 'get_weather',
                    args: {
                      city: 'Paris',
                    },
                  },
                },
              ],
            },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'call_1',
                    name: 'get_weather',
                    // Gemini's real functionResponse.response requires an
                    // object; a plain-string tool result ("sunny", not
                    // JSON) is wrapped under an "output" key by the
                    // adapter's parseToolResult, see gemini.ts.
                    response: { output: 'sunny' },
                  },
                },
              ],
            },
            {
              role: 'model',
              parts: [
                {
                  text: "It's sunny in Paris.",
                },
              ],
            },
            {
              role: 'user',
              parts: [
                {
                  text: 'thanks',
                },
              ],
            },
          ],
        }),
      );
    });
  });

  describe('Fetch', () => {
    it('passes structured assistant history content, including null, to mapRequest', async () => {
      const request = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: {
          get: vi.fn(() => null),
        },
        json: async () => ({
          content: 'ok',
        }),
        text: async () => '',
      }));

      const mapRequest = vi.fn((params) => params);

      const llm = new VernLLM({
        client: fromFetch({
          url: 'https://example.test/v1/chat',
          request,
          mapRequest,
          mapResponse: () => ({
            content: 'ok',
          }),
        }),
        model: 'fetch-test',
      });

      await llm.call({
        userContent: 'continue',
        jsonMode: false,
        history: [
          { role: 'user', content: 'give me json' },
          { role: 'assistant', content: { name: 'Ada', skills: ['ts'] } },
          { role: 'user', content: 'and now nothing' },
          { role: 'assistant', content: null },
        ],
      });

      expect(mapRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            { role: 'user', content: 'give me json' },
            {
              role: 'assistant',
              content: JSON.stringify({ name: 'Ada', skills: ['ts'] }),
            },
            { role: 'user', content: 'and now nothing' },
            { role: 'assistant', content: JSON.stringify(null) },
            { role: 'user', content: 'continue' },
          ],
        }),
      );

      expect(request).toHaveBeenCalledWith(
        'https://example.test/v1/chat',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify(at(mapRequest.mock.calls, 0)[0]),
        }),
      );
    });

    it('preserves both content and toolCalls on an assistant history turn through the adapter', async () => {
      const request = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: {
          get: vi.fn(() => null),
        },
        json: async () => ({
          content: 'Sounds good.',
        }),
        text: async () => '',
      }));

      const mapRequest = vi.fn((params) => params);

      const llm = new VernLLM({
        client: fromFetch({
          url: 'https://example.test/v1/chat',
          request,
          mapRequest,
          mapResponse: () => ({
            content: 'Sounds good.',
          }),
        }),
        model: 'fetch-test',
      });

      await llm.call({
        userContent: 'thanks',
        jsonMode: false,
        history: [
          { role: 'user', content: "What's the weather in Paris?" },
          {
            role: 'assistant',
            content: 'Let me check the weather.',
            toolCalls: [
              {
                id: 'call_1',
                name: 'get_weather',
                arguments: { city: 'Paris' },
              },
            ],
          },
          {
            role: 'tool',
            toolResults: [{ toolCallId: 'call_1', content: 'sunny' }],
          },
          { role: 'assistant', content: "It's sunny in Paris." },
        ],
      });

      expect(mapRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [
            {
              role: 'user',
              content: "What's the weather in Paris?",
            },
            {
              role: 'assistant',
              content: 'Let me check the weather.',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'get_weather',
                    arguments: JSON.stringify({ city: 'Paris' }),
                  },
                },
              ],
            },
            {
              role: 'tool',
              tool_call_id: 'call_1',
              content: 'sunny',
            },
            {
              role: 'assistant',
              content: "It's sunny in Paris.",
            },
            {
              role: 'user',
              content: 'thanks',
            },
          ],
        }),
      );
    });
  });
});

describe('VernLLM workflow, history the caller changes while the call runs', () => {
  const turns = (): ConversationTurn[] => [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
  ];

  /** What the caller does right after starting the call: add the next turns and edit an old one. */
  function carryOn(history: ConversationTurn[]) {
    Object.assign(history[1]!, { content: 'EDITED' });
    history.push({ role: 'user', content: 'x' }, { role: 'assistant', content: 'NEW' });
    history.push({ role: 'user', content: 'dangling' });
  }

  const sent = (create: { mock: { calls: unknown[][] } }) =>
    create.mock.calls.map(([params]) =>
      (params as { messages: { content: unknown }[] }).messages.map((message) => message.content),
    );

  it('sends the same conversation on the first attempt, the retry and the fallback', async () => {
    const primary = createMockClient([new FakeApiError('down', 503)]);
    const fallback = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({
      client: primary.client,
      model: 'm',
      maxRetries: 1,
      baseDelayMs: 1,
      fallback: { client: fallback.client, model: 'm2' },
    });
    const history = turns();

    const pending = llm.call({ userContent: 'x', history });
    carryOn(history);

    await expect(pending).resolves.toBe('ok');
    expect(sent(primary.create)).toEqual([
      ['a', 'b', 'x'],
      ['a', 'b', 'x'],
    ]);
    expect(sent(fallback.create)).toEqual([['a', 'b', 'x']]);
  });

  it('keeps the conversation a cachedCall started with', async () => {
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'm' });
    const history = turns();

    const pending = llm.cachedCall({
      cacheKey: 'k',
      ttl: 60,
      call: { userContent: 'x', history },
    });
    carryOn(history);

    await expect(pending).resolves.toBe('ok');
    expect(sent(create)).toEqual([['a', 'b', 'x']]);
  });

  it('passes class instance turns through, keeping what their getters return', async () => {
    class Turn {
      #content: string;
      constructor(
        private readonly speaker: 'user' | 'assistant',
        content: string,
      ) {
        this.#content = content;
      }
      get role() {
        return this.speaker;
      }
      get content() {
        return this.#content;
      }
    }
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'm' });
    const history = [new Turn('user', 'a'), new Turn('assistant', 'b')] as ConversationTurn[];

    await expect(llm.call({ userContent: 'x', history })).resolves.toBe('ok');
    await expect(
      llm.cachedCall({ cacheKey: 'k', ttl: 60, call: { userContent: 'x', history } }),
    ).resolves.toBe('ok');

    expect(sent(create)).toEqual([
      ['a', 'b', 'x'],
      ['a', 'b', 'x'],
    ]);
  });

  it('reads a class instance request in full, while copying its history', async () => {
    class Base {
      #content = 'x';
      get userContent() {
        return this.#content;
      }
      get history() {
        return history;
      }
    }
    class Request extends Base {
      #reserved = 0;
      systemPrompt = 'own';
      get userContent() {
        return `${super.userContent}!`;
      }
      async reserveUsage() {
        reserved = ++this.#reserved;
      }
    }
    let reserved = 0;
    const history = turns();
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'm' });

    const pending = llm.call(new Request());
    carryOn(history);

    await expect(pending).resolves.toBe('ok');
    expect(sent(create)).toEqual([['own', 'a', 'b', 'x!']]);
    expect(reserved).toBe(1);
  });

  it.each<[string, (llm: VernLLM, request: { userContent: string }) => Promise<unknown>]>([
    ['call', (llm, request) => llm.call(request)],
    [
      'call with a deadline',
      (llm, request) => llm.call(Object.assign(request, { deadlineMs: 1_000 })),
    ],
    ['cachedCall', (llm, request) => llm.cachedCall({ cacheKey: 'k', ttl: 60, call: request })],
  ])(
    'reads only its own fields from a class instance without history, in %s',
    async (_label, run) => {
      class Request {
        get userContent() {
          return 'x';
        }
        get unrelated(): string {
          throw new Error('not loaded');
        }
      }
      const { client, create } = createMockClient([textResponse('ok')]);
      const llm = new VernLLM({ client, model: 'm' });

      await expect(run(llm, new Request())).resolves.toBe('ok');
      expect(sent(create)).toEqual([['x']]);
    },
  );

  it('copies a turn with no prototype like any plain object', async () => {
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'm' });
    const turn = Object.assign(Object.create(null), { role: 'user', content: 'a' });
    const history: ConversationTurn[] = [turn, { role: 'assistant', content: 'b' }];

    const pending = llm.call({ userContent: 'x', history });
    turn.content = 'EDITED';

    await pending;
    expect(sent(create)).toEqual([['a', 'b', 'x']]);
  });

  it('leaves a missing turn for the history check to reject', async () => {
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'm' });

    await expect(llm.call({ userContent: 'x', history: [null as never] })).rejects.toMatchObject({
      type: 'invalid_params',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('counts tool definitions and replayed tool call arguments against tokensPerMinute', async () => {
    const { client, create } = createMockClient([textResponse('ok')]);
    const llm = new VernLLM({ client, model: 'test-model', rateLimit: { tokensPerMinute: 5_000 } });
    const big = 'x'.repeat(40_000);
    const tooLarge = { code: 'rate_limit_capacity_exceeded' };

    await expect(
      llm.call({
        userContent: 'hi',
        maxTokens: 10,
        tools: [{ name: 't', description: big, parameters: { type: 'object' } }],
      }),
    ).rejects.toMatchObject(tooLarge);
    await expect(
      llm.call({
        userContent: 'go on',
        maxTokens: 10,
        jsonMode: false,
        history: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', toolCalls: [{ id: '1', name: 't', arguments: { big } }] },
          { role: 'tool', toolResults: [{ toolCallId: '1', content: 'done' }] },
        ],
      }),
    ).rejects.toMatchObject(tooLarge);
    expect(create).not.toHaveBeenCalled();
  });
});
