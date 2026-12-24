---
'vern-llm-redis': patch
---

`redisCircuitBreaker` reports an open circuit as `half-open` once its cooldown has passed, like the in memory breaker. With `vern-llm-router` reading health, a target that recovered from an outage was never tried again. That includes a process that started during the outage with a clock that disagrees with Redis.

`redisRateLimit` no longer waits on a stalled Redis past the call's `signal` or `deadlineMs`. With `maxQueueMs` set, each command gets one second to answer, counted from when `maxQueueMs` runs out or from when it was sent, whichever is later. Past that the call fails with `network` and `connection_failed`, which `vern-llm` retries. Capacity granted to a call that gave up or failed is handed back once, even when Redis's reply was lost, and never to a bucket that expired or refilled since.

`redisCache` no longer stores a value JSON can't restore as it is, such as a `Date`, `Set`, `Map` or `NaN`, so a hit always matches the miss. The first skipped value is logged, to the console without its key or field, or in full to the new `logger` option. `set` no longer throws for `undefined`, a function or a symbol.
