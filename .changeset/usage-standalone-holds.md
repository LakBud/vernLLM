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
const fields = await usage.settle(hold, { model: 'gpt-4o', promptTokens, completionTokens });
```

`reserve()` rejects with `budget_exceeded` like a call, before the provider is contacted. The hold is sized from `request` like a VernLLM call's, or from `estimate`. `settle()` and `release()` never throw, only the first of them for a hold counts, and both return the cost fields a VernLLM call puts in its log record, ready for `logger.record()`. `price()` returns the USD cost of one usage report.

Existing code keeps compiling and behaves the same. `ReserveInput`, `UsageHold` and `UsageReport` are new exported types.
