---
'vern-llm-redis': patch
---

`redisCircuitBreaker` reports an open circuit as `half-open` once its cooldown has passed, like the in memory breaker. With `vern-llm-router` reading health, a target that recovered from an outage was never tried again. That includes a process that started during the outage with a clock that disagrees with Redis.

`redisRateLimit` no longer waits on a stalled Redis past the call's `signal` or `deadlineMs`, or more than a second past `maxQueueMs`, and hands back capacity granted to a call that already gave up.

`redisCache` no longer stores a value JSON can't restore as it is, such as a `Date`, `Set`, `Map` or `NaN`, so a hit always matches the miss. The first skipped value is logged, to the console or the new `logger` option. `set` no longer throws for `undefined`, a function or a symbol.
