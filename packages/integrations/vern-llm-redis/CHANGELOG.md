# vern-llm-redis

## 0.5.0

### Minor Changes

- fba0a9a: Behavior change: `aimd.increaseBy` is now spread over a minute of calls, across every process, instead of being added on every successful release.

  ```ts
  redisRateLimit(client, {
    requestsPerMinute: 500,
    aimd: { increaseBy: 50, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 500 },
  });
  // Before: each success added 50 to the shared ceiling
  // Now: each success adds 50 divided by the ceiling
  ```

  Existing code keeps compiling and no key needs deleting. Review your value: about a tenth of the provider's limit is a good start. During a rolling deploy, processes on the older version still raise the ceiling the old way. See the [migration notes](https://vernllm.dev/docs/integrations/redis/migration-notes).

### Patch Changes

- b948a10: `redisUsageStore` no longer strands budget holds.

  - When ioredis reconnects and sends a `reserve` again, the amount is held once. The second hold used to stay until the budget window ended.
  - With ioredis's own `keyPrefix` option, a hold left by a crashed process is freed once it expires. A hold stranded before or during the upgrade still lasts until its budget window ends.

- 2233cb7: A `redisUsageStore` reserve that times out or fails no longer leaves its hold behind.

  Before, when the client gave up on a `reserve` that Redis had run, or ran later, the amount stayed held for up to 10 minutes and later calls could be refused. The store now releases that hold, and tries again if Redis cannot be reached. Existing code keeps compiling.

- cd159b7: `redisRateLimit` no longer forgets a large token debt after two idle minutes. The bucket's key now lives until it has refilled, at most a day.

  It also accepts the `aimd` values the in memory limiter accepts: a negative `increaseBy` is clamped to 0 and a `decreaseFactor` outside (0, 1] is clamped into it. Both used to throw `invalid_params`.

  ```ts
  // Before: threw. Now: a ceiling that never grows
  redisRateLimit(client, {
    requestsPerMinute: 500,
    aimd: { increaseBy: -1, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 500 },
  });
  ```

- 3989a91: `redisCircuitBreaker` now ignores the outcome of a call that was admitted before the circuit last opened, so a slow failure from before an outage no longer reopens a recovered circuit. This holds when Redis runs the admission check late, and each manual `open()` counts as a new opening.

  It also remembers longer. A key with failures, or whose circuit has ever opened, now lasts at least a day past its cooldown, so failures spread over time are still counted and the growing cooldown is not forgotten. A rolling window longer than a day is kept for its whole length.

- 1093be8: `redisCircuitBreaker` reports an open circuit as `half-open` once its cooldown has passed, like the in memory breaker. With `vern-llm-router` reading health, a target that recovered from an outage was never tried again. That includes a process that started during the outage with a clock that disagrees with Redis.

  `redisRateLimit` no longer waits on a stalled Redis past the call's `signal` or `deadlineMs`. With `maxQueueMs` set, each command gets one second to answer, counted from when `maxQueueMs` runs out or from when it was sent, whichever is later. Past that the call fails with `network` and `connection_failed`, which `vern-llm` retries. Capacity granted to a call that gave up or failed is handed back once, even when Redis's reply was lost, and never to a bucket that expired or refilled since.

  `redisCache` no longer stores a value JSON can't restore as it is, such as a `Date`, `Set`, `Map` or `NaN`, so a hit always matches the miss. The first skipped value is logged, to the console without its key or field, or in full to the new `logger` option. `set` no longer throws for `undefined`, a function or a symbol.

- a04bd57: Fixes to `redisCircuitBreaker`:

  - The stored failure breakdown now starts again with the first failure after the count returned to 0, as in core.
  - A process that only hears that another one opened the circuit by hand after a success no longer keeps its old breakdown.
  - A failure reported while the circuit is open is no longer counted.
  - After a clock is set back, on Redis or in your process, the wait left on an open circuit or a taken trial slot is now never more than two cooldowns or leases, however big the step.

