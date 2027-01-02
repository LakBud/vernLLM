---
'vern-llm-redis': patch
---

`redisRateLimit` no longer forgets a large token debt after two idle minutes. The bucket's key now lives until it has refilled, at most a day.

It also accepts the `aimd` values the in memory limiter accepts: a negative `increaseBy` is clamped to 0 and a `decreaseFactor` outside (0, 1] is clamped into it. Both used to throw `invalid_params`.

```ts
// Before: threw. Now: a ceiling that never grows
redisRateLimit(client, {
  requestsPerMinute: 500,
  aimd: { increaseBy: -1, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 500 },
});
```
