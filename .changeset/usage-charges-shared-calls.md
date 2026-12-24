---
'vern-llm-usage': minor
---

A shared `cachedCall` request is now charged when the caller that started it leaves early.

Before, if that caller aborted, passed its deadline or broke out of its stream while others still waited, the provider call was charged to nobody, or a stream was charged its estimate. Now the middleware waits for the shared request and charges its reported or estimated cost once, where a price is available, to that caller's budgets. This needs a `vern-llm` version with `ctx.sharedCall`, so upgrade both packages.

A stalled usage store no longer holds calls open. The new `storeTimeoutMs` option, 1,000 by default, limits each wait, and a call's `signal` or `deadlineMs` ends it sooner. A reserve that takes longer follows `onStoreError`, so with `'deny'` a store slower than the limit now rejects calls. A commit that takes longer finishes on its own. The new `usage.flush()` waits for those, so await it before the process exits or that spend can be lost.

```ts
usageMiddleware({ prices, pricesAsOf, budgets, attribute, store, storeTimeoutMs: 3000 });
```

Existing code keeps compiling.