- 4dc674c: `redisRateLimit` reports more accurately what it did.

  - A call that found room with nobody queued ahead reports `waitedMs: 0`, so `vern-llm` no longer emits `rate_limited` for Redis round trips. A wait names a configured limit.
  - `getState()` no longer keeps counting a slot taken by a call that then failed, timed out or was aborted, and an older reply arriving late no longer replaces newer state.
  - With `aimd`, the stored ceiling is held inside `minCapacity` and `maxCapacity`, so lowering `maxCapacity` takes effect at once.

  A `requestsPerMinute` below `aimd.minCapacity` now starts at `minCapacity`, so the first rate limit signal no longer raises the ceiling. See the [migration notes](https://vernllm.dev/docs/integrations/redis/migration-notes).

- 4899981: The Redis circuit breaker tracks each half open trial by the new `context.claim`, so every trial slot is given back.

  - A breaker shared by a primary and its fallback no longer stays half open when the primary refuses connections.
  - A hedged call with `halfOpenProbes` of 2 or more no longer leaves the circuit half open for good.

  This needs a `vern-llm` version that sends `claim`. With an older one, trials are tracked per call as before. Existing code keeps compiling.

- Updated dependencies: vern-llm@3.3.0

## 0.4.1

### Patch Changes

- b2656a9: `redisUsageStore` now checks every scope before a reserve or settle writes, resumes a settle that stopped partway, and says whether it can confirm a commit.

  - **Amounts are checked before any write.** `reserve()` and `commit()` throw a `TypeError` for an amount Redis could not add exactly, such as a fraction or a number past the safe integer range, and both scripts refuse one too.
  - **A reserve checks every scope before any write.** A corrupted scope makes it fail with nothing held. Before, Redis kept the holds already added to earlier scopes, with no record that frees them, so those scopes stayed too full until their keys expired.
  - **A settle checks every scope it will write before any write.** A corrupted scope, or a counter `HINCRBY` would refuse, such as `1.0`, makes it fail with the hold untouched, so a retry applies it in full once the key is repaired. Before, Redis kept the writes made before the failure, and the sweep could later free the hold again, understating every other hold on its scopes.
  - **A settle that stops partway is resumed.** Each scope is marked done as it is written, and a retry and the sweep both skip done scopes, so each scope frees a hold once. A scope it found lost is kept, so the retry still reports it.
  - **A settle needs `DEL`** besides the commands a reserve uses. On Redis 7 and later it checks that before any write, so an ACL that denies it fails the settle with the hold untouched.
  - **`commit()` resolves to whether the store can confirm the spend is in.** `true` when it was added, or was already added by an earlier commit whose reply was lost, while the settled mark lasts, an hour, so a retry adds nothing twice. `false` when it cannot confirm it: the store no longer has the hold, the hold was released, or a scope key was lost before its window ended. After a lost reply, a `false` does not prove the spend is missing.
  - **A settled hold keeps only a settled mark,** so an older version of this package sees nothing left to settle.

  Before rolling back to an older version, let every settle finish. An older version does not read the progress a settle that failed partway left behind, so it would free that hold's finished scopes again. Holds settled in full, or not settled at all, are safe.

  `vern-llm-usage` reads the new `commit()` result, and reports a `false` through its `logger`.

  `RedisUsageStore.commit` now returns `Promise<boolean>` instead of `Promise<void>`. Code that awaits it or ignores its result still compiles. A wrapper annotated to return `Promise<void>` that returns `store.commit(...)` directly no longer compiles. Widen its return type to `Promise<boolean>`, or await the commit and drop its result.

- Updated dependencies: vern-llm@3.2.0

## 0.4.0

### Minor Changes

- a56208b: Add `redisRetryBudget`, a retry budget shared by every process using the same key, also exported from `vern-llm-redis/retryBudget`.

  It takes core's `windowMs`, `minCalls` and `retryRatio`, plus `keyPrefix` (default `vernllm:rb`) and `logger`. Each attempt runs one script that counts it and returns the window's totals, so `assertAvailable` stays synchronous and never waits on Redis. The window is 10 sub buckets in one hash at `keyPrefix:window`, so it never shares a key with another adapter on the same prefix. It runs on the Redis clock, works on Redis Cluster, and expires after twice `windowMs` of no traffic. `readState()` reads the live window and powers `llm.readRetryBudgetState()`.

  On a Redis outage the budget falls back to core's in-process `RetryBudget` over this process's own attempts, while a Redis call has failed or no reply has landed for `windowMs`, and switches back on the next reply. A failed record is logged. `readState` rejects with `LLMError('network')` and code `connection_failed`. Bad options throw `LLMError('invalid_params')`.

  Requires the `vern-llm` release with `RetryBudgetAdapter`.

- daa6494: `redisCircuitBreaker` keeps working while Redis is unreachable. The first Redis call that fails, or is still pending after `prepareTimeoutMs`, switches the process to core's in-process `CircuitBreaker`, built from the same options and starting closed, so a circuit can still open from this process's own failures. Its changes fire `onStateChange` and the `circuit_state` event. Calls keep going to Redis without claiming a trial slot, and the first one that answers switches back to the shared state. A circuit Redis last reported open or half-open stays rejected until a reply lands, so a stall never admits calls Redis had held back.

  Before, a failed transition left the local copy as it was, so a closed circuit could never open during an outage.

- a56208b: Every adapter validates `keyPrefix`: `redisCircuitBreaker`, `redisRateLimit`, `redisCache` and `redisRetryBudget` throw `LLMError('invalid_params')` at construction for anything but a non-empty string; `null` still means the default. An empty string used to be accepted.

  Breaking: an empty `keyPrefix` that worked before now throws. See the Redis migration notes.

- 149e69a: Adds `redisUsageStore`, a Redis backed store for `vern-llm-usage`, so budgets are shared by every process using the same prefix.

  ```ts
  import { usageMiddleware } from 'vern-llm-usage';
  import { redisUsageStore } from 'vern-llm-redis/usageStore';
  import { fromIoredis } from 'vern-llm-redis/clients';

  usageMiddleware({
    prices,
    pricesAsOf,
    attribute,
    budgets,
    store: redisUsageStore(fromIoredis(redis)),
  });
  ```

  Each operation is one script, so a reservation holds every scope or none under concurrency, and a hold that is never settled is returned after its ttl, and a call that settles late still records its spend for an hour. Keys share a `{prefix}` hash tag, so a Cluster keeps them in one slot. Also available from `vern-llm-redis/usageStore`.

  Nothing existing changes.

### Patch Changes

- 627b2a3: Fix a race on a cold script cache that could count a retry budget's attempts twice.

  The first call of each Lua script waited for its SHA1 digest before returning, so on a cold cache a reply could reach the adapter after a later reply. A `redisRetryBudget` then added its in flight attempts on top of a `readState` that already included them, and `assertAvailable` could throw before `minCalls` was reached. Replies now return as soon as Redis answers, in the order Redis ran them, and the digest is only awaited by the next call. This applies to every Redis adapter, since they share the script cache.

- 2c1af98: `fromNodeRedis` works with node-redis 5 and later, which only accept a string `SCAN` cursor.

  The adapter sent a number, so with node-redis 6 the circuit breaker's startup scan failed with a logged `snapshot failed` warning, and a new process never learned about circuits already open elsewhere. It now sends the string cursor, which node-redis 4 also accepts, and turns the reply cursor into a string. `NodeRedisLike.scan` accepts both the node-redis 4 and the node-redis 5 and later shapes, so a client of either version type checks.

  Passing a node-redis client to `fromNodeRedis` keeps compiling and behaving the same on node-redis 4. On node-redis 5 and later, startup seeding now works instead of logging a warning. Type level only: `NodeRedisLike.scan` is now a union of two function types, so code that calls `scan` directly on a `NodeRedisLike` value needs a cast.

- Updated dependencies: vern-llm@3.1.0

## 0.3.0

### Minor Changes

- 76331c9: Circuit breaker and rate limiter fixes for many processes sharing one Redis, a `vern-llm-redis/clients` subpath, and stricter option validation.

  Circuit breaker: `onStateChange` fires once per real change in each process, however many replies, messages or polls carry it, and a stale reply no longer rolls the local state back. A call let through never takes a second trial slot, a burst of rejected calls asks for one slot at a time, `releaseTrial` only gives its slot back, and slots held for an abandoned trial are dropped. A running trial call renews its lease, so a slow trial is never handed over mid call. `cooldownBackoff` uses core's formula, so a cooldown is never shorter than `cooldownMs` unless `maxMs` is. With `isolateByModel`, calls with no model use `keyPrefix` itself, apart from a model named `default`, and the startup scan no longer reads another adapter's keys under a longer prefix.

  Rate limiter: `maxQueueSize` counts waiters across every process. The AIMD ceiling lives in its own key, `{keyPrefix:rpm}:aimd`, which survives an idle bucket, starts no higher than `aimd.maxCapacity`, and shrinks at most once a minute across every process, like core.

  Both: a Redis failure in `acquire`, `prepare` or `readState` rejects with `LLMError('network')` and code `connection_failed`. Several adapters can share one subscriber, and `dispose()` removes its own listener. Scripts are sent by SHA1 after the first call. `RedisClient` gains optional `evalsha` and `RedisSubscriber` optional `off`, both already on ioredis and now on the node-redis wrappers.

  Requires `vern-llm` 3.0.0 as a peer. See the Redis migration notes.

  Breaking: `fromIoredis`, `fromIoredisSubscriber`, `fromNodeRedis` and `fromNodeRedisSubscriber` are exported from `vern-llm-redis/clients`, no longer from the root entry. `redisRateLimit` validates limits with core's rules and messages, and `redisCircuitBreaker` throws `LLMError('invalid_params')` for every bad option, including a rolling window mistake that used to throw `RangeError` and a `threshold` that is not an integer of at least 1. Calls with no model under `isolateByModel`, and the AIMD ceiling, start fresh once after upgrading.

### Patch Changes

- Updated dependencies: vern-llm@3.0.0

## 0.2.1

### Patch Changes

- 34dc0c0: Fix a missed wake in the rate limiter. A release published before the subscriber's `SUBSCRIBE` was confirmed was lost, so a waiter only woke on the next poll. `acquire` now waits for the subscription first, bounded by the poll interval.
- Updated dependencies [805908b]
  - vern-llm@2.9.1

## 0.2.0

### Minor Changes

- c1725b0: Add `vern-llm-redis`, Redis backed adapters for `vern-llm`: `redisCircuitBreaker`, `redisRateLimit`, and `redisCache`, implementing `vern-llm`'s existing `CircuitBreakerAdapter`, `RateLimiterAdapter`, and `CacheAdapter` interfaces so circuit state, rate limit budgets, and cached responses are shared across every process talking to the same Redis instance rather than tracked per process.

  ```ts
  import Redis from 'ioredis';
  import { VernLLM } from 'vern-llm';
  import { redisCircuitBreaker, redisRateLimit, redisCache, fromIoredis } from 'vern-llm-redis';

  const client = fromIoredis(new Redis());

  const llm = new VernLLM({
    circuitBreaker: redisCircuitBreaker(client, { threshold: 5, cooldownMs: 30000 }),
    rateLimit: redisRateLimit(client, { requestsPerMinute: 100 }),
    cache: redisCache(client),
  });
  ```

  Both `ioredis` and node-redis (the official `redis` package) are supported through `fromIoredis`/`fromNodeRedis` client wrappers. `vern-llm` is a peer dependency; nothing about `vern-llm`'s own behavior or exports changes.

  New package, first release.

### Patch Changes

- Updated dependencies [b6b1400]
- Updated dependencies [2de140f]
- Updated dependencies [7277ee1]
- Updated dependencies [0187299]
- Updated dependencies [00b1c0f]
- Updated dependencies [abac0fb]
  - vern-llm@2.9.0
