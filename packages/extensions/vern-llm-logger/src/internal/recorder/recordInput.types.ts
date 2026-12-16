import type {
  BreakerChange,
  JsonValue,
  MiddlewareNote,
  PathEntry,
  UsageFields,
} from '../../types/index.js';
import type { ClassifiedOutcome } from './outcome.utils.js';
import type { FinishReason, TokenUsage } from 'vern-llm';

export interface RecordInput {
  requestId: string;
  endedAt: Date;
  classified: ClassifiedOutcome;
  /** Who answered, from the call's `meta`. */
  answered:
    | {
        provider: string;
        model: string;
        fallbackIndex: number;
        finishReason?: FinishReason;
      }
    | undefined;
  /** Every chain's attempts and retries. */
  attempts: number;
  retries: number;
  streaming: boolean;
  /** Set only when no attempt ran and the call still answered. */
  cache: 'hit' | 'join' | undefined;
  /** Call start to first content chunk, streams only. */
  ttftMs: number | undefined;
  shortCircuitedBy: string | undefined;
  durationMs: number;
  queueWaitMs: number;
  retryDelayMs: number;
  /** How long the answering attempt took to respond. */
  attemptMs: number | undefined;
  /** The window the output tokens were produced in, for the token rate. */
  generationMs: number | undefined;
  /** Set only when more than one chain ran: how many, and which one's answer was kept. */
  chains: { count: number; kept: number } | undefined;
  /** The kept chain's path. */
  path: readonly PathEntry[];
  /** A call's `TokenUsage`, or a `FinishedCall`'s counts. Only the counts are read. */
  usage: TokenUsage | UsageFields | undefined;
  usageFailed: boolean;
  breaker: readonly BreakerChange[];
  middleware: readonly MiddlewareNote[];
  custom: ReadonlyMap<string, JsonValue[]>;
  context: Record<string, JsonValue> | undefined;
  fields: Record<string, JsonValue> | undefined;
}
