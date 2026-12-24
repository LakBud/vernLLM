import { VernLLM } from 'vern-llm';
import { describe, expect, it, vi } from 'vitest';

import { fromBedrock } from '../../src/index.js';
import { stubbedClient, type ConverseHandler } from '../helpers.js';

describe('fromBedrock reasoning budget, end to end through VernLLM.call()', () => {
  it('Bedrock: budgetTokens reaches additionalModelRequestFields for a Claude model, reasoningTokens stays undefined (no native field)', async () => {
    const onUsage = vi.fn();

    const converse = vi.fn<ConverseHandler>(async () => ({
      output: { message: { content: [{ text: 'ok' }] } },
      usage: { inputTokens: 10, outputTokens: 30, totalTokens: 40 },
    }));

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient({ converse })),
      model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      onUsage,
    });

    await llm.call({
      userContent: 'hello',
      budgetTokens: 12000,
      maxTokens: 16000,
      jsonMode: false,
    });

    expect(converse).toHaveBeenCalledWith(
      expect.objectContaining({
        additionalModelRequestFields: { thinking: { type: 'enabled', budget_tokens: 12000 } },
      }),
      expect.anything(),
    );

    const reported = onUsage.mock.calls[0]![0];
    expect(reported.completionTokens).toBe(30);
    expect(reported.reasoningTokens).toBeUndefined();
  });

  it('Bedrock: budgetTokens dropped for a non-Claude model, end to end through VernLLM.call()', async () => {
    const converse = vi.fn<ConverseHandler>(async () => ({
      output: { message: { content: [{ text: 'ok' }] } },
      usage: { inputTokens: 10, outputTokens: 30, totalTokens: 40 },
    }));

    const llm = new VernLLM({
      client: fromBedrock(stubbedClient({ converse })),
      model: 'amazon.titan-text-premier-v1:0',
    });

    await llm.call({ userContent: 'hello', budgetTokens: 12000, jsonMode: false });

    expect('additionalModelRequestFields' in converse.mock.calls[0]![0]).toBe(false);
  });

  // Claude 4.7 and later, in any family, answer 400 to a manual budget.
  it.each([
    ['us.anthropic.claude-haiku-5-5-v1:0', { type: 'adaptive' }],
    ['anthropic.claude-sonnet-4-7-v1:0', { type: 'adaptive' }],
    ['anthropic.claude-haiku-4-5-20251001-v1:0', { type: 'enabled', budget_tokens: 4096 }],
    ['anthropic.claude-sonnet-4-6', { type: 'enabled', budget_tokens: 4096 }],
  ])('Bedrock: %s gets the thinking type it accepts', async (model, thinking) => {
    const converse = vi.fn<ConverseHandler>(async () => ({
      output: { message: { content: [{ text: 'ok' }] } },
    }));
    const llm = new VernLLM({ client: fromBedrock(stubbedClient({ converse })), model });

    await llm.call({ userContent: 'hi', reasoningEffort: 'low', maxTokens: 8000 });

    expect(converse.mock.calls[0]![0].additionalModelRequestFields).toEqual({ thinking });
  });

  it.each([
    ['a budget above the default maxTokens', { reasoningEffort: 'low' as const }],
    [
      'thinking with a forced tool',
      {
        reasoningEffort: 'low' as const,
        maxTokens: 8000,
        toolChoice: 'required' as const,
        tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
      },
    ],
  ])('Bedrock: %s falls back to the next target', async (_limit, params) => {
    const claude = vi.fn<ConverseHandler>();
    const other = vi.fn<ConverseHandler>(async () => ({
      output: { message: { content: [{ text: 'from nova' }] } },
    }));
    const llm = new VernLLM({
      client: fromBedrock(stubbedClient({ converse: claude })),
      model: 'anthropic.claude-sonnet-4-5-v1:0',
      fallback: {
        name: 'nova',
        client: fromBedrock(stubbedClient({ converse: other })),
        model: 'amazon.nova-pro-v1:0',
      },
      logger: 'silent',
    });

    await llm.call({ userContent: 'hi', ...params });

    expect(claude).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledOnce();
  });
});
