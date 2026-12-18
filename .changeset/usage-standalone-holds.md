---
'vern-llm-usage': minor
---

`usage.reserve()`, `usage.settle()`, `usage.release()` and `usage.price()` meter a call made outside VernLLM against the same budgets, store and totals as a VernLLM call. With `redisUsageStore`, a budget is shared across every process on one key prefix, with or without VernLLM.

```ts
const hold = await usage.reserve({
  targets: [{ name: 'openai', model: 'gpt-4o' }],
  context,
  request,
});

try {
  res = await openai.chat.completions.create(request);
} catch (error) {
  await usage.release(hold);
  throw error;
}
const { fields, stored } = await usage.settle(hold, {
  model: 'gpt-4o',
  promptTokens,
  completionTokens,
});
```

`reserve()` rejects with `budget_exceeded` like a call, before the provider is contacted. The hold is sized from `request` like a VernLLM call's, or from `estimate`. `settle()` and `release()` never throw, and both resolve to `{ fields, stored }`: the cost fields a VernLLM call puts in its log record, ready for `logger.record()`, and whether the store applied the write. Only the first of them for a hold counts, except that after a failed store write either one retries just that write. `settle(hold)` with no report keeps the held estimate as spend, for a call whose usage is unknown. `reserve()` copies the context, so the call is attributed to the tenant it was reserved for. `price()` returns the USD cost of one usage report. Token counts must be whole numbers a store can add exactly.

A `UsageStore`'s `commit` may now return `false` when it cannot confirm the spend reached every budget, such as a hold it no longer has. Usage then reports it, for VernLLM calls too, and `settle()` resolves with `stored: false` that no retry changes. Returning nothing still means the spend was added, so existing stores keep working. A store must never reuse an id, and a repeated commit or release must change nothing, since a failed write is retried with its id. `memoryUsageStore` now remembers its last 10,000 settled holds, so a repeated commit returns `true` instead of `false`.

`ReserveInput`, `UsageHold`, `UsageReport` and `UsageSettlement` are new exported types. Code that only uses VernLLM calls behaves the same.

`UsageStore.commit` now returns `MaybePromise<void | boolean>`. Every existing store implementation still compiles, since returning nothing still fits. A wrapper around a store that is annotated to return `MaybePromise<void>` and returns `store.commit(...)` directly no longer compiles. Widen its return type to `MaybePromise<void | boolean>` and pass the result on, or await the commit and drop its result. Passing it on is better, since a `false` tells usage the spend may be missing.
