import { describe, it, expect, vi } from 'vitest';

import { fromGemini, type GeminiClient } from '../../../../src/adapters/index.js';
import { VernLLM } from '../../../../src/vernLLM.js';
import { geminiStop } from '../../../helpers.js';

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

/** A fake Gemini `generateContentStream` response: an async iterable of partial responses. */
function fakeGeminiStream(
  chunks: unknown[],
  onReturn?: () => void | Promise<void>,
): AsyncIterable<unknown> {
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
        async return() {
          await onReturn?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function makeFakeStreamingGeminiClient(chunks: unknown[], onReturn?: () => void | Promise<void>) {
  const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({}));
  const generateContentStream = vi.fn((_params: unknown) =>
    Promise.resolve(fakeGeminiStream(chunks, onReturn) as AsyncIterable<never>),
  );

  return {
    client: { models: { generateContent, generateContentStream } } as unknown as GeminiClient,
    generateContentStream,
  };
}

/** Matches an id VernLLM made for a call the provider sent none for. */
const madeId = (name: string) =>
  expect.stringMatching(new RegExp(`^${name}_[0-9a-f]{16}$`)) as string;

describe('fromGemini().chat.completions.createStream', () => {
  it('translates part.text into text-delta WireStreamChunks', async () => {
    const { client } = makeFakeStreamingGeminiClient([
      { candidates: [{ content: { parts: [{ text: 'Hello, ' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'world!' }] } }] },
      geminiStop,
    ]);
    const adapted = fromGemini(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'gemini-3.1-flash-lite',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      { type: 'text-delta', delta: 'Hello, ' },
      { type: 'text-delta', delta: 'world!' },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('INVARIANT: hardcodes complete: true on tool_call_delta (Gemini does not stream tool-call arguments incrementally); if this ever fails, Gemini changed and gemini.ts needs a real completion signal', async () => {
    const { client } = makeFakeStreamingGeminiClient([
      {
        candidates: [
          {
            content: { parts: [{ functionCall: { name: 'get_weather', args: { city: 'NYC' } } }] },
          },
        ],
      },
      geminiStop,
    ]);
    const adapted = fromGemini(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'gemini-3.1-flash-lite',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'weather?' }],
          tools: [
            {
              type: 'function',
              function: { name: 'get_weather', description: 'gets weather', parameters: {} },
            },
          ],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks).toEqual([
      {
        type: 'tool_call_delta',
        index: 0,
        id: madeId('get_weather'),
        name: 'get_weather',
        argumentsDelta: '{"city":"NYC"}',
        complete: true,
      },
      { type: 'finish', reason: 'tool_calls' },
    ]);
  });

  it('emits a single usage WireStreamChunk after the stream completes, from the last chunk carrying usageMetadata', async () => {
    const { client } = makeFakeStreamingGeminiClient([
      {
        candidates: [{ content: { parts: [{ text: 'hi' }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      },
      {
        candidates: [{ content: { parts: [{ text: ' there' }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
      },
      geminiStop,
    ]);
    const adapted = fromGemini(client);

    const chunks = await collect(
      adapted.chat.completions.createStream!(
        {
          model: 'gemini-3.1-flash-lite',
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        },
        { signal: new AbortController().signal },
      ),
    );

    expect(chunks.at(-1)).toEqual({
      type: 'usage',
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, prompt_tokens_details: {} },
    });
    // Only one usage chunk, even though two chunks carried usageMetadata.
    expect(chunks.filter((c) => c.type === 'usage')).toHaveLength(1);
  });

  it('throws LLMError(validation) when the client has no generateContentStream', async () => {
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({}));
    const adapted = fromGemini({ models: { generateContent } });

    await expect(
      collect(
        adapted.chat.completions.createStream!(
          {
            model: 'gemini-3.1-flash-lite',
            max_tokens: 100,
            messages: [{ role: 'user', content: 'hi' }],
          },
          { signal: new AbortController().signal },
        ),
      ),
    ).rejects.toMatchObject({ type: 'invalid_params' });
  });

  it("propagates .return() on the outer generator down to the underlying SDK stream's own .return()", async () => {
    const onReturn = vi.fn();
    const { client } = makeFakeStreamingGeminiClient(
      [{ candidates: [{ content: { parts: [{ text: 'partial' }] } }] }],
      onReturn,
    );
    const adapted = fromGemini(client);

    const stream = adapted.chat.completions.createStream!(
      {
        model: 'gemini-3.1-flash-lite',
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      },
      { signal: new AbortController().signal },
    );
    const iterator = stream[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.return?.(undefined);

    expect(onReturn).toHaveBeenCalledOnce();
  });

  it.each([
    { added: 'SAFETY RULE', part: { text: 'SAFETY RULE' } },
    { added: [{ type: 'text', text: 'SAFETY RULE' }], part: { text: 'SAFETY RULE' } },
  ])('sends every system message as its own instruction part', async ({ added, part }) => {
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    }));
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-2.5-flash',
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

    expect(generateContent.mock.calls[0]![0].config?.systemInstruction).toEqual({
      parts: [{ text: 'You are a bot' }, part],
    });
  });
});

describe('fromGemini() thinking budget on Gemini 2.5 Flash, end to end', () => {
  function budgetClient() {
    const reply = {
      candidates: [{ ...geminiStop.candidates[0], content: { parts: [{ text: 'ok' }] } }],
    };
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => reply);
    const generateContentStream = vi.fn((_params: unknown) =>
      Promise.resolve(fakeGeminiStream([reply]) as AsyncIterable<never>),
    );
    const client = { models: { generateContent, generateContentStream } } as GeminiClient;
    const sentBudgets = () =>
      [...generateContent.mock.calls, ...generateContentStream.mock.calls].map(
        ([request]) =>
          (request as { config?: { thinkingConfig?: { thinkingBudget?: number } } }).config
            ?.thinkingConfig?.thinkingBudget,
      );

    return { client, sentBudgets };
  }

  async function run(llm: VernLLM, stream: boolean, options: Record<string, unknown>) {
    const params = { userContent: 'hi', jsonMode: false, ...options };
    if (!stream) return void (await llm.call(params));

    const { chunks, finalResult } = await llm.call({ ...params, stream: true });
    await collect(chunks);
    await finalResult;
  }

  describe.each([{ stream: false }, { stream: true }])('stream: $stream', ({ stream }) => {
    it.each([
      { model: 'gemini-2.5-flash', sent: 24576 },
      { model: 'gemini-2.5-flash-lite', sent: 24576 },
      { model: 'models/gemini-2.5-flash-preview-09-2025', sent: 24576 },
      { model: 'gemini-2.5-pro', sent: 32000 },
    ])("sends reasoningEffort 'high' to $model as $sent", async ({ model, sent }) => {
      const { client, sentBudgets } = budgetClient();
      const llm = new VernLLM({ client: fromGemini(client), model });

      await run(llm, stream, { reasoningEffort: 'high' });

      expect(sentBudgets()).toEqual([sent]);
    });

    it('caps a custom reasoningEffortTokens value', async () => {
      const { client, sentBudgets } = budgetClient();
      const llm = new VernLLM({
        client: fromGemini(client, { reasoningEffortTokens: { high: 50000 } }),
        model: 'gemini-2.5-flash',
      });

      await run(llm, stream, { reasoningEffort: 'high' });

      expect(sentBudgets()).toEqual([24576]);
    });

    it.each([32000, 0, -1])('sends an explicit budgetTokens of %i unchanged', async (budget) => {
      const { client, sentBudgets } = budgetClient();
      const llm = new VernLLM({ client: fromGemini(client), model: 'gemini-2.5-flash' });

      await run(llm, stream, { budgetTokens: budget, reasoningEffort: 'high' });

      expect(sentBudgets()).toEqual([budget]);
    });

    it('caps for a Flash fallback behind a Pro primary', async () => {
      const fallback = budgetClient();
      const failing = vi.fn(async () => {
        throw Object.assign(new Error('unavailable'), { status: 503 });
      });
      const llm = new VernLLM({
        client: fromGemini({
          models: { generateContent: failing, generateContentStream: failing },
        }),
        model: 'gemini-2.5-pro',
        maxRetries: 0,
        fallback: { client: fromGemini(fallback.client), model: 'gemini-2.5-flash' },
      });

      await run(llm, stream, { reasoningEffort: 'high' });

      expect(failing).toHaveBeenCalledOnce();
      expect(fallback.sentBudgets()).toEqual([24576]);
    });
  });
});
