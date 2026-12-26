import type { CallContext, JsonValue } from './call.js';
import type { AdapterInfo, WireMessage, WireToolChoice } from './client.js';
import type { VernLLMEvent } from './events.js';
import type { CallMeta, TargetInfo } from './fallback.js';

/** Capabilities of the target a middleware hook is currently looking at. */
export interface MiddlewareCapabilities {
  /**
   * Whether this target honors `response_format: { type: 'json_object' }`
   * as a real constraint. Mirrors `LLMClient.supportsJsonObjectMode`.
   * `false` for `fromAnthropic` and `fromBedrock`.
   */
  supportsJsonObjectMode: boolean;
}

/**
 * The `{ debugName }` shape shared by state keys and middleware refs, before each adds its own
 * brand.
 */
function createIdentityToken(debugName: string): { debugName: string } {
  return { debugName };
}

/**
 * Brands `MiddlewareStateKey` so a ref, or a hand written `{ debugName }`, can't pass as a state
 * key. Only `createStateKey` can produce one.
 */
declare const stateKeyBrand: unique symbol;

/**
 * A typed reference to one slot in `ctx.state`. Create it with `createStateKey` and import it
 * wherever the value is shared, so a typo is a compile error instead of a new property.
 */
export interface MiddlewareStateKey<T> {
  readonly debugName: string;
  readonly [stateKeyBrand]: true;

  /**
   * Never set. Makes keys of different `T` distinct types, so `get` and `set` infer the value type.
   */
  readonly __phantom?: T;
}

/** Creates a new, distinct `MiddlewareStateKey`. `debugName` is used only in log lines and the `'middleware'` event; it never affects equality. */
export function createStateKey<T>(debugName: string): MiddlewareStateKey<T> {
  return createIdentityToken(debugName) as MiddlewareStateKey<T>;
}

const CAPTURE_TOKENIZER = Symbol.for('vern-llm.captureTokenizerKey');
const shared = globalThis as {
  [CAPTURE_TOKENIZER]?: MiddlewareStateKey<(value: unknown) => unknown>;
};

/**
 * A function a middleware that redacts puts in `ctx.state`, for one that records content. It takes
 * content, such as a text, an answer or messages, and returns a copy with the redacted values
 * swapped out. It may rewrite any string or key in it, so pass content rather than a structure
 * whose names must survive. Call it before recording, and record nothing of that content if it
 * throws. Shared by the CommonJS and ES module builds.
 */
export const captureTokenizerKey = (shared[CAPTURE_TOKENIZER] ??=
  createStateKey('captureTokenizer'));

/** Who one `cachedCall` may share with, and whether its answer may be stored. */
export interface CacheScope {
  join: string;
  store: boolean;
}

const CACHE_SCOPE = Symbol.for('vern-llm.cacheScopeKey');
const scoped = globalThis as { [CACHE_SCOPE]?: MiddlewareStateKey<() => CacheScope> };

/**
 * For a middleware under which one `cachedCall` answer must not reach every caller. It sets a
 * function in `ctx.state` from `wrap`, before `next()`. Callers share a running request only when
 * their `join` is equal, and an answer is stored only when `store` is `true`. It is read before
 * joining and again before each write, so `store` may change while the call runs. If it throws or
 * returns anything else, the answer is neither stored nor shared. `join` is never stored or
 * reported. Every function set counts, so none loosens another. Shared by the CommonJS and ES
 * module builds.
 */
export const cacheScopeKey = (scoped[CACHE_SCOPE] ??= createStateKey('cacheScope'));

/** Not exported. See `stateKeyBrand`; same reasoning, distinct symbol, so the two token types can't be cross-assigned either. */
declare const middlewareRefBrand: unique symbol;

/**
 * A typed reference to a middleware, used only as a `runsAfter` or `runsBefore` target, never as a
 * label. Create it with `createMiddlewareRef` and export it, so a typo is a compile error.
 */
export interface MiddlewareRef {
  readonly debugName: string;
  readonly [middlewareRefBrand]: true;
}

/** Creates a new, distinct `MiddlewareRef`. `debugName` is used only in error messages when a reference doesn't resolve; it never affects equality, so two refs with the same `debugName` never collide. */
export function createMiddlewareRef(debugName: string): MiddlewareRef {
  return createIdentityToken(debugName) as MiddlewareRef;
}

/**
 * A `runsAfter` or `runsBefore` entry, made with `requireRef`, that throws at construction when the
 * target isn't registered. A bare ref is optional and only warns.
 */
export interface RequiredMiddlewareRef {
  readonly ref: MiddlewareRef;
}

