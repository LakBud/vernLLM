import { describe, expect, it, vi } from 'vitest';

import { fromAnthropic, type AnthropicClient } from '../../../src/adapters/claude/index.js';
import { fromGemini, type GeminiClient } from '../../../src/adapters/gemini/index.js';
import { fromOpenAICompatible } from '../../../src/adapters/openai/index.js';
import { VernLLM } from '../../../src/vernLLM.js';
import { createMockClient, jsonResponse } from '../../helpers.js';

describe('Reasoning budget integration', () => {
  it('OpenAI-compatible: budgetTokens converts to reasoning_effort on the wire, reasoningTokens comes back via onUsage', async () => {
    const onUsage = vi.fn();

    const { client: rawClient, create } = createMockClient([
      jsonResponse(
        { answer: 'ok' },
        {
          prompt_tokens: 10,
          completion_tokens: 50,
          total_tokens: 60,
          completion_tokens_details: { reasoning_tokens: 30 },
        },
      ),
    ]);

    // `createMockClient` builds a raw `LLMClient`, matching the wire shape
    // directly, no adapter in front of it. The budget_tokens -> reasoning_effort
    // conversion for OpenAI-compatible providers lives in `fromOpenAICompatible`
    // itself (see applyReasoningBudget in adapters/openai/reasoning.ts), not in
    // `requestBuilder`, so this test needs the real adapter wrapping the mock
    // to exercise that conversion, unlike the other three providers below,
    // whose adapters vernLLM constructs directly.
    const client = fromOpenAICompatible(rawClient);

    const llm = new VernLLM({ client, model: 'gpt-test', onUsage });

    await llm.call({
      userContent: 'hello',
      budgetTokens: 20000,
      jsonMode: true,
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ reasoning_effort: 'high' }),
      expect.anything(),
    );
    expect('budget_tokens' in create.mock.calls[0]![0]).toBe(false);

    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ completionTokens: 50, reasoningTokens: 30 }),
    );
  });

  it('Anthropic: budgetTokens reaches thinking.budget_tokens, thinking_tokens comes back as reasoningTokens', async () => {
    const onUsage = vi.fn();

    const create = vi.fn<AnthropicClient['messages']['create']>(async () => ({
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 10,
        output_tokens: 40,
        output_tokens_details: { thinking_tokens: 25 },
      },
    }));

    const llm = new VernLLM({
      client: fromAnthropic({ messages: { create } }),
      model: 'claude-test',
      onUsage,
    });

    await llm.call({ userContent: 'hello', budgetTokens: 9000, maxTokens: 12000, jsonMode: false });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ thinking: { type: 'enabled', budget_tokens: 9000 } }),
      expect.anything(),
    );

    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ completionTokens: 40, reasoningTokens: 25 }),
    );
  });

  it('Gemini 3: reasoningEffort maps directly onto thinkingConfig.thinkingLevel, thoughtsTokenCount comes back as reasoningTokens', async () => {
    const onUsage = vi.fn();

    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 35,
        totalTokenCount: 58,
        thoughtsTokenCount: 18,
      },
    }));

    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-3.1-flash-lite',
      onUsage,
    });

    await llm.call({ userContent: 'hello', reasoningEffort: 'low', jsonMode: false });

    expect(generateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ thinkingConfig: { thinkingLevel: 'LOW' } }),
      }),
    );

    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ completionTokens: 53, reasoningTokens: 18 }),
    );
  });

  it('Gemini 2.5: reasoningEffort still converts to thinkingConfig.thinkingBudget, unchanged', async () => {
    const onUsage = vi.fn();

    const generateContent = vi.fn<GeminiClient['models']['generateContent']>(async () => ({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 35,
        totalTokenCount: 58,
        thoughtsTokenCount: 18,
      },
    }));

    const llm = new VernLLM({
      client: fromGemini({ models: { generateContent } }),
      model: 'gemini-2.5-flash',
      onUsage,
    });

    await llm.call({ userContent: 'hello', reasoningEffort: 'low', jsonMode: false });

    expect(generateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ thinkingConfig: { thinkingBudget: 4096 } }),
      }),
    );

    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ completionTokens: 53, reasoningTokens: 18 }),
    );
  });

  it.each([
    { stream: false, candidates: 50, thoughts: 900, completion: 950 },
    { stream: true, candidates: 50, thoughts: 900, completion: 950 },
    // A reply cut off while still thinking reports no candidate tokens.
    { stream: false, candidates: undefined, thoughts: 900, completion: 900 },
    { stream: true, candidates: 50, thoughts: undefined, completion: 50 },
    { stream: false, candidates: undefined, thoughts: undefined, completion: 0 },
  ])(
    'Gemini: thinking tokens count as completion tokens (stream $stream, $candidates + $thoughts)',
    async ({ stream, candidates, thoughts, completion }) => {
      const onUsage = vi.fn();
      const response = {
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: candidates,
          thoughtsTokenCount: thoughts,
          totalTokenCount: 100 + completion,
        },
      };
      const llm = new VernLLM({
        client: fromGemini({
          models: {
            generateContent: async () => response,
            generateContentStream: async () =>
              (async function* () {
                yield response;
              })(),
          },
        }),
        model: 'gemini-2.5-pro',
        onUsage,
      });

      const result = await llm.call({ userContent: 'hi', stream });
      if (stream) await (result as { finalResult: Promise<unknown> }).finalResult;

      expect(onUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          promptTokens: 100,
          completionTokens: completion,
          totalTokens: 100 + completion,
        }),
      );
    },
  );

  // Claude 4.7 and later, in any family, answer 400 to a manual budget.
  it.each([
    ['claude-haiku-5-5', { type: 'adaptive' }],
    ['claude-haiku-4-7-20260101', { type: 'adaptive' }],
    ['claude-sonnet-4-7', { type: 'adaptive' }],
    ['claude-haiku-4-5', { type: 'enabled', budget_tokens: 4096 }],
    ['claude-opus-4-5', { type: 'enabled', budget_tokens: 4096 }],
    ['claude-sonnet-4-5', { type: 'enabled', budget_tokens: 4096 }],
    ['claude-opus-4-6', { type: 'enabled', budget_tokens: 4096 }],
    ['claude-sonnet-4-6', { type: 'enabled', budget_tokens: 4096 }],
  ])('Anthropic: %s gets the thinking type it accepts', async (model, thinking) => {
    const create = vi.fn<AnthropicClient['messages']['create']>(async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));
    const llm = new VernLLM({ client: fromAnthropic({ messages: { create } }), model });

    await llm.call({ userContent: 'hi', reasoningEffort: 'low', maxTokens: 8000 });

    expect(create.mock.calls[0]![0].thinking).toEqual(thinking);
  });

  describe('a Claude only limit falls back to the next target', () => {
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }];
    const limits = [
      {
        limit: 'a budget above the default maxTokens',
        params: { reasoningEffort: 'low' as const },
      },
      { limit: 'a budget below 1024', params: { budgetTokens: 0 } },
      {
        limit: 'thinking with a forced tool',
        params: {
          reasoningEffort: 'low' as const,
          maxTokens: 8000,
          toolChoice: 'required' as const,
          tools,
        },
      },
    ];

    const gemini = () => {
      const response = {
        candidates: [{ content: { parts: [{ text: 'from gemini' }] }, finishReason: 'STOP' }],
      };
      return fromGemini({
        models: {
          generateContent: async () => response,
          generateContentStream: async () =>
            (async function* () {
              yield response;
            })(),
        },
      });
    };

    const claude = () => {
      const create = vi.fn<AnthropicClient['messages']['create']>();
      return { create, client: fromAnthropic({ messages: { create } }) };
    };

    it.each(limits.flatMap((row) => [false, true].map((stream) => ({ ...row, stream }))))(
      '$limit (stream $stream), without counting against the breaker',
      async ({ params, stream }) => {
        const { create, client } = claude();
        const llm = new VernLLM({
          client,
          model: 'claude-sonnet-4-5',
          maxRetries: 2,
          circuitBreaker: { threshold: 1, cooldownMs: 60_000 },
          fallback: { name: 'gemini', client: gemini(), model: 'gemini-2.5-flash' },
          logger: 'silent',
        });

        const result = await llm.call({ userContent: 'hi', stream, ...params });
        const value = stream
          ? await (result as { finalResult: Promise<unknown> }).finalResult
          : result;

        expect(value).toEqual(
          'tools' in params ? expect.objectContaining({ content: 'from gemini' }) : 'from gemini',
        );
        expect(create).not.toHaveBeenCalled();
        expect(llm.getCircuitState()).toBe('closed');
      },
    );

    it('throws the unsupported_capability error when it is the only target', async () => {
      const llm = new VernLLM({ client: claude().client, model: 'claude-sonnet-4-5' });

      await expect(llm.call({ userContent: 'hi', budgetTokens: 0 })).rejects.toMatchObject({
        type: 'invalid_params',
        code: 'unsupported_capability',
        issues: { capability: 'thinking_budget' },
      });
    });
  });
});
