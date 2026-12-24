import type { CallContext, JsonValue, MiddlewareStateBag } from 'vern-llm';

/**
 * What the gate, warnings and finisher read of a call. A VernLLM `PreDispatchContext` fits as it
 * is, and `reserve()` builds one for a call made outside VernLLM.
 */
export interface CallInfo {
  context: CallContext | undefined;
  targets: readonly { name: string; model: string }[];
  primaryProvider: string;
  primaryModel: string;
  /** The call's signal, its deadline included. Waits on the store end when it aborts. */
  signal?: AbortSignal | undefined;
  /** Never throws. */
  emit(name: string, data?: JsonValue): void;
  /** Where the call's cost is published for other middleware to read. */
  state: Pick<MiddlewareStateBag, 'set'>;
  /** The `cachedCall` request this call started, while it still runs. */
  sharedCall?(): PromiseLike<unknown> | undefined;
}
