---
'vern-llm': minor
---

Behavior change: `aimd.increaseBy` is now spread over a minute of calls instead of being added on every clean release.

Before, the ceiling climbed back within seconds of a rate limit error but was lowered at most once a minute, so AIMD barely reduced 429s. Now a minute of calls at the current ceiling raises it by about `increaseBy` in total, and the ceiling can be fractional.

```ts
const rateLimit = {
  requestsPerMinute: 500,
  aimd: { increaseBy: 50, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 1000 },
};
// Before: each success added 50
// Now: each success adds 50 divided by the ceiling
```

Existing code keeps compiling. A small `increaseBy` now recovers much more slowly, so review it: about a tenth of the provider's limit is a good start. See [Migration Notes](https://vernllm.dev/docs/migration-notes).
