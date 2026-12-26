import { describe, expect, it, vi } from 'vitest';

import { fromGemini, type GeminiClient } from '../../../../src/adapters/index.js';
import { type CallMeta, type StreamChunk } from '../../../../src/types/index.js';
import { VernLLM } from '../../../../src/vernLLM.js';
import { geminiStop } from '../../../helpers.js';

/** A fake Gemini `generateContentStream` response: an async iterable of partial responses. */
function fakeGeminiStream(chunks: unknown[]): AsyncIterable<unknown> {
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

describe('VernLLM.call(stream: true) through fromGemini, end to end', () => {
  it('streams live text-delta chunks and resolves finalResult to the same parsed/validated shape a non-streaming call would return', async () => {
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => {
      throw new Error('non-streaming generateContent() should not be called for stream: true');
    });
    const generateContentStream = vi.fn((_params: unknown) =>
      Promise.resolve(
        fakeGeminiStream([
          {
            candidates: [{ content: { parts: [{ text: '{"city":' }] } }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 },
          },
          {
            candidates: [{ content: { parts: [{ text: '"Denver"}' }] } }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 5, totalTokenCount: 13 },
          },
          geminiStop,
        ]),
      ),
    );

    const llm = new VernLLM({
      client: fromGemini({
        models: { generateContent, generateContentStream },
      } as unknown as GeminiClient),
      model: 'gemini-3.1-flash-lite',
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
        usage: expect.objectContaining({ promptTokens: 8, completionTokens: 5, totalTokens: 13 }),
      },
    ]);

    await expect(finalResult).resolves.toEqual({ city: 'Denver' });
  });

  it('streams a complete, one-shot functionCall part that accumulates into the same validated ToolCall[] a non-streaming call would return', async () => {
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({}));
    const generateContentStream = vi.fn((_params: unknown) =>
      Promise.resolve(
        fakeGeminiStream([
          {
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'get_weather', args: { city: 'Denver' } } }],
                },
              },
            ],
          },
          geminiStop,
        ]),
      ),
    );

    const llm = new VernLLM({
      client: fromGemini({
        models: { generateContent, generateContentStream },
      } as unknown as GeminiClient),
      model: 'gemini-3.1-flash-lite',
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
      toolCalls: [
        { id: madeId('get_weather'), name: 'get_weather', arguments: { city: 'Denver' } },
      ],
    });
  });

  it('rejects finalResult with a normalized LLMError when the client has no generateContentStream, matching the createStream contract', async () => {
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({}));

    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } } as unknown as GeminiClient),
      model: 'gemini-3.1-flash-lite',
    });

    await expect(
      llm.call({ userContent: 'hi', jsonMode: false, stream: true }),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });
});

describe('fromGemini finish reason for tool calls, plain and streamed alike', () => {
  async function run(stream: boolean, finishReason: string | undefined, withCall = true) {
    const parts = withCall
      ? [{ functionCall: { id: '1', name: 't', args: {} } }]
      : [{ text: 'hello' }];
    const last = { candidates: [{ content: { parts: [] }, finishReason }] };
    const llm = new VernLLM({
      client: fromGemini({
        models: {
          generateContent: async () => ({
            candidates: [{ content: { parts }, finishReason }],
          }),
          // The call and the finish reason arrive in separate chunks.
          generateContentStream: async () =>
            fakeGeminiStream([{ candidates: [{ content: { parts } }] }, last]),
        },
      } as unknown as GeminiClient),
      model: 'gemini-3-flash',
      maxRetries: 0,
      logger: 'silent',
    });
    const meta: { current?: CallMeta } = {};
    const params = {
      userContent: 'x',
      jsonMode: false,
      meta,
      tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
    };

    if (!stream) await llm.call(params);
    else await (await llm.call({ ...params, stream: true })).finalResult;

    return meta.current?.finishReason;
  }

  describe.each([false, true])('stream: %s', (stream) => {
    it.each([
      ['STOP', 'tool_calls'],
      ['MAX_TOKENS', 'length'],
      ['SAFETY', 'content_filter'],
      ['OTHER', 'other'],
    ])('reports %s with a function call as %s', async (reason, expected) => {
      await expect(run(stream, reason)).resolves.toBe(expected);
    });

    it('keeps stop for an answer without a function call', async () => {
      await expect(run(stream, 'STOP', false)).resolves.toBe('stop');
    });
  });

  it.each([
    ['plain', false, false],
    ['streamed', true, false],
    ['streamed, the block arriving after the finish', true, true],
  ])('lets a blocked prompt win over tool calls, %s', async (_label, stream, late) => {
    const promptFeedback = { blockReason: 'OTHER' };
    const answer = {
      candidates: [
        { content: { parts: [{ functionCall: { name: 't', args: {} } }] }, finishReason: 'STOP' },
      ],
    };
    const llm = new VernLLM({
      client: fromGemini({
        models: {
          generateContent: async () => ({ ...answer, promptFeedback }),
          generateContentStream: async () =>
            fakeGeminiStream(late ? [answer, { promptFeedback }] : [{ ...answer, promptFeedback }]),
        },
      } as unknown as GeminiClient),
      model: 'gemini-3-flash',
      maxRetries: 0,
      logger: 'silent',
    });
    const meta: { current?: CallMeta } = {};
    const params = {
      userContent: 'x',
      meta,
      tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
    };

    if (!stream) await llm.call(params);
    else await (await llm.call({ ...params, stream: true })).finalResult;

    expect(meta.current?.finishReason).toBe('refusal');
  });

  it.each([
    ['MAX_TOKENS', 'length'],
    ['SAFETY', 'content_filter'],
  ])('keeps %s when a blocked prompt arrives after it', async (finishReason, expected) => {
    const llm = new VernLLM({
      client: fromGemini({
        models: {
          generateContent: async () => ({}),
          generateContentStream: async () =>
            fakeGeminiStream([
              {
                candidates: [
                  { content: { parts: [{ functionCall: { name: 't', args: {} } }] }, finishReason },
                ],
              },
              { promptFeedback: { blockReason: 'OTHER' } },
            ]),
        },
      } as unknown as GeminiClient),
      model: 'gemini-3-flash',
      maxRetries: 0,
      logger: 'silent',
    });
    const meta: { current?: CallMeta } = {};
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }];

    await (
      await llm.call({ userContent: 'x', meta, tools, stream: true })
    ).finalResult;

    expect(meta.current?.finishReason).toBe(expected);
  });

  it('leaves a missing finish reason unset on a plain call', async () => {
    await expect(run(false, undefined)).resolves.toBeUndefined();
  });
});
