import { isToolCallResult, type FinishReason } from 'vern-llm';

import { isNonEmpty, stringify, stringifyWithinRedacted, toArguments } from './json.utils.js';
import { createTextPiece } from './textPiece.utils.js';

import type { Part, ResolvedCapture } from '../../types/index.js';
import type { Guard } from '../guard.utils.js';

const UNSERIALIZABLE_OUTPUT = '[unserializable output]';

/** A tools enabled call wraps a plain answer as `{ type: 'content', content }`. */
function unwrapContent(value: unknown): unknown {
  if (typeof value === 'object' && value !== null) {
    const candidate = value as { type?: unknown; content?: unknown };
    if (candidate.type === 'content' && 'content' in candidate) return candidate.content;
  }
  return value;
}

/** VernLLM's finish reasons that the GenAI conventions name differently. */
const SPEC_FINISH_REASONS: Partial<Record<FinishReason, string>> = {
  tool_calls: 'tool_call',
  guardrail: 'content_filter',
};

/**
 * The finish reason for the message. A provider that reports none leaves it to the answer's shape.
 * A plain answer can end in `tool_calls` when a forced tool carried structured output, which to the
 * caller is a normal stop.
 */
function finishReasonOf(reason: FinishReason | undefined, toolCall: boolean): string {
  if (toolCall && (reason === undefined || reason === 'stop')) return 'tool_call';
  if (reason === undefined || (!toolCall && reason === 'tool_calls')) return 'stop';
  return SPEC_FINISH_REASONS[reason] ?? reason;
}

/**
 * The result as `gen_ai.output.messages`. The spec requires a finish reason on every message.
 */
export function serializeOutput(
  value: unknown,
  capture: ResolvedCapture,
  guard: Guard,
  reason?: FinishReason,
): string | undefined {
  // Worked out once, since the builder below can run several times while fitting.
  const answer = unwrapContent(value);
  const toolCall = isToolCallResult(answer);
  const plainText = toolCall ? undefined : typeof answer === 'string' ? answer : stringify(answer);
  const toolArguments = toolCall ? answer.toolCalls.map((call) => stringify(call.arguments)) : [];

  return stringifyWithinRedacted(capture.maxLength, (budget, redacted) => {
    const piece = createTextPiece(capture, guard, budget, redacted);
    const parts: Part[] = [];

    const addText = (text: string): void => {
      const cut = piece(text);
      if (isNonEmpty(cut)) parts.push({ type: 'text', content: cut });
    };

    if (toolCall) {
      if (typeof answer.content === 'string') addText(answer.content);

      for (const [index, call] of answer.toolCalls.entries()) {
        const raw = toolArguments[index];
        const cut = raw === undefined ? undefined : piece(raw);
        parts.push({
          type: 'tool_call',
          id: call.id,
          name: call.name,
          ...(cut === undefined ? {} : { arguments: toArguments(cut) }),
        });
      }
    } else {
      if (plainText === undefined) parts.push({ type: 'text', content: UNSERIALIZABLE_OUTPUT });
      else addText(plainText);
    }

    return [{ role: 'assistant', parts, finish_reason: finishReasonOf(reason, toolCall) }];
  });
}
