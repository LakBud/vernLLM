import { LLMError } from '../../../../types/errors.js';
import { describeError } from '../errors.utils.js';
import { toWireToolCalls } from '../wire.utils.js';

import type {
  AssistantContent,
  CallParams,
  ConversationTurn,
  WireMessage,
  WireToolChoice,
} from '../../../../types/index.js';

/**
 * Serializes `ConversationTurn` assistant content for the wire. Strings
 * pass through unchanged. Parsed JSON values are `JSON.stringify`'d.
 */
export function serializeAssistantContent(content: AssistantContent): string {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

/**
 * Something the caller passed that can't become a request, such as a `BigInt` in a tool result. Left
 * as a raw throw it would be retried and count against a provider that was never asked.
 */
export function unbuildableRequest(error: unknown): LLMError {
  if (error instanceof LLMError) return error;

  return new LLMError(`The request could not be built: ${describeError(error)}`, 'invalid_params', {
    cause: error,
  });
}

/** Every field a call takes. A record, so the compiler rejects one that is missing. */
const CALL_FIELDS = Object.keys({
  systemPrompt: true,
  userContent: true,
  history: true,
  temperature: true,
  jsonMode: true,
  maxTokens: true,
  requestId: true,
  signal: true,
  deadlineMs: true,
  chunkIdleTimeoutMs: true,
  model: true,
  reasoningEffort: true,
  budgetTokens: true,
  jsonSchema: true,
  schema: true,
  tools: true,
  toolChoice: true,
  stream: true,
  meta: true,
  context: true,
  state: true,
  targets: true,
  reserveUsage: true,
  refundUsage: true,
} satisfies Record<keyof CallParams, true>) as (keyof CallParams)[];

/**
 * `params` with its own copy of `history`, so what the caller does to theirs can't reach a retry. A
 * class instance becomes a plain object, so the copies made later keep all of it. Every call passes
 * through here before anything is reserved, read from the cache or sent, so a schema that could
 * never run is rejected here too.
 */
export function withOwnHistory<P extends Pick<CallParams<unknown>, 'history' | 'schema' | 'tools'>>(
  params: P,
): P {
  const own = isPlain(params) ? params : readFields(params);
  assertRunnableSchemas(own);
  // History may come from untyped code. A malformed one is left for the request to reject.
  if (!Array.isArray(own.history)) return own;

  return { ...own, history: own.history.map(copyTurn) };
}

/**
 * Throws `invalid_params` for a `schema` or `argumentsSchema` without `safeParse`, such as a raw
 * ArkType, Valibot or TypeBox schema. Left alone it fails only once the answer is paid for.
 */
function assertRunnableSchemas(params: Pick<CallParams<unknown>, 'schema' | 'tools'>) {
  // Reading them runs the caller's getters, which may throw.
  try {
    const { schema, tools } = params;
    assertSafeParse(schema, '`schema`');

    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      assertSafeParse(tool?.argumentsSchema, `\`argumentsSchema\` of tool "${tool?.name}"`);
    }
  } catch (error) {
    throw unbuildableRequest(error);
  }
}

function assertSafeParse(schema: unknown, label: string): void {
  // Falsy is skipped when the answer is checked too. An ArkType schema is a function.
  if (!schema || typeof (schema as { safeParse?: unknown }).safeParse === 'function') return;

  throw new LLMError(
    `${label} has no \`safeParse\` method, so the answer could not be checked. Wrap the validator ` +
      'in `{ safeParse(data) }` returning `{ success, data }` or `{ success, error }`, see ' +
      'https://vernllm.dev/docs/customization/schema#using-other-validators',
    'invalid_params',
  );
}

