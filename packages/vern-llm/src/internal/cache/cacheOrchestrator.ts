import { LLMError } from '../../types/errors.js';
import {
  withReservedUsage,
  withReservedUsageForStream,
} from '../execution/utils/response/usage.utils.js';
import { onEarlyExit } from '../execution/utils/stream/earlyExit.utils.js';
import { snapshot } from '../utils/cache/clone.utils.js';
import { createDeferred, type Deferred } from '../utils/deferred.utils.js';
import { errorMessage, logError } from '../utils/logger.utils.js';
import { createInFlightRegistry } from './utils/inFlightRegistry.utils.js';
import { createPendingWrites, type CallClaim } from './utils/pendingWrites.utils.js';
import { buildReplayChunks, buildReplayChunksFromPromise } from './utils/replay.utils.js';
import {
  abortableChunks,
  createSharedAbort,
  raceAbort,
  type SharedAbort,
} from './utils/sharedAbort.utils.js';

import type { Logger } from '../../logger.js';
import type {
  CacheAdapter,
  RefundUsage,
  ReserveUsage,
  StreamChunk,
  UsageHooks,
} from '../../types/index.js';
import type {
  InternalCacheParams,
  InternalCacheStreamParams,
  MetaHolder,
  SharedCallProbe,
} from './utils/cache.utils.js';

/** Whether a participant starts the shared work or follows it. */
type Role = 'lead' | 'follow';

/** What running work is found by. */
type FlightKey = { cacheKey: string; join?: string; unresolved?: boolean };

/** One shared call for a key, from the first miss until it settles. */
interface Flight<T> {
  readonly promise: Promise<T>;
  readonly shared: SharedAbort;
  readonly claim: CallClaim;
  readonly meta: MetaHolder;
  /** The work has started, so everyone else on it is coalesced. */
  started: boolean;
  /** The provider answered. */
  succeeded: boolean;
  /** Someone else joined, so each follower gets its own copy of the answer. */
  followed: boolean;
  /** The answer has arrived. */
  answered: boolean;
  /** The answer as it arrived, never handed out. Absent without followers or a faithful copy. */
  copy?: { value: unknown };
  /** Call with the answer before any caller can reach it. */
  readonly answer: (value: unknown) => void;
  /** Everyone waiting for the work to start, first come first. Each is told its role once. */
  readonly waiting: Set<Deferred<Role>>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
  readonly settle: (succeeded: boolean) => void;
}

type OpenedStream<T> = { chunks: AsyncIterable<StreamChunk>; finalResult: Promise<T> };

/**
 * Cache key resolution, reads, writes and coalescing of concurrent misses. Knows nothing about
 * providers: the work is an opaque callback from `cachedCall`.
 */
export class CacheOrchestrator {
  private readonly inFlight = createInFlightRegistry<unknown>();
  /** Running work with a `join`, apart, so no `cacheKey` can be taken for one. */
  private readonly scopedInFlight = createInFlightRegistry<unknown>();
  /** The flight behind each in-flight promise. */
  private readonly flights = new WeakMap<Promise<unknown>, Flight<unknown>>();
  private readonly writes = createPendingWrites({
    set: async (key, value, ttl) => this.cache.set(key, value, ttl),
    remove: (key) => this.removeKey(key),
    onError: (error) => this.logger.warn(`[VernLLM] cache write failed: ${errorMessage(error)}`),
  });

  constructor(
    private readonly cache: CacheAdapter<unknown>,
    private readonly logger: Logger,
  ) {}

  /**
   * Resolves a cache key through the adapter when it supports normalization. `signal` ends this
   * caller's wait. Gives `undefined` when that ends first, or when `resolveKey` gives no key, which
   * is logged. `outcome` completes that log line.
   */
  async resolveCacheKey(
    key: string,
    signal?: AbortSignal,
    outcome = 'treated as a miss',
  ): Promise<string | undefined> {
    if (!this.cache.resolveKey) return key;

    try {
      const resolved: unknown = await raceAbort(this.cache.resolveKey(key), signal);
      if (typeof resolved === 'string') return resolved;
    } catch {
      // The thrown value is not logged, since it may hold secrets.
      if (signal?.aborted) return undefined;
    }

    this.logger.warn(`[VernLLM] cache resolveKey failed, ${outcome}`);
    return undefined;
  }

