---
'vern-llm': patch
---

With `aimd` set, the in memory rate limiter now starts inside `[minCapacity, maxCapacity]`. Before, it started at `requestsPerMinute` even outside those bounds.

```ts
const rateLimit = {
  requestsPerMinute: 1000,
  aimd: { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 },
};
// Before: starts at 1000 requests per minute
// Now: starts at 100
```

A `requestsPerMinute` below `minCapacity` now starts at `minCapacity`, which is higher than before. Before, the first rate limit error raised the ceiling to `minCapacity` instead of lowering it. To keep the old starting rate, lower `minCapacity`. Existing code keeps compiling. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-aimd-starts-inside-its-bounds).
