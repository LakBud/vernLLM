import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  fromGemini,
  fromOpenAICompatible,
  type GeminiClient,
} from '../../../../src/adapters/index.js';
import { defineTool, LLMError, type ToolCall } from '../../../../src/index.js';
import { VernLLM } from '../../../../src/vernLLM.js';
import { at, drain, geminiStop } from '../../../helpers.js';

type GenerateContent = GeminiClient['models']['generateContent'];
type GeminiParams = Parameters<GenerateContent>[0];
type GeminiResult = Awaited<ReturnType<GenerateContent>>;

const weatherTool = {
  name: 'weather',
  description: 'Gets the weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
};
const timeTool = {
  name: 'time',
  description: 'Gets the time in a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
};

const signed = (thoughtSignature: string) => ({ gemini: { thoughtSignature } });

function modelParts(parts: unknown[]): GeminiResult {
  return { candidates: [{ content: { parts: parts as never } }] };
}

const answer = modelParts([{ text: 'done' }]);

/** A fake Gemini client answering with `responses` in order, recording each request. */
function fakeGemini(...responses: GeminiResult[]) {
  const generateContent = vi.fn<GenerateContent>(async () => responses.shift() ?? answer);

  return { client: { models: { generateContent } } satisfies GeminiClient, generateContent };
}

function sentContents(generateContent: { mock: { calls: [GeminiParams][] } }, index: number) {
  return at(generateContent.mock.calls, index)[0].contents;
}