  /**
   * Removes a cached response by key when the configured cache adapter
   * supports deletion. Cache invalidation is the caller's responsibility;
   * only the application knows when cached data is stale. Neither a call now running for the key nor
   * a write still pending in this instance can bring the value back.
   */
  async deleteCache(key: string): Promise<void> {
    // Without `resolveKey` nothing is awaited, so what runs now is retired at once.
    const resolvedKey = this.cache.resolveKey
      ? await this.resolveCacheKey(key, undefined, 'the entry was not deleted')
      : key;
    if (resolvedKey === undefined) return;

    if (!this.cache.delete) {
      this.writes.suppress(resolvedKey);
      return;
    }

    // Deleting first could let the write land afterwards and bring the value back.
    await this.writes.retire(resolvedKey);
  }

  /** Deletes an already resolved key, logging instead of throwing. Resolves to whether it did. */
  private async removeKey(key: string): Promise<boolean> {
    if (!this.cache.delete) return false;

    try {
      await this.cache.delete(key);
      return true;
    } catch (error) {
      this.logger.warn(`[VernLLM] cache delete failed: ${errorMessage(error)}`);
      return false;
    }
  }

  /**
   * Reads from the cache, treating a failed adapter read as a miss rather
   * than letting it fail the call. The request still falls through to a
   * real provider call, but that fallback is now logged instead of silent.
   */
  private async getCached(key: string): Promise<{ hit: boolean; value?: unknown }> {
    try {
      const result = await this.cache.get(key);
      if (result) return result;
      this.logger.warn('[VernLLM] cache get returned no result, treated as a miss');
      return { hit: false };
    } catch (error) {
      this.logger.warn(`[VernLLM] cache read failed: ${errorMessage(error)}`);

      return { hit: false };
    }
  }

  /**
   * Reads the cache for one caller, whose `signal` ends only its own wait. A miss while the answer
   * is still being written is a hit.
   */
  private read({
    cacheKey: key,
    unresolved,
    signal,
  }: {
    cacheKey: string;
    unresolved?: boolean;
    signal?: AbortSignal;
  }): Promise<{ hit: boolean; value?: unknown }> {
    if (signal?.aborted) return Promise.reject(new LLMError('LLM request aborted', 'aborted'));
    if (unresolved) return Promise.resolve({ hit: false });

    // Taken before the read too: the write can finish while a read that missed is on its way back.
    const check = this.writes.reader(key);

    return raceAbort(this.getCached(key).then(check), signal);
  }

  /** Where running work for a key and `join` is found. */
  private flightAt({ cacheKey, join }: FlightKey) {
    return join
      ? { registry: this.scopedInFlight, key: JSON.stringify([join, cacheKey]) }
      : { registry: this.inFlight, key: cacheKey };
  }

  /**
   * Returns the flight for `key` a new caller can still join, or `undefined`. One that was cancelled
   * is doomed, one running when its key was deleted has an outdated answer, and one that answered
   * with no follower kept no copy of it, so the caller starts fresh work instead. Without a resolved
   * key nothing is joined: equal raw keys can stand for different entries.
   */
  private joinable<T>(params: FlightKey): Flight<T> | undefined {
    if (params.unresolved) return undefined;

    const { registry, key } = this.flightAt(params);
    const promise = registry.get(key);
    const flight = promise && (this.flights.get(promise) as Flight<T>);
    if (!flight || flight.shared.signal.aborted || flight.claim.retired) return undefined;
    if (flight.answered && !flight.followed) return undefined;

    return flight;
  }

  /**
   * Creates and registers a flight synchronously, so a concurrent caller always sees it in time to
   * join. Whoever creates it leads it.
   */
  private createFlight<T>(params: FlightKey): Flight<T> {
    const shared = createSharedAbort();
    const { promise, resolve, reject } = createDeferred<T>();

    const flight: Flight<T> = {
      promise,
      resolve,
      reject,
      shared,
      claim: this.writes.claim(params.cacheKey),
      meta: {},
      started: false,
      succeeded: false,
      followed: false,
      answered: false,
      answer: (value) => {
        flight.answered = true;
        if (flight.followed) flight.copy = snapshot(value, true);
      },
      waiting: new Set(),
      settle: (succeeded) => {
        flight.succeeded ||= succeeded;
        shared.settle();
      },
    };

    // Registered first, so no participant sees a settled flight as running. It also keeps a
    // rejection nobody else awaits quiet.
    void promise.then(
      () => {
        flight.settle(true);
        flight.claim.close();
      },
      () => {
        flight.settle(false);
        flight.claim.close();
      },
    );
    this.flights.set(promise, flight as Flight<unknown>);
    const { registry, key } = this.flightAt(params);
    if (!params.unresolved) registry.track(key, promise);

    return flight;
  }

