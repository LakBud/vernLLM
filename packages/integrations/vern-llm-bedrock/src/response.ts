import { LLMError, type FinishReason, type ThinkingBlock, type WireToolCall } from 'vern-llm';

import { bytesToBase64 } from './bytes.js';
import {
  assertForcedJsonSchemaToolInputIsObject,
  cutOffJson,
  throwMissingForcedJsonSchemaTool,
} from './structuredOutput.js';
import { createToolCallId } from './toolCallIds.js';
import { toWireUsage } from './usage.js';

import type {
  ContentBlock as BedrockContentBlock,
  ConverseResponse,
} from '@aws-sdk/client-bedrock-runtime';

/** `stopReason` values where the model or a guardrail declined. `refusal` is not in every SDK version. */
const REFUSAL_STOP_REASONS: ReadonlySet<string> = new Set([
  'guardrail_intervened',
  'content_filtered',
  'refusal',
]);

/**
 * Stop reasons that mean the answer finished, so a forced tool with no input is a real `{}`. Any
 * other reason, a new or missing one included, leaves it an empty answer.
 */
export const FINISHED_STOP_REASONS: ReadonlySet<string> = new Set([
  'tool_use',
  'end_turn',
  'stop_sequence',
]);

/** A forced tool's input with nothing in it. */
const isEmptyInput = (input: object) => Object.keys(input).length === 0;

/** What goes on the wire: a `FinishReason`, or the one stop that core turns into an error. */
type WireFinishReason = FinishReason | 'schema_enforcement_failed';

const FINISH_REASONS: Readonly<Record<string, WireFinishReason>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
  guardrail_intervened: 'guardrail',
  content_filtered: 'content_filter',
  refusal: 'refusal',
  schema_enforcement_failed: 'schema_enforcement_failed',
};

/** The wire finish reason for a Converse `stopReason`. */
export function bedrockFinishReason(stopReason: string | undefined): WireFinishReason | undefined {
  return stopReason ? (FINISH_REASONS[stopReason] ?? 'other') : undefined;
}

export function isRefusalStop(stopReason: string | undefined): boolean {
  return stopReason !== undefined && REFUSAL_STOP_REASONS.has(stopReason);
}

/** The reasoning blocks of a Converse response, in order, in VernLLM's shape. */
function toThinkingBlocks(content: BedrockContentBlock[]): ThinkingBlock[] {
  return content.flatMap((block): ThinkingBlock[] => {
    const reasoning = block.reasoningContent;
    if (!reasoning) return [];

    if (reasoning.redactedContent) {
      return [{ type: 'redacted_thinking', data: bytesToBase64(reasoning.redactedContent) }];
    }

    return [
      {
        type: 'thinking',
        thinking: reasoning.reasoningText?.text ?? '',
        signature: reasoning.reasoningText?.signature ?? '',
      },
    ];
  });
}

export function toWireResponse(
  response: ConverseResponse,
  toolName: string | undefined,
  structured = false,
) {
  const blocks = response.output?.message?.content ?? [];
  const thinking = toThinkingBlocks(blocks);
  let text: string;
  let wireToolCalls: WireToolCall[] | undefined;
  let incomplete = false;

  if (toolName) {
    // The forced tool's parsed input is the structured output; serialize it
    // back to text so it follows every other adapter's string contract.
    const toolUse = blocks.find((block) => block.toolUse?.name === toolName)?.toolUse;

    const stop = bedrockFinishReason(response.stopReason);

    if (stop === 'schema_enforcement_failed') {
      // Core fails it with its own code, whatever came back.
      text = '';
    } else if (stop === 'length' || response.stopReason === 'model_context_window_exceeded') {
      incomplete = true;
      text = cutOffJson(toolUse?.input);
    } else if (toolUse) {
      const { input } = toolUse;
      assertForcedJsonSchemaToolInputIsObject(toolName, input);
      const unfinished = !FINISHED_STOP_REASONS.has(response.stopReason ?? '');
      text = unfinished && isEmptyInput(input) ? '' : JSON.stringify(input);
    } else if (isRefusalStop(response.stopReason)) {
      // A refusal never calls the tool; core fails it as model_refused.
      text = '';
    } else {
      throwMissingForcedJsonSchemaTool(toolName);
    }
  } else {
    text = blocks.map((c) => c.text ?? '').join('');

    const toolUses = blocks.flatMap((block) => (block.toolUse ? [block.toolUse] : []));

    if (toolUses.length) {
      wireToolCalls = toolUses.map((toolUse, i) => {
        if (!toolUse.name) {
          throw new LLMError(
            `Bedrock returned a toolUse block without a name at index ${i}.`,
            'validation',
          );
        }

        return {
          id: toolUse.toolUseId ?? createToolCallId(toolUse.name),
          type: 'function' as const,
          function: { name: toolUse.name, arguments: JSON.stringify(toolUse.input ?? {}) },
        };
      });
    }

    // Core can't see this cutoff: the finish reason is `other`.
    incomplete =
      response.stopReason === 'model_context_window_exceeded' &&
      !wireToolCalls &&
      (structured || !text.trim());
  }

  return {
    choices: [
      {
        message: {
          content: text,
          ...(wireToolCalls ? { tool_calls: wireToolCalls } : {}),
          ...(thinking.length ? { thinking } : {}),
          ...(isRefusalStop(response.stopReason) ? { refusal: response.stopReason } : {}),
        },
        ...(response.stopReason ? { finish_reason: bedrockFinishReason(response.stopReason) } : {}),
        ...(incomplete ? { incomplete } : {}),
      },
    ],
    usage: toWireUsage(response.usage),
  };
}
