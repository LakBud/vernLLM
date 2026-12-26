import { VernLLM } from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import { stubbedClient } from '../helpers.js';

import type { ConverseRequest } from '@aws-sdk/client-bedrock-runtime';

describe('VernLLM + fromBedrock: conversation history', () => {
  it('serializes structured assistant history content, including null, through the adapter', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: {
          message: {
            content: [{ text: 'ok' }],
          },
        },
        usage: {
          inputTokens: 10,
          outputTokens: 2,
        },
      })),
    };

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient(bedrock)),
      model: 'bedrock-test',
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

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'bedrock-test',
        messages: [
          {
            role: 'user',
            content: [{ text: 'give me json' }],
          },
          {
            role: 'assistant',
            content: [
              {
                text: JSON.stringify({ name: 'Ada', skills: ['ts'] }),
              },
            ],
          },
          {
            role: 'user',
            content: [{ text: 'and now nothing' }],
          },
          {
            role: 'assistant',
            content: [{ text: JSON.stringify(null) }],
          },
          {
            role: 'user',
            content: [{ text: 'continue' }],
          },
        ],
      }),
      expect.anything(),
    );
  });

  it('preserves both content and toolCalls on an assistant history turn through the adapter', async () => {
    const bedrock = {
      converse: vi.fn(async () => ({
        output: {
          message: {
            content: [{ text: 'Sounds good.' }],
          },
        },
        usage: {
          inputTokens: 10,
          outputTokens: 2,
        },
      })),
    };

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient(bedrock)),
      model: 'bedrock-test',
    });

    await llm.call({
      userContent: 'thanks',
      jsonMode: false,
      tools: [{ name: 'get_weather', description: 'd', parameters: { type: 'object' } }],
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

    expect(bedrock.converse).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          {
            role: 'user',
            content: [{ text: "What's the weather in Paris?" }],
          },
          {
            role: 'assistant',
            content: [
              { text: 'Let me check the weather.' },
              {
                toolUse: {
                  toolUseId: 'call_1',
                  name: 'get_weather',
                  input: { city: 'Paris' },
                },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                toolResult: {
                  toolUseId: 'call_1',
                  content: [{ text: 'sunny' }],
                  status: 'success',
                },
              },
            ],
          },
          {
            role: 'assistant',
            content: [{ text: "It's sunny in Paris." }],
          },
          {
            role: 'user',
            content: [{ text: 'thanks' }],
          },
        ],
      }),
      expect.anything(),
    );
  });
});

describe('VernLLM + fromBedrock: a turn that sends no tools', () => {
  const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }];
  const history = [
    { role: 'user' as const, content: 'q' },
    {
      role: 'assistant' as const,
      toolCalls: [{ id: 'c1', name: 't', arguments: { city: 'Paris' } }],
    },
    {
      role: 'tool' as const,
      toolResults: [{ toolCallId: 'c1', content: 'sunny' }],
    },
  ];
  const textHistory = [
    { role: 'user', content: [{ text: 'q' }] },
    { role: 'assistant', content: [{ text: 'Called tool "t" (call c1) with {"city":"Paris"}' }] },
    { role: 'user', content: [{ text: 'Result of call c1: sunny' }, { text: 'thanks' }] },
  ];

  async function send(extra: Record<string, unknown>) {
    let sent: ConverseRequest | undefined;
    const llm = new VernLLM({
      client: fromBedrock(
        stubbedClient({
          converse: async (input) => {
            sent = input;
            return { output: { message: { content: [{ text: 'ok' }] } } };
          },
        }),
      ),
      model: 'bedrock-test',
      maxRetries: 0,
    });
    await llm.call({ userContent: 'thanks', jsonMode: false, ...extra });
    return sent!;
  }

  it.each([
    ["toolChoice: 'none'", { tools, toolChoice: 'none' }],
    ['no tools', {}],
  ])('sends tool history as text and no toolConfig with %s', async (_label, extra) => {
    const sent = await send({ history, ...extra });

    expect(sent.toolConfig).toBeUndefined();
    expect(sent.messages).toEqual(textHistory);
  });

  it('drops reasoning from a rewritten turn and marks a failed result', async () => {
    const sent = await send({
      history: [
        history[0],
        {
          role: 'assistant',
          content: 'Checking.',
          thinking: [{ type: 'thinking', thinking: 'hm', signature: 's' }],
          toolCalls: [{ id: 'c1', name: 't', arguments: {} }],
        },
        { role: 'tool', toolResults: [{ toolCallId: 'c1', content: '', isError: true }] },
      ],
    });

    expect(sent.messages!.slice(1)).toEqual([
      {
        role: 'assistant',
        content: [{ text: 'Checking.' }, { text: 'Called tool "t" (call c1) with {}' }],
      },
      { role: 'user', content: [{ text: 'Error from call c1: ' }, { text: 'thanks' }] },
    ]);
  });

  it('keeps tool blocks while tools are sent', async () => {
    const sent = await send({ history, tools, toolChoice: 'auto' });

    expect(sent.messages![1]!.content![0]).toHaveProperty('toolUse');
    expect(sent.messages![2]!.content![0]).toHaveProperty('toolResult');
  });

  it("sends no toolConfig for 'none' without tool history", async () => {
    const sent = await send({ tools, toolChoice: 'none' });

    expect(sent.toolConfig).toBeUndefined();
    expect(sent.messages).toEqual([{ role: 'user', content: [{ text: 'thanks' }] }]);
  });
});