  /** Gives the lead to whoever has waited longest, or fails the flight when nobody is left. */
  private handOver<T>(flight: Flight<T>, error: unknown): void {
    const [next] = flight.waiting;

    if (!next) {
      flight.reject(error);
      return;
    }
    flight.waiting.delete(next);
    next.resolve('lead');
  }

  /**
   * Takes a place on `flight`, then waits until this participant can follow the work, or has to
   * start it because whoever led did not. Leaves again if this caller gives up before that.
   */
  private async enter<T>(
    flight: Flight<T>,
    params: Pick<InternalCacheParams<T>, 'signal' | 'onShared'>,
  ): Promise<{ role: Role; release: () => void }> {
    params.onShared?.(flight.meta);
    flight.followed = true;
    const release = flight.shared.join();
    if (flight.started) return { role: 'follow', release };

    const turn = createDeferred<Role>();
    flight.waiting.add(turn);

    try {
      return { role: await raceAbort(turn.promise, params.signal), release };
    } catch (error) {
      release();
      // No longer waiting before the work started means it was given the lead as it left.
      const wasWaiting = flight.waiting.delete(turn);
      if (!wasWaiting && !flight.started) this.handOver(flight, error);
      throw error;
    }
  }

  /** Marks the work as started and wakes everyone waiting to follow it. */
  private begin<T>(flight: Flight<T>, onStart: InternalCacheParams<T>['onStart']): void {
    flight.started = true;
    for (const turn of flight.waiting) turn.resolve('follow');
    flight.waiting.clear();
    const probe: SharedCallProbe = () => (flight.shared.running ? flight.promise : undefined);
    onStart?.(probe);
  }

  /**
   * What the participant leading `flight` needs: `leave` for its failure, and `hooks` that know
   * about the others.
   *
   * `leave` before the work started hands the lead to the next participant, or fails the flight
   * when none is left. An abort does so at once, even while the reservation is pending. A refund
   * after this participant started the work is held back while it still runs for others: it is made
   * only if that call fails or is cancelled, and never once the provider has answered.
   */
  private leader<T, P extends UsageHooks & { signal?: AbortSignal }>(
    flight: Flight<T>,
    params: P,
    release: () => void,
  ) {
    let leading = true;

    const leave = (error: unknown) => {
      release();
      if (flight.started || !leading) return;
      leading = false;
      this.handOver(flight, error);
    };

    const reserve: ReserveUsage = (info) => {
      const reservation = Promise.resolve(params.reserveUsage!(info));
      // Any other failure reaches `leave` through the call itself, as the error its caller gets.
      raceAbort(reservation, params.signal).catch((error: unknown) => {
        if (params.signal?.aborted) leave(error);
      });
      return reservation;
    };

    const refund: RefundUsage = async (info) => {
      // Handed over first, so a slow refund holds up nobody else.
      leave(new LLMError('LLM request aborted', 'aborted'));

      // Without the lead, whatever runs was started and reserved by someone else.
      if (leading) {
        if (flight.succeeded) return;
        if (flight.shared.running) {
          // Cancelled counts as failed, even where the provider never answers the cancel.
          void raceAbort(flight.promise, flight.shared.signal)
            .catch(() => params.refundUsage!(info))
            .catch((error: unknown) =>
              logError(this.logger, '[VernLLM] refundUsage failed after the shared call', error),
            );
          return;
        }
      }

      await params.refundUsage!(info);
    };

    const hooks: UsageHooks = {
      ...(params.reserveUsage && { reserveUsage: reserve }),
      ...(params.refundUsage && { refundUsage: refund }),
    };

    return { hooks, leave };
  }

  /** Reserves as a full spend, then starts the shared call with this participant's own `fn`. */
  private lead<T>(
    flight: Flight<T>,
    params: InternalCacheParams<T>,
    release: () => void,
  ): Promise<T> {
    const { hooks, leave } = this.leader(flight, params, release);

    const start = (): Promise<T> => {
      this.runAndCache(params, flight).then(flight.resolve, flight.reject);
      this.begin(flight, params.onStart);
      return flight.promise;
    };

    const result = withReservedUsage(
      hooks,
      false,
      () => raceAbort(start(), params.signal),
      params.signal,
      (logMessage, error) => logError(this.logger, logMessage, error),
    );

    void result.then(release, leave);

    return result;
  }

