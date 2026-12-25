---
'vern-llm-redis': minor
---

Behavior change: `aimd.increaseBy` is now spread over a minute of calls, across every process, instead of being added on every successful release.

```ts
redisRateLimit(client, {
  requestsPerMinute: 500,
  aimd: { increaseBy: 50, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 500 },
});
// Before: each success added 50 to the shared ceiling
// Now: each success adds 50 divided by the ceiling
```

Existing code keeps compiling and no key needs deleting. Review your value: about a tenth of the provider's limit is a good start. During a rolling deploy, processes on the older version still raise the ceiling the old way. See the [migration notes](https://vernllm.dev/docs/integrations/redis/migration-notes).
