---
'vern-llm-logger': minor
---

`dispose()` now returns a promise that waits for pending async sink writes and `onSummary` calls, so the last entries are not lost on exit. It waits at most `timeoutMs` (default 5000) and never rejects.

```ts
// Before: async writes still pending were lost
logger.dispose();
process.exit(0);

// After, letting Node end by itself so console output is written too
await logger.dispose({ timeoutMs: 2000 });
process.exitCode = 0;
```

Code that does not await it keeps compiling and writes the pending error groups at once, as before. A sink that never answers can now keep the process running for up to `timeoutMs` after `dispose()`. A hand written stand in typed as `LoggerMiddleware` must return a promise from `dispose`.