  /**
   * Follows work another participant started, reserving usage as a coalesced spend. This caller's
   * signal only ends its own wait.
   */
  private follow<T>(
    flight: Flight<T>,
    params: UsageHooks & { signal?: AbortSignal; onOutcome?: (outcome: 'join') => void },
    release: () => void,
  ): Promise<T> {
    params.onOutcome?.('join');

    const result = withReservedUsage(
      params,
      true,
      async () => {
        const value = await raceAbort(flight.promise, params.signal);
        return flight.copy ? (structuredClone(flight.copy.value) as T) : value;
      },
      params.signal,
      (logMessage, error) => logError(this.logger, logMessage, error),
    );

    void result.then(release, release);

    return result;
  }

  /**
   * A participant promoted to lead checks it can run at all, like the first one did before its
   * flight existed.
   */
  private assertCanLead<T>(
    flight: Flight<T>,
    params: InternalCacheParams<T> | InternalCacheStreamParams<T>,
    release: () => void,
  ): void {
    try {
      params.assertCanRun?.();
    } catch (error) {
      this.leader(flight, params, release).leave(error);
      throw error;
    }
  }

  /**
   * The caching core behind `cachedCall()`. Concurrent misses for one key share a single in-flight
   * call, aborted only once every waiting caller has left. Usage is reserved as a full spend by the
   * caller that starts it, and as coalesced by the others once it has started.
   *
   * @param params Cache settings plus `fn`, the work to run on a miss. See `InternalCacheParams`.
   * @returns The cached value on a hit, or `fn()`'s result on a miss.
   */
  async runCached<T>(params: InternalCacheParams<T>): Promise<T> {
    const cached = await this.read(params);

    if (cached.hit) {
      params.onOutcome?.('hit');
      return cached.value as T;
    }

    const existing = this.joinable<T>(params);

    if (existing) {
      const { role, release } = await this.enter(existing, params);
      if (role === 'follow') return this.follow(existing, params, release);

      this.assertCanLead(existing, params, release);
      return this.lead(existing, params, release);
    }

    params.assertCanRun?.();
    const flight = this.createFlight<T>(params);
    params.onShared?.(flight.meta);
    return this.lead(flight, params, flight.shared.join());
  }

  /**
   * Runs `fn` for this caller alone: no cache read, no joining, nothing others can join. Reserves
   * as a full spend and caches the answer on success, like a miss. Used for a rerun.
   */
  async runFresh<T>(params: InternalCacheParams<T> & { signal: AbortSignal }): Promise<T> {
    params.assertCanRun?.();
    const solo = { claim: this.writes.claim(params.cacheKey), meta: {} };

    try {
      return await withReservedUsage(
        params,
        false,
        () => this.runAndCache(params, { ...solo, shared: params }),
        params.signal,
        (logMessage, error) => logError(this.logger, logMessage, error),
      );
    } finally {
      solo.claim.close();
    }
  }

  /** Runs `fn` and writes its result to the cache. */
  private async runAndCache<T>(
    params: InternalCacheParams<T>,
    work: {
      shared: { signal: AbortSignal };
      claim: CallClaim;
      meta: MetaHolder;
      answer?: (value: unknown) => void;
    },
  ): Promise<T> {
    const result = await params.fn(work.shared.signal, work.meta);
    work.answer?.(result);
    this.writeCache(params, result, work);
    return result;
  }

  /**
   * Writes to the cache without holding back the answer, logging instead of throwing on adapter
   * failure. Call it before handing `value` to a caller, who may change it. Skips an answer that
   * was cut off, one whose key was deleted while it was made, and one `mayStore` refuses.
   */
  private writeCache(
    {
      cacheKey,
      unresolved,
      ttl,
      mayStore,
    }: { cacheKey: string; unresolved?: boolean; ttl: number; mayStore?: () => boolean },
    value: unknown,
    { claim, meta }: { claim: CallClaim; meta: MetaHolder },
  ): void {
    if (unresolved || claim.retired || meta.current?.finishReason === 'length') return;
    if (mayStore && !mayStore()) return;

    // Never handed to the adapter: a custom one could turn a NaN expiry into
    // an entry that is never evicted. The warning is the only sign the
    // caller gets that nothing is being cached.
    if (typeof ttl !== 'number' || Number.isNaN(ttl)) {
      this.logger.warn(
        `[VernLLM] cachedCall ttl must be a number of seconds, got ${String(ttl)}. Nothing is cached.`,
      );
      return;
    }

    this.writes.track(cacheKey, value, ttl);
  }

