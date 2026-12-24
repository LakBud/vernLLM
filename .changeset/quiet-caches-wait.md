---
'vern-llm': patch
---

A slow or dead cache no longer ignores `signal` and `deadlineMs`, and a cache write no longer holds back an answer that already arrived.

`cachedCall` now stops waiting on `resolveKey` and `get` when the caller aborts or its deadline passes, so an already aborted call is rejected even on a cache hit. It no longer waits for `set`. While a write is pending, the same instance serves a copy of the answer as a hit for up to 5 seconds, and `deleteCache` waits for it before deleting. A write that lands later than that, after its key was deleted or written again, is removed when the adapter has `delete`, and the same instance never serves it. Existing code keeps compiling. Code that read the cache store directly right after `cachedCall` resolved may find a slow write still pending.
