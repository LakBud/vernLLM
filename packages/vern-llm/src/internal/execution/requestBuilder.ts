import { resolveOutputMode, type OutputMode } from './utils/request/outputMode.utils.js';
import {
  buildResponseFormat,
  buildWireToolChoice,
  turnToWireMessages,
  unbuildableRequest,
  validateHistory,
  validateTools,
} from './utils/request/requestShape.utils.js';
import { toWireTools } from './utils/wire.utils.js';

import type { CallParams, WireMessage } from '../../types/index.js';

/** Everything `RequestBuilder` needs beyond a single call's own `CallParams`. */
export interface RequestBuilderOptions {
  model: string;
  defaultMaxTokens: number;
  defaultTemperature: number | null;
  defaultReasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  defaultBudgetTokens?: number;
  /**
   * Whether the target client honors `response_format: { type: 'json_object' }`
   * as a real constraint (see `LLMClient.supportsJsonObjectMode`'s docs).
   * `true` for every built-in adapter except `fromAnthropic`/`fromBedrock`.
   */
  supportsJsonObjectMode: boolean;
  /** Selects the `providerMetadata` namespace replayed tool calls keep. */
  adapterName?: string;
}

/**
 * Builds the wire request for one call from the target's defaults and the call's overrides. Owns
 * every check on the caller's own input, so every throw is `invalid_params`; `validation` is kept
 * for provider responses. The checks themselves live in `requestShape.utils.ts`. A call this target
 * cannot serve still builds, since `wrap` previews the primary's request even when the call goes
 * elsewhere; `assertTargetsCanServe` rejects it before anything is sent.
 */
export class RequestBuilder {
  private readonly model: string;
  private readonly defaultMaxTokens: number;
  private readonly defaultTemperature: number | null;
  private readonly defaultReasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  private readonly defaultBudgetTokens?: number;
  private readonly supportsJsonObjectMode: boolean;
  private readonly adapterName?: string;
  /** Schemas already known to serialize. Callers usually pass the same ones on every call. */
  private readonly serializable = new WeakSet<object>();

  constructor(options: RequestBuilderOptions) {
    this.model = options.model;
    this.defaultMaxTokens = options.defaultMaxTokens;
    this.defaultTemperature = options.defaultTemperature;
    this.defaultReasoningEffort = options.defaultReasoningEffort;
    this.defaultBudgetTokens = options.defaultBudgetTokens;
    this.supportsJsonObjectMode = options.supportsJsonObjectMode;
    this.adapterName = options.adapterName;
  }

  /** How this target is asked to answer, see `resolveOutputMode`. */
  outputMode(params: CallParams<unknown>): OutputMode {
    return resolveOutputMode(params, this.supportsJsonObjectMode);
  }

  /** Applies per-call defaults and shapes params into the client's request object. */
  build<T>(params: CallParams<T>) {
    try {
      return this.shape(params);
    } catch (error) {
      throw unbuildableRequest(error);
    }
  }

  /** A provider SDK serializes the request as it sends it, too late to blame the caller. */
  private assertSerializable(value: unknown): void {
    if (typeof value !== 'object' || value === null || this.serializable.has(value)) return;

    JSON.stringify(value);
    this.serializable.add(value);
  }

  private shape<T>(params: CallParams<T>) {
    const {
      systemPrompt,
      userContent,
      history = [],
      maxTokens = this.defaultMaxTokens,
      model = this.model,
      tools,
      toolChoice,
    } = params;

    const temperature =
      params.temperature === undefined ? this.defaultTemperature : params.temperature;
    const reasoningEffort =
      params.reasoningEffort === undefined ? this.defaultReasoningEffort : params.reasoningEffort;
    const budgetTokens =
      params.budgetTokens === undefined ? this.defaultBudgetTokens : params.budgetTokens;

    validateTools(tools, toolChoice);

    const { useJson, jsonSchema } = this.outputMode(params);
    const responseFormat = buildResponseFormat(jsonSchema, useJson);

    validateHistory(history);
    tools?.forEach((tool) => this.assertSerializable(tool.parameters));
    this.assertSerializable(jsonSchema?.schema);

    const request = {
      model,
      ...(temperature !== null ? { temperature } : {}),
      max_tokens: maxTokens,
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(budgetTokens !== undefined && budgetTokens !== null
        ? { budget_tokens: budgetTokens }
        : {}),
      ...(tools ? { tools: toWireTools(tools) } : {}),
      ...(tools ? { tool_choice: buildWireToolChoice(toolChoice) } : {}),
      messages: [
        ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
        ...history.flatMap((turn): WireMessage[] => turnToWireMessages(turn, this.adapterName)),
        { role: 'user' as const, content: userContent },
      ] satisfies WireMessage[],
    };

    return { useJson, model, request };
  }
}