/** Wraps `ref` so `runsAfter`/`runsBefore` throws at `VernLLM` construction time if it doesn't resolve, instead of warning and continuing. */
export function requireRef(ref: MiddlewareRef): RequiredMiddlewareRef {
  return { ref };
}

/**
 * Typed per call storage that middleware share values through. VernLLM never reads or writes it,
 * but for `cacheScopeKey`: it keeps every value set there, and `get` returns them combined.
 */
export interface MiddlewareStateBag {
  get<T>(key: MiddlewareStateKey<T>): T | undefined;
  set<T>(key: MiddlewareStateKey<T>, value: T): void;
}

/**
 * One `[key, value]` pair for a call's `state`. A tuple can't tie each value to its own key's type,
 * so `stateEntry` carries that check. Raw pairs are not type checked.
 */
export type MiddlewareStateEntry = readonly [MiddlewareStateKey<unknown>, unknown];

/** Builds a type checked `state` entry: `value` must match the key's type. */
export function stateEntry<T>(key: MiddlewareStateKey<T>, value: T): MiddlewareStateEntry {
  return [key, value];
}

/** What every function in `set` allows together. Throws when one of them cannot be read. */
function combineScopes(set: readonly unknown[]): () => CacheScope {
  return () => {
    const scopes = set.map((read) => {
      const scope = (read as () => unknown)();
      // Not accepted when `async`, and its rejection must not go unhandled.
      (scope as Partial<PromiseLike<unknown>> | undefined)?.then?.(undefined, () => {});
      const { join, store } = scope as CacheScope;
      if (typeof join !== 'string' || typeof store !== 'boolean') throw new TypeError('scope');
      return { join, store };
    });
    const joins = scopes.map((scope) => scope.join);
    return {
      join: joins.some(Boolean) ? JSON.stringify(joins) : '',
      store: scopes.every((scope) => scope.store),
    };
  };
}

/**
 * A plain, `Map`-backed `MiddlewareStateBag`, optionally seeded with `entries`. Later entries win,
 * but for `cacheScopeKey`, where all of them count.
 */
export function createMiddlewareStateBag(
  entries?: readonly MiddlewareStateEntry[],
): MiddlewareStateBag {
  const store = new Map<MiddlewareStateKey<unknown>, unknown>();
  const scopes: unknown[] = [];
  /** What `get` has returned, which adds nothing when it is set again. */
  const combined = new WeakSet<object>();

  const bag: MiddlewareStateBag = {
    get<T>(key: MiddlewareStateKey<T>): T | undefined {
      return store.get(key) as T | undefined;
    },
    set<T>(key: MiddlewareStateKey<T>, value: T): void {
      if (key !== cacheScopeKey) {
        store.set(key, value);
        return;
      }
      if (scopes.includes(value) || combined.has(value as object)) return;
      scopes.push(value);
      // A copy, so one that calls what was there before does not call itself.
      const all = combineScopes([...scopes]);
      combined.add(all);
      store.set(key, all);
    },
  };
  for (const [key, value] of entries ?? []) bag.set(key, value);

  return bag;
}

/** Fields every `MiddlewareContext` variant carries, regardless of `stage`. */
export interface MiddlewareContextBase {
  requestId: string;

  /** Capabilities of the target this stage's identity fields describe. */
  capabilities: MiddlewareCapabilities;

  signal?: AbortSignal;

  /** Shared, collision-proof state for two middleware to deliberately coordinate through. See `MiddlewareStateBag`. */
  state: MiddlewareStateBag;

  /** Simple, string-keyed scratch space, pre-namespaced to this one middleware so two middleware can never collide here even by accident. */
  own: Record<string, unknown>;

  /**
   * Every registered middleware's label, in `transform` order, e.g. to skip work another known
   * middleware already does.
   */
  registeredMiddlewareNames: readonly string[];

  /**
   * The labels from `registeredMiddlewareNames` whose entry defines a
   * `transform`, in the same order, frozen. Lets a middleware tell
   * whether any entry after it can still change the request.
   */
  transformMiddlewareNames: readonly string[];

  /** Reports a `custom` event to `onEvent` and every middleware. Never throws. */
  emit(name: string, data?: JsonValue): void;

  /** The call's `context`, frozen. `undefined` when none was given. */
  context: CallContext | undefined;

  /** Whether the call asked for a stream. */
  streaming?: boolean;

  /** The call's own `targets`, when it passed one. The order a caller chose by hand. */
  callTargets?: readonly string[];

  /** When the call's `deadlineMs` runs out, as epoch milliseconds. Absent without a deadline. */
  deadlineAt?: number;

  /** Absent for the main chain, 1 and up for chains started with `next.again()`. */
  chain?: number;

  /** The chains a rerun was started from, nearest first, ending at 0. Absent on the main chain. */
  chainParents?: readonly number[];
}

