---
'vern-llm-redis': patch
---

`redisRateLimit` reports more accurately what it did.

- A call that found room with nobody queued ahead reports `waitedMs: 0`, so `vern-llm` no longer emits `rate_limited` for Redis round trips. A wait names a configured limit.
- `getState()` no longer keeps counting a slot taken by a call that then failed, timed out or was aborted, and an older reply arriving late no longer replaces newer state.
- With `aimd`, the stored ceiling is held inside `minCapacity` and `maxCapacity`, so lowering `maxCapacity` takes effect at once.

A `requestsPerMinute` below `aimd.minCapacity` now starts at `minCapacity`, so the first rate limit signal no longer raises the ceiling. See the [migration notes](https://vernllm.dev/docs/integrations/redis/migration-notes).