/** Whether spreading `value` keeps all of it. A class instance would lose its getters. */
function isPlain(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Copies a plain object only, and passes a class instance on as it is. */
function copyTurn<T>(turn: T): T {
  return turn && isPlain(turn) ? { ...turn } : turn;
}

/** A class instance as a plain object. Reads no inherited field but those a call takes. */
function readFields<P extends object>(params: P): P {
  const fields = { ...params } as Record<string, unknown>;
  for (const key of CALL_FIELDS) {
    if (key in fields || !(key in params)) continue;
    const value: unknown = params[key as keyof P];
    // A hook written as a method still needs the instance.
    fields[key] = typeof value === 'function' ? value.bind(params) : value;
  }
  return fields as P;
}

/** The two ways to ask for reasoning. `null` asks for none through that field. */
export interface ReasoningSetting {
  reasoningEffort?: CallParams['reasoningEffort'];
  budgetTokens?: CallParams['budgetTokens'];
}

/**
 * `own` over `inherited`. Setting either field replaces both inherited ones, since adapters prefer
 * their native field and an inherited one would win. `null` clears its own field only.
 */
export function layerReasoning<O extends ReasoningSetting, I extends ReasoningSetting>(
  own: O,
  inherited: I,
) {
  const replaces = Boolean(own.reasoningEffort) || (own.budgetTokens ?? null) !== null;
  const rest: ReasoningSetting = replaces ? {} : inherited;

  return {
    reasoningEffort: own.reasoningEffort === undefined ? rest.reasoningEffort : own.reasoningEffort,
    budgetTokens: own.budgetTokens === undefined ? rest.budgetTokens : own.budgetTokens,
  };
}

/**
 * Throws when a schema can't be sent. A provider SDK serializes the request only as it sends it,
 * too late to blame the caller. Checked on every request, since a reused schema can have changed.
 */
export function assertSerializable(
  tools: CallParams<unknown>['tools'],
  jsonSchema: CallParams<unknown>['jsonSchema'],
): void {
  tools?.forEach((tool) => JSON.stringify(tool.parameters));
  JSON.stringify(jsonSchema?.schema);
}

/**
 * Rejects an empty `tools`, duplicate names, `toolChoice` without `tools`, and a `toolChoice`
 * naming an unknown tool, all as `invalid_params`.
 */
export function validateTools(
  tools: CallParams<unknown>['tools'],
  toolChoice: CallParams<unknown>['toolChoice'],
): void {
  if (tools && tools.length === 0) {
    throw new LLMError(
      '`tools` was an empty array. This is almost always a bug (e.g. a filtered tool list ' +
        'that ended up empty). An empty `tools` array still switches on tool-call mode ' +
        '(response shape, wire format) with nothing for the model to call. ' +
        'Omit `tools` entirely for a normal call, or make sure the array is non-empty.',
      'invalid_params',
    );
  }

  if (tools) {
    const seen = new Set<string>();
    const duplicates = new Set<string>();

    for (const tool of tools) {
      if (seen.has(tool.name)) duplicates.add(tool.name);
      seen.add(tool.name);
    }

    if (duplicates.size) {
      throw new LLMError(
        `\`tools\` has duplicate name(s): [${[...duplicates].join(', ')}]. Tool names must be unique.`,
        'invalid_params',
        { code: 'duplicate_tool_names', issues: { names: [...duplicates] } },
      );
    }
  }

  if (toolChoice && !tools) {
    throw new LLMError(
      '`toolChoice` was set without `tools`. There is nothing for it to choose between. ' +
        'Set `tools`, or remove `toolChoice`.',
      'invalid_params',
    );
  }

  if (tools && typeof toolChoice === 'object' && !tools.some((t) => t.name === toolChoice.name)) {
    throw new LLMError(
      `toolChoice names "${toolChoice.name}", which is not in \`tools\` ([${tools.map((t) => t.name).join(', ')}]).`,
      'invalid_params',
      {
        code: 'unknown_tool_choice',
        issues: { requested: toolChoice.name, available: tools.map((t) => t.name) },
      },
    );
  }
}

/** A native `jsonSchema` when given, else `json_object` when JSON is wanted, else no format. */
export function buildResponseFormat(
  jsonSchema: CallParams<unknown>['jsonSchema'],
  useJson: boolean,
) {
  if (jsonSchema) {
    return {
      type: 'json_schema' as const,
      json_schema: {
        name: jsonSchema.name,
        schema: jsonSchema.schema,
        strict: jsonSchema.strict ?? true,
        description: jsonSchema.description,
      },
    };
  }

  return useJson ? { type: 'json_object' as const } : undefined;
}

/** Maps VernLLM's app-facing `ToolChoice` onto the OpenAI-shaped wire `tool_choice`. */
export function buildWireToolChoice(toolChoice: CallParams<unknown>['toolChoice']): WireToolChoice {
  if (!toolChoice || toolChoice === 'auto') return 'auto';
  if (toolChoice === 'none' || toolChoice === 'required') return toolChoice;

  return { type: 'function', function: { name: toolChoice.name } };
}

/**
 * One turn as wire messages. A tool turn expands to one `tool` message per result, since the wire
 * format wants one per `tool_call_id`.
 */
export function turnToWireMessages(turn: ConversationTurn, adapterName?: string): WireMessage[] {
  if (turn.role === 'tool') {
    return (turn.toolResults ?? []).map((tr) => ({
      role: 'tool' as const,
      tool_call_id: tr.toolCallId,
      content: typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content ?? null),
      ...(tr.isError ? { is_error: true } : {}),
    }));
  }

  if (turn.role === 'assistant' && turn.toolCalls?.length) {
    return [
      {
        role: 'assistant' as const,
        ...(turn.content !== undefined ? { content: serializeAssistantContent(turn.content) } : {}),
        tool_calls: toWireToolCalls(turn.toolCalls, adapterName),
        ...(turn.thinking?.length ? { thinking: turn.thinking } : {}),
      },
    ];
  }

  if (turn.role === 'assistant') {
    return [
      {
        role: 'assistant' as const,
        content: serializeAssistantContent(turn.content === undefined ? '' : turn.content),
        ...(turn.thinking?.length ? { thinking: turn.thinking } : {}),
      },
    ];
  }

  return [{ role: turn.role as 'user', content: turn.content ?? '' }];
}

