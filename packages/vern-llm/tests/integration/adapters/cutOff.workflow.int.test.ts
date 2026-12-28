import { describe, expect, it, vi } from 'vitest';

import { fromFetch, fromGemini, fromOpenAICompatible } from '../../../src/adapters/index.js';
import { VernLLM } from '../../../src/vernLLM.js';

import type { LLMClient, LLMError, WireStreamChunk } from '../../../src/types/index.js';

interface Answer {
  text: string;
  toolCall?: boolean;
}

const iterate = <T>(items: T[]) =>
  (async function* () {
    yield* items;
  })();

/** Each adapter's client for one answer that stopped at the token limit. */
const adapters: Record<string, (answer: Answer) => LLMClient> = {
  openai: ({ text, toolCall }) => {
    const call = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
    const create = vi.fn(async (params: { stream?: boolean }) =>
      params.stream
        ? iterate([
            {
              choices: [
                {
                  delta: { content: text, ...(toolCall ? { tool_calls: [call] } : {}) },
                  finish_reason: 'length',
                },
              ],
            },
          ])
        : {
            choices: [
              {
                message: { content: text, ...(toolCall ? { tool_calls: [call] } : {}) },
                finish_reason: 'length',
              },
            ],
          },
    );

    return fromOpenAICompatible({ chat: { completions: { create } } } as never);
  },

  gemini: ({ text, toolCall }) => {
    const response = {
      candidates: [
        {
          content: {
            parts: [
              ...(text ? [{ text }] : []),
              ...(toolCall ? [{ functionCall: { id: 'call_1', name: 'lookup', args: {} } }] : []),
            ],
          },
          finishReason: 'MAX_TOKENS',
        },
      ],
    };

    return fromGemini({
      models: {
        generateContent: async () => response,
        generateContentStream: async () => iterate([response]),
      },
    } as never);
  },

  fetch: ({ text, toolCall }) => {
    const calls = toolCall ? [{ id: 'call_1', name: 'lookup', arguments: '{}' }] : [];
    const chunks: WireStreamChunk[] = [
      ...(text ? [{ type: 'text-delta' as const, delta: text }] : []),
      ...calls.map((c) => ({
        type: 'tool_call_delta' as const,
        index: 0,
        id: c.id,
        name: c.name,
        argumentsDelta: c.arguments,
      })),
      { type: 'finish', reason: 'length' },
    ];

    return fromFetch({
      url: 'https://api.example.com',
      mapRequest: (params) => params,
      mapResponse: () => ({ content: text, toolCalls: calls, finishReason: 'length' }),
      mapStreamEvent: () => chunks,
      request: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => '{}',
        json: async () => ({}),
      }),
      requestStream: async () => iterate(['data: {}\n\n']),
    });
  },
};

describe.each(Object.keys(adapters))('output cut off at the token limit through %s', (name) => {
  async function settle(answer: Answer, stream: boolean, call: Record<string, unknown>) {
    const llm = new VernLLM({
      client: adapters[name]!(answer),
      model: 'm',
      maxRetries: 0,
      circuitBreaker: { threshold: 1 },
      // Repairs what was cut, so only the finish reason can tell.
      parseJson: (text) => JSON.parse(text.endsWith('}') ? text : `${text}"}`),
    });

    try {
      const result: unknown = await llm.call({ userContent: 'hi', ...call, stream } as never);
      const value = stream
        ? await (result as { finalResult: Promise<unknown> }).finalResult
        : result;
      return { value, state: llm.getCircuitState() };
    } catch (error) {
      const { type, code } = error as LLMError;
      return { error: { type, code }, state: llm.getCircuitState() };
    }
  }

  const tools = [{ name: 'lookup', description: 'Looks up', parameters: { type: 'object' } }];
  const partial = { error: { type: 'parse', code: 'response_truncated' }, state: 'closed' };
  const empty = { error: { type: 'api', code: 'response_truncated' }, state: 'closed' };

  it.each<[string, Answer, Record<string, unknown>, unknown]>([
    ['JSON a lenient parser repairs', { text: '{"a":"ha' }, { jsonMode: true }, partial],
    ['complete JSON', { text: '{"a":"ha"}' }, { jsonMode: true }, partial],
    ['nothing', { text: '' }, {}, empty],
    ['plain text', { text: 'par' }, {}, { value: 'par', state: 'closed' }],
    [
      'a tool call',
      { text: '', toolCall: true },
      { tools, jsonMode: true },
      {
        value: expect.objectContaining({ type: 'tool_calls' }),
        state: 'closed',
      },
    ],
  ])('agrees plain and streamed on %s', async (_, answer, call, expected) => {
    for (const stream of [false, true]) {
      expect(await settle(answer, stream, call)).toEqual(expected);
    }
  });
});