/**
 * The `ctx` for `transform` and every attempt scoped event. Built once a target is selected, so
 * every field describes the real target.
 */
export interface AttemptContext extends MiddlewareContextBase {
  stage: 'attempt';

  /** The target this attempt is actually dispatched to. */
  requestedProvider: string;
  /** The adapter behind this target. `{ name: 'custom' }` when its client doesn't identify one. */
  adapter: AdapterInfo;
  requestedModel: string;
  isFallbackAttempt: boolean;

  /**
   * The current attempt number. A `'circuit_state'` event from the check before any attempt reports
   * 1.
   */
  attempt: number;

  /**
   * Set for `dispatch` only. Whether this attempt's request was handed to the client, read when you
   * need it. `false` before `next()`, and stays `false` when the call was aborted first.
   */
  requestSent?(): boolean;
}

/**
 * The `ctx` for `wrap` and `onError`. Built before any target is chosen, so it only describes the
 * primary. Read `next()`'s `CallResult.meta` for what happened.
 */
export interface PreDispatchContext extends MiddlewareContextBase {
  stage: 'pre-dispatch';

  /** The primary target only, not necessarily who ends up answering. */
  primaryProvider: string;
  /** The adapter behind the primary target. `{ name: 'custom' }` when its client doesn't identify one. */
  primaryAdapter: AdapterInfo;
  primaryModel: string;

  /** The order so far: what this `wrap` may try, after every outer `wrap` narrowed it. */
  targets: readonly TargetInfo[];

  /**
   * The request this `cachedCall()` started, while it still runs after this caller got its answer
   * or left: it goes on for the other callers, and its `usage` events still reach this call's
   * `state`. Settles as that request does. `undefined` once it has ended or been cancelled, and
   * when this caller started none. Set for the main chain only, and best read after `next()`.
   */
  sharedCall?(): Promise<unknown> | undefined;
}

/**
 * What `enabled` and `onEvent` receive, since they run in both stages. Narrow on `ctx.stage` before
 * reading stage specific fields.
 */
export type MiddlewareContext = AttemptContext | PreDispatchContext;

/** The `response_format` shape `RequestBuilder` can put on the wire. */
export type WireResponseFormat =
  | { type: 'json_object' }
  | {
      type: 'json_schema';
      json_schema: {
        name: string;
        schema: Record<string, unknown>;
        strict?: boolean;
        description?: string;
      };
    };

/** A tool as it appears on the wire, OpenAI's `function`-wrapped shape. */
export interface WireTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/**
 * The wire-shaped request `RequestBuilder.build()` produces for one call
 * attempt, before dispatch. Read only inside `transform`; return a patch
 * of the fields you want to change instead of the whole object.
 */
export interface WireCallRequest {
  model: string;
  temperature?: number;
  max_tokens: number;
  response_format?: WireResponseFormat;
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high';
  budget_tokens?: number;
  tools?: WireTool[];
  tool_choice?: WireToolChoice;
  messages: WireMessage[];
}

/**
 * A patch `transform` returns, merged onto the built request. `model` and `response_format` can't
 * be patched, since targets are attributed by the values already resolved. `add*` fields append, so
 * two middleware can add without overwriting each other.
 */
export interface WireCallRequestPatch {
  temperature?: number;
  max_tokens?: number;
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high';
  budget_tokens?: number;
  tool_choice?: WireToolChoice;

  /** Replaces the whole message list. Prefer `addMessages` unless a full replace is genuinely the intent. */
  messages?: WireMessage[];
  /** Appended after whatever earlier middleware already added. Never clobbers a prior addition. */
  addMessages?: WireMessage[];

  /** Replaces the whole tool list. Prefer `addTools`, same reasoning as `messages`/`addMessages`. */
  tools?: WireTool[];
  /** Appended after whatever earlier middleware already added. Never clobbers a prior addition. */
  addTools?: WireTool[];
}

/**
 * The settled outcome of one logical call, from `wrap`'s `next()`. `meta` is `undefined` on a
 * cache hit, and on a streamed `cachedCall` join, which returns before the shared call has answered.
 */
export interface CallResult<T = unknown> {
  value: T;
  meta?: CallMeta;
  /**
   * Set only by `cachedCall()` when no call of its own ran: `'hit'` served a stored value,
   * `'join'` shared another caller's in flight call. Unlike `meta` it is known when `next()`
   * returns, for streams too.
   */
  cache?: 'hit' | 'join';
  /**
   * Set for a streamed join. The shared call's `meta` as it now stands, for when `meta` was not
   * known at the join. Who answered is settled once the stream's `finalResult` resolves.
   */
  sharedMeta?(): CallMeta | undefined;
}

