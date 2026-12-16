import type { CallLogRecord, JsonValue, UsageFields } from './entries.js';
import type { FinishReason } from 'vern-llm';

/** A call made outside VernLLM, for `record()`. See the standalone docs for each field. */
export interface FinishedCall {
  provider: string;
  model: string;
  /** Whole call, queue wait and retries included. */
  durationMs: number;
  /** Anything thrown. Only `type`, `code` and `status` of an `LLMError` are kept. */
  error?: unknown;
  /** Overrides the outcome `error` implies, such as `'aborted'` for your own abort. */
  outcome?: CallLogRecord['outcome'];
  /** Default a random UUID. */
  requestId?: string;
  /** Default now. */
  endedAt?: Date;
  /** Default `1`. */
  attempts?: number;
  /** Default `attempts` minus one. */
  retries?: number;
  queueWaitMs?: number;
  streaming?: boolean;
  /** Streams only: call start to first content chunk. */
  ttftMs?: number;
  finishReason?: FinishReason;
  usage?: UsageFields;
  /** Filtered by the `context` allowlist, like a VernLLM call's context. */
  context?: Record<string, JsonValue>;
  /** Written as given. `enrich` only runs for VernLLM calls. */
  fields?: Record<string, JsonValue>;
}
