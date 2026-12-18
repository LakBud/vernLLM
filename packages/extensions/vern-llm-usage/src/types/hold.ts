import type { UsageLogFields } from '../logFields.js';
import type { CallContext, JsonValue, WireCallRequest } from 'vern-llm';

/** One usage report, for `price()` and `settle()`. A vern-llm `TokenUsage` fits. */
export interface UsageReport {
  model: string;
  /** Default the hold's first target, for `settle()`. */
  provider?: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWriteTokensByTtl?: Readonly<Record<string, number>>;
  /** What the provider billed. Wins over the price table. */
  costUsd?: number;
}

/** What `reserve()` takes. See the standalone docs for how the hold is sized. */
export interface ReserveInput {
  /** The targets the call may use, primary first. The hold is priced at the dearest. */
  targets: readonly { name: string; model: string }[];
  context?: CallContext;
  /** Sizes the hold like a VernLLM call's. */
  request?: Readonly<WireCallRequest>;
  /** Replaces the estimate from `request`. A field left out holds nothing. */
  estimate?: { usd?: number; tokens?: number };
  /** Receives `usage.budget_exceeded` and `usage.budget_warning`. */
  onEvent?: (name: string, data: JsonValue) => void;
}

/** Opaque. Pass it to `settle()` or `release()` once. */
export interface UsageHold {
  /** Labels of the budgets the hold counts against. */
  readonly scopes: readonly string[];
}

/** What `settle()` and `release()` resolve to. */
export interface UsageSettlement {
  /** The cost fields for a log record. Only the call that ends the hold returns them. */
  fields: Partial<UsageLogFields>;
  /**
   * `false` when the store did not confirm the write, so the budget may not have the spend. Settle
   * or release the hold again to retry it.
   */
  stored: boolean;
}