/** Options for `wrap`'s `next()` and `next.again()`. */
export interface WrapNextOptions {
  /** Reorders or drops targets by name, never adds one. */
  targets?: readonly string[];
}

/** `wrap`'s `next`. Calling it runs everything inside this `wrap` once; later calls return the same result. */
export interface WrapNext {
  (options?: WrapNextOptions): Promise<CallResult>;

  /**
   * Runs everything inside this `wrap` again as a separate chain, at the same time as other chains
   * or after them. Set only for entries with `reruns: true`, and not after 4 per call. Inside
   * `cachedCall()` it's a fresh call for this caller: no cache read or joining, and its answer is
   * cached. Return a chain's result unchanged: when the `wrap` settles, every chain whose result it
   * didn't return is cancelled.
   */
  readonly again?: (options?: WrapNextOptions) => Promise<CallResult>;
}

/**
 * One entry in `VernLLMOptions.middleware`. Every hook is optional. See the middleware docs for how
 * hooks compose.
 */
export interface VernLLMMiddleware {
  /** Used in log lines and the `'middleware'` event. Defaults to this entry's array position when omitted. */
  name?: string;

  /**
   * This entry's identity for other entries' `runsAfter` and `runsBefore`. Unrelated to `name`,
   * which is only a label.
   */
  ref?: MiddlewareRef;

  /** Sort key for composition order, ascending, ties broken by array order. See the middleware docs for what "lower runs first" means for `wrap`. */
  priority?: number;

  /**
   * Middleware this entry runs after. An unresolved bare ref is dropped; wrap it with `requireRef`
   * to throw at construction instead. A cycle always throws.
   */
  runsAfter?: (MiddlewareRef | RequiredMiddlewareRef)[];

  /**
   * Other middleware this entry must run before. See `runsAfter`; a
   * bare reference is dropped if unresolved, a `requireRef`-wrapped one
   * throws.
   */
  runsBefore?: (MiddlewareRef | RequiredMiddlewareRef)[];

  /**
   * Pins this entry in `wrap` nesting only. `'outermost'` sees the net result of every retry and
   * fallback; `'innermost'` sits next to dispatch. A number works like `priority` for `wrap` only.
   */
  position?: 'outermost' | 'innermost' | number;

  /**
   * Boolean for a static on/off switch, or a predicate evaluated per
   * call. A throwing, rejecting, or timed-out predicate is logged and
   * treated as `false` for that call.
   */
  enabled?: boolean | ((ctx: MiddlewareContext) => boolean | Promise<boolean>);

  /** Per-middleware override of the instance-level `middlewareTimeoutMs`, applied to this entry's `transform` and function `enabled`. `<= 0` or `Infinity` means unbounded (no timer at all). `NaN` throws at construction. */
  timeoutMs?: number;

  /** Transforms the outgoing wire request for one attempt. Runs once per attempt, including retries. `ctx` is always accurate to the real target for this attempt. */
  transform?: (
    request: Readonly<WireCallRequest>,
    ctx: AttemptContext,
  ) => WireCallRequestPatch | Promise<WireCallRequestPatch>;

  /**
   * Wraps one whole logical call once, however many retries or targets ran. `ctx` describes the
   * primary and the order so far (`ctx.targets`); read `next()`'s `CallResult.meta` for what
   * happened. `next({ targets })` reorders or drops targets by name, never adds one.
   */
  wrap?: (
    request: Readonly<WireCallRequest>,
    next: WrapNext,
    ctx: PreDispatchContext,
  ) => Promise<CallResult>;

  /**
   * Gives this entry's `wrap` `next.again()`, and cancels every chain it starts but doesn't return,
   * when it settles. Off by default; entries without it run exactly as before.
   */
  reruns?: boolean;

  /**
   * Wraps one attempt's provider request, after the limiter and every `transform`. `request` is
   * exactly what the adapter gets. Runs per attempt, nested in `wrap` order.
   *
   * `next()` resolves when the response arrives, or at a stream's first content chunk; pings don't
   * count. It rejects with the attempt's `LLMError`. A hook can observe but not change the outcome:
   * returning without calling `next()` fails the attempt with code `middleware_threw`, a throw
   * before it fails the attempt too (an `LLMError` keeps its own classification), and a throw after
   * it is only logged.
   */
  dispatch?: (
    request: Readonly<WireCallRequest>,
    next: () => Promise<void>,
    ctx: AttemptContext,
  ) => Promise<void>;

  /** Observes the same events reported on `VernLLMOptions.onEvent`, filtered by this middleware's own `enabled`. Called from both stages; narrow on `ctx.stage` before reading stage-specific fields. */
  onEvent?: (event: VernLLMEvent, ctx: MiddlewareContext) => void;
}