/**
 * Throws `LLMError('invalid_params')` unless `thinking` is an array of
 * well formed blocks. Checked locally since a malformed block would only
 * come back as a provider 400 after a round trip.
 */
function assertValidThinking(thinking: unknown, index: number): void {
  if (!Array.isArray(thinking)) {
    throw new LLMError(`history[${index}].thinking must be an array`, 'invalid_params');
  }

  for (const [blockIndex, block] of thinking.entries()) {
    const candidate = block as Partial<Record<string, unknown>> | null;
    const valid =
      typeof candidate === 'object' &&
      candidate !== null &&
      ((candidate.type === 'thinking' &&
        typeof candidate.thinking === 'string' &&
        typeof candidate.signature === 'string') ||
        (candidate.type === 'redacted_thinking' && typeof candidate.data === 'string'));

    if (!valid) {
      throw new LLMError(
        `history[${index}].thinking[${blockIndex}] must be { type: 'thinking', thinking, signature } or { type: 'redacted_thinking', data }, as returned on ToolCallResult.thinking`,
        'invalid_params',
      );
    }
  }
}

/**
 * Validates `history` alternates user/assistant turns, since providers
 * like Anthropic/Gemini reject or mishandle consecutive same-role turns.
 */
export function validateHistory(history: ConversationTurn[]): void {
  let previousTurn: ConversationTurn | undefined;

  for (const [index, turn] of history.entries()) {
    if (turn.role === 'assistant' && turn.thinking !== undefined) {
      assertValidThinking(turn.thinking, index);
    }

    if (turn.role === 'tool') {
      if (previousTurn?.role !== 'assistant' || !previousTurn.toolCalls?.length) {
        throw new LLMError(
          `history[${index}] is a "tool" turn, but must immediately follow an "assistant" turn that requested tools`,
          'invalid_params',
        );
      }

      if (!turn.toolResults?.length) {
        throw new LLMError(
          `history[${index}] is a "tool" turn but has no toolResults`,
          'invalid_params',
        );
      }

      const requestedIds = new Set(previousTurn.toolCalls.map((tc) => tc.id));
      const resultIds = turn.toolResults.map((tr) => tr.toolCallId);

      const unknownIds = resultIds.filter((id) => !requestedIds.has(id));

      if (unknownIds.length) {
        throw new LLMError(
          `history[${index}].toolResults references unknown toolCallId(s) [${unknownIds.join(', ')}]`,
          'invalid_params',
          { code: 'unknown_tool_result_ids', issues: { historyIndex: index, ids: unknownIds } },
        );
      }

      // Catches a duplicated toolCallId that would otherwise mask a different call's missing result.
      const seenIds = new Set<string>();
      const duplicateIds = new Set<string>();

      for (const id of resultIds) {
        if (seenIds.has(id)) duplicateIds.add(id);
        seenIds.add(id);
      }

      if (duplicateIds.size) {
        throw new LLMError(
          `history[${index}].toolResults has duplicate toolCallId(s) [${[...duplicateIds].join(', ')}]`,
          'invalid_params',
          {
            code: 'duplicate_tool_result_ids',
            issues: { historyIndex: index, ids: [...duplicateIds] },
          },
        );
      }

      const missingIds = [...requestedIds].filter((id) => !resultIds.includes(id));

      if (missingIds.length) {
        throw new LLMError(
          `history[${index}] is missing toolResults for toolCallId(s) [${missingIds.join(', ')}]`,
          'invalid_params',
          { code: 'missing_tool_results', issues: { historyIndex: index, ids: missingIds } },
        );
      }
    } else {
      if (turn.role === previousTurn?.role) {
        throw new LLMError(
          `history must alternate user/assistant turns: consecutive "${turn.role}" turns at history[${index - 1}] and history[${index}]`,
          'invalid_params',
        );
      }

      if (previousTurn?.role === 'assistant' && previousTurn.toolCalls?.length) {
        throw new LLMError(
          `history[${index}] follows an assistant tool request without tool results`,
          'invalid_params',
        );
      }
    }

    previousTurn = turn;
  }

  if (previousTurn?.role === 'assistant' && previousTurn.toolCalls?.length) {
    throw new LLMError(
      'The last entry in history is an assistant tool request without tool results',
      'invalid_params',
    );
  }

  if (previousTurn?.role === 'user') {
    throw new LLMError(
      'The last entry in history is a "user" turn, which would collide with the current userContent turn.',
      'invalid_params',
    );
  }
}