  /**
   * Streaming counterpart to `runCached`. A hit returns the cached value with a one-shot replay of
   * `chunks`, and no usage hooks fire. The caller that starts the work opens the stream and relays
   * it live. One that follows replays once it resolves; streaming and plain calls for a key coalesce
   * with each other.
   */
  async runCachedStream<T>(
    params: InternalCacheStreamParams<T>,
    hasTools: boolean,
  ): Promise<OpenedStream<T>> {
    const cached = await this.read(params);

    if (cached.hit) {
      params.onOutcome?.('hit');
      const value = cached.value as T;

      return { chunks: buildReplayChunks(value, hasTools), finalResult: Promise.resolve(value) };
    }

    const existing = this.joinable<T>(params);

    if (existing) {
      const { role, release } = await this.enter(existing, params);
      if (role === 'lead') {
        this.assertCanLead(existing, params, release);
        return this.leadStream(existing, params, release);
      }

      const finalResult = this.follow(existing, params, release);

      // Mirror the no-op catch in withReservedUsageForStream: buildReplayChunksFromPromise
      // doesn't await this promise until `chunks` is iterated, so a caller that only reads
      // `finalResult` eagerly (or never reads `chunks`) could otherwise trigger an
      // unhandled-rejection warning.
      finalResult.catch(() => {});

      return { chunks: buildReplayChunksFromPromise(finalResult, hasTools), finalResult };
    }

    params.assertCanRun?.();
    const flight = this.createFlight<T>(params);
    params.onShared?.(flight.meta);
    return this.leadStream(flight, params, flight.shared.join());
  }

  /**
   * Streaming counterpart to `runFresh`: caches when `finalResult` resolves, as a miss does.
   * Leaving `chunks` early cancels this stream, like leaving a plain call's.
   */
  async runFreshStream<T>(
    params: InternalCacheStreamParams<T> & { signal: AbortSignal },
  ): Promise<OpenedStream<T>> {
    params.assertCanRun?.();
    const solo = { claim: this.writes.claim(params.cacheKey), meta: {} };
    const left = new AbortController();
    const signal = AbortSignal.any([params.signal, left.signal]);

    try {
      return await withReservedUsageForStream(
        params,
        async () => {
          const opened = await params.openStream(signal, solo.meta);
          const finalResult = opened.finalResult.then((value) => {
            // Failed calls aren't cached, matching `runAndCache`.
            this.writeCache(params, value, solo);
            return value;
          });

          void finalResult.then(solo.claim.close, solo.claim.close);

          return { chunks: onEarlyExit(opened.chunks, () => left.abort()), finalResult };
        },
        params.signal,
        (logMessage, error) => logError(this.logger, logMessage, error),
      );
    } catch (error) {
      solo.claim.close();
      throw error;
    }
  }

  /**
   * Streaming counterpart to `lead`. The stream runs under the shared signal, so followers keep it
   * after the leader leaves; the leader's own `chunks` and `finalResult` stop at its signal.
   */
  private leadStream<T>(
    flight: Flight<T>,
    params: InternalCacheStreamParams<T>,
    release: () => void,
  ): Promise<OpenedStream<T>> {
    const { hooks, leave } = this.leader(flight, params, release);

    const open = async (): Promise<OpenedStream<T>> => {
      const opened = await params
        .openStream(flight.shared.signal, flight.meta)
        .catch((error: unknown) => {
          flight.settle(false);
          throw error;
        });
      const finalResult = opened.finalResult.then((value) => {
        flight.answer(value);
        // Failed calls aren't cached, matching `runAndCache`.
        this.writeCache(params, value, flight);
        return value;
      });
      // Before any caller reacts, so none of them sees the stream as still running.
      void finalResult.then(
        () => flight.settle(true),
        () => flight.settle(false),
      );

      return { chunks: opened.chunks, finalResult };
    };

    // Stopping `chunks` early leaves the shared stream the same way an
    // abort does: this caller's `finalResult` rejects as aborted, and the
    // stream is cancelled only once no follower is left waiting on it.
    const left = new AbortController();
    const leaderSignal = params.signal
      ? AbortSignal.any([params.signal, left.signal])
      : left.signal;

    const streamPromise = withReservedUsageForStream(
      hooks,
      async () => {
        const opening = open();
        opening.then((opened) => opened.finalResult).then(flight.resolve, flight.reject);
        this.begin(flight, params.onStart);
        const opened = await raceAbort(opening, params.signal);
        const finalResult = raceAbort(opened.finalResult, leaderSignal);
        finalResult.catch(() => {});

        return {
          chunks: onEarlyExit(abortableChunks(opened.chunks, params.signal), () => left.abort()),
          finalResult,
        };
      },
      params.signal,
      (logMessage, error) => logError(this.logger, logMessage, error),
    );

    streamPromise.then((opened) => {
      opened.finalResult.then(release, leave);
    }, leave);

    return streamPromise;
  }
}