/** The JSON round trip an application storing history between turns performs. */
const stored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe('Gemini tool call replay through VernLLM', () => {
  it('keeps a parallel pair signed only on its first call, and orders the results by call', async () => {
    const { client, generateContent } = fakeGemini(
      modelParts([
        {
          functionCall: { id: 'a', name: 'weather', args: { city: 'Oslo' } },
          thoughtSignature: 'sig-a',
        },
        { functionCall: { id: 'b', name: 'time', args: { city: 'Oslo' } } },
      ]),
    );
    const llm = new VernLLM({ client: fromGemini(client), model: 'gemini-test' });

    const first = await llm.call({ userContent: 'Oslo?', tools: [weatherTool, timeTool] });
    if (first.type !== 'tool_calls') throw new Error('expected tool calls');

    expect(first.toolCalls[0]?.providerMetadata).toEqual(signed('sig-a'));
    expect(first.toolCalls[1]).not.toHaveProperty('providerMetadata');

    await llm.call({
      userContent: 'Oslo?',
      tools: [weatherTool, timeTool],
      history: [
        { role: 'assistant', toolCalls: stored(first.toolCalls) },
        {
          role: 'tool',
          // Finished in the other order, as parallel work often does.
          toolResults: [
            { toolCallId: 'b', content: '12:00' },
            { toolCallId: 'a', content: { temp: -3 } },
          ],
        },
      ],
    });

    const contents = sentContents(generateContent, 1);
    expect(contents[0]).toEqual({
      role: 'model',
      parts: [
        {
          functionCall: { id: 'a', name: 'weather', args: { city: 'Oslo' } },
          thoughtSignature: 'sig-a',
        },
        { functionCall: { id: 'b', name: 'time', args: { city: 'Oslo' } } },
      ],
    });
    expect(contents[1]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { id: 'a', name: 'weather', response: { temp: -3 } } },
        { functionResponse: { id: 'b', name: 'time', response: { output: '12:00' } } },
      ],
    });
  });

  it('keeps each sequential step its own signature when names repeat', async () => {
    // Before Gemini 3 there is no native id, so each step gets a synthesized one.
    const { client, generateContent } = fakeGemini(
      modelParts([
        { functionCall: { name: 'weather', args: { city: 'A' } }, thoughtSignature: 's1' },
      ]),
      modelParts([
        { functionCall: { name: 'weather', args: { city: 'B' } }, thoughtSignature: 's2' },
      ]),
    );
    const llm = new VernLLM({ client: fromGemini(client), model: 'gemini-test' });

    const step1 = await llm.call({ userContent: 'A then B', tools: [weatherTool] });
    if (step1.type !== 'tool_calls') throw new Error('expected tool calls');
    const history1 = [
      { role: 'assistant' as const, toolCalls: stored(step1.toolCalls) },
      {
        role: 'tool' as const,
        toolResults: [{ toolCallId: step1.toolCalls[0]!.id, content: 'cold' }],
      },
    ];

    const step2 = await llm.call({
      userContent: 'A then B',
      tools: [weatherTool],
      history: history1,
    });
    if (step2.type !== 'tool_calls') throw new Error('expected tool calls');

    await llm.call({
      userContent: 'A then B',
      tools: [weatherTool],
      history: [
        ...history1,
        { role: 'assistant', toolCalls: stored(step2.toolCalls) },
        { role: 'tool', toolResults: [{ toolCallId: step2.toolCalls[0]!.id, content: 'warm' }] },
      ],
    });

    const contents = sentContents(generateContent, 2);
    expect(contents.filter((c) => c.role === 'model')).toEqual([
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: step1.toolCalls[0]!.id, name: 'weather', args: { city: 'A' } },
            thoughtSignature: 's1',
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: step2.toolCalls[0]!.id, name: 'weather', args: { city: 'B' } },
            thoughtSignature: 's2',
          },
        ],
      },
    ]);
  });

  it('sends unsigned legacy history unchanged, with no signature field', async () => {
    const { client, generateContent } = fakeGemini(answer);
    const llm = new VernLLM({ client: fromGemini(client), model: 'gemini-test' });

    await llm.call({
      userContent: 'Oslo?',
      tools: [weatherTool],
      history: [
        {
          role: 'assistant',
          toolCalls: [{ id: 'c', name: 'weather', arguments: { city: 'Oslo' } }],
        },
        { role: 'tool', toolResults: [{ toolCallId: 'c', content: 'cold' }] },
      ],
    });

    expect(sentContents(generateContent, 0)[0]).toEqual({
      role: 'model',
      parts: [{ functionCall: { id: 'c', name: 'weather', args: { city: 'Oslo' } } }],
    });
  });

  it('keeps the signature when argumentsSchema transforms the arguments', async () => {
    const { client } = fakeGemini(
      modelParts([
        {
          functionCall: { id: 'a', name: 'weather', args: { city: 'oslo' } },
          thoughtSignature: 's',
        },
      ]),
    );
    const llm = new VernLLM({ client: fromGemini(client), model: 'gemini-test' });
    const tool = defineTool({
      ...weatherTool,
      argumentsSchema: z.object({ city: z.string().transform((city) => city.toUpperCase()) }),
    });

    const result = await llm.call({ userContent: 'Oslo?', tools: [tool] });

    expect(result).toEqual({
      type: 'tool_calls',
      toolCalls: [
        { id: 'a', name: 'weather', arguments: { city: 'OSLO' }, providerMetadata: signed('s') },
      ],
    });
  });

  it('replays the signature from a cache hit and to an in-flight joiner', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const generateContent = vi.fn<GenerateContent>();
    const generateContentStream = vi.fn(async () => {
      await gate;
      return (async function* () {
        yield modelParts([
          {
            functionCall: { id: 'a', name: 'weather', args: { city: 'Oslo' } },
            thoughtSignature: 's',
          },
        ]);
        yield geminiStop;
      })();
    });
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent, generateContentStream } }),
      model: 'gemini-test',
    });
    const cached = () =>
      llm.cachedCall({
        cacheKey: 'weather',
        ttl: 60,
        call: { userContent: 'Oslo?', tools: [weatherTool], stream: true },
      });

    // Both start before the stream opens, so the second joins the first in flight.
    const pending = [cached(), cached()];
    release();
    const [owner, joiner] = await Promise.all(pending);

    const expectedDelta = {
      type: 'tool_call_delta',
      index: 0,
      id: 'a',
      name: 'weather',
      argsDelta: '{"city":"Oslo"}',
      complete: true,
      providerMetadata: signed('s'),
    };

    await drain(owner!.chunks);
    expect(await drain(joiner!.chunks)).toEqual([expectedDelta]);

    const hit = await cached();
    expect(await drain(hit.chunks)).toEqual([expectedDelta]);
    await expect(hit.finalResult).resolves.toMatchObject({
      toolCalls: [{ providerMetadata: signed('s') }],
    });
    expect(generateContentStream).toHaveBeenCalledTimes(1);
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('sends the signature only to the Gemini target, never to an OpenAI-compatible fallback', async () => {
    const gemini = vi.fn<GenerateContent>(async () => {
      throw Object.assign(new Error('unavailable'), { status: 503 });
    });
    const openai = vi.fn(async (_params: Record<string, unknown>) => ({
      choices: [{ message: { content: 'from fallback' } }],
    }));
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent: gemini } }),
      model: 'gemini-test',
      maxRetries: 0,
      fallback: {
        client: fromOpenAICompatible({ chat: { completions: { create: openai } } }),
        model: 'gpt-test',
        maxRetries: 0,
      },
    });
    const toolCalls: ToolCall[] = [
      { id: 'a', name: 'weather', arguments: { city: 'Oslo' }, providerMetadata: signed('s') },
    ];
    const history = [
      { role: 'assistant' as const, toolCalls },
      { role: 'tool' as const, toolResults: [{ toolCallId: 'a', content: 'cold' }] },
    ];

    const result = await llm.call({ userContent: 'Oslo?', tools: [weatherTool], history });

    expect(result).toEqual({ type: 'content', content: 'from fallback' });
    expect(at(gemini.mock.calls, 0)[0].contents[0]?.parts[0]).toMatchObject({
      thoughtSignature: 's',
    });
    const fallbackBody = JSON.stringify(at(openai.mock.calls, 0)[0]);
    expect(fallbackBody).not.toContain('providerMetadata');
    expect(fallbackBody).not.toContain('thoughtSignature');
    // The caller's history is left as it was.
    expect(toolCalls[0]?.providerMetadata).toEqual(signed('s'));
  });

  it('leaves the signature out of request snapshots without changing what is sent', async () => {
    const generateContent = vi
      .fn<GenerateContent>()
      .mockRejectedValue(Object.assign(new Error('busy'), { status: 503 }));
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-test',
      maxRetries: 1,
      baseDelayMs: 1,
    });

    const failed = await llm
      .call({
        userContent: 'Oslo?',
        tools: [weatherTool],
        history: [
          {
            role: 'assistant',
            toolCalls: [
              { id: 'a', name: 'weather', arguments: {}, providerMetadata: signed('s') },
              { id: 'b', name: 'weather', arguments: {} },
            ],
          },
          {
            role: 'tool',
            toolResults: [
              { toolCallId: 'a', content: '1' },
              { toolCallId: 'b', content: '2' },
            ],
          },
        ],
      })
      .catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(LLMError);
    const snapshot = JSON.stringify((failed as LLMError).attempts?.[0]?.request?.body);
    expect(snapshot).toContain('"tool_calls"');
    expect(snapshot).not.toContain('providerMetadata');
    expect(at(generateContent.mock.calls, 0)[0].contents[0]?.parts[0]).toMatchObject({
      thoughtSignature: 's',
    });
  });

  it.each([false, true])(
    'gives ids that Claude accepts and that stay unique across turns (stream %s)',
    async (stream) => {
      const call = modelParts([{ functionCall: { name: 'get.weather now', args: {} } }]);
      const llm = new VernLLM({
        client: fromGemini({
          models: {
            generateContent: async () => call,
            generateContentStream: async () =>
              (async function* () {
                yield call;
                yield geminiStop;
              })(),
          },
        }),
        model: 'gemini-2.5-flash',
      });
      const tools = [{ ...weatherTool, name: 'get.weather now' }];

      const ids: string[] = [];
      for (let turn = 0; turn < 2; turn++) {
        const result = await llm.call({ userContent: 'hi', tools, stream });
        const settled = stream
          ? await (result as unknown as { finalResult: Promise<unknown> }).finalResult
          : result;
        ids.push(...(settled as { toolCalls: ToolCall[] }).toolCalls.map((c) => c.id));
      }

      expect(new Set(ids).size).toBe(2);
      for (const id of ids) expect(id).toMatch(/^get_weather_now_[0-9a-f]{16}$/);
    },
  );

  it.each([
    { content: 'card declined', response: { error: 'card declined' } },
    { content: '{"code":402}', response: { error: { code: 402 } } },
    { content: '{"error":"declined","code":402}', response: { error: 'declined', code: 402 } },
    { content: '{"error":null}', response: { error: { error: null } } },
    { content: '', response: { error: '' } },
  ])('sends a failed tool result $content under error', async ({ content, response }) => {
    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    }));
    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-3.5-flash',
    });

    await llm.call({
      userContent: 'go on',
      jsonMode: false,
      history: [
        { role: 'user', content: 'q' },
        { role: 'assistant', toolCalls: [{ id: '1', name: 'pay', arguments: {} }] },
        { role: 'tool', toolResults: [{ toolCallId: '1', content, isError: true }] },
      ],
    });

    expect(generateContent.mock.calls[0]![0].contents[2]!.parts).toEqual([
      { functionResponse: { id: '1', name: 'pay', response } },
    ]);
  });
});
