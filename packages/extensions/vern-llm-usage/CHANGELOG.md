# vern-llm-usage

## 0.3.0

### Minor Changes

- d408a35: A shared `cachedCall` request is now charged when the caller that started it leaves early.

  Before, if that caller aborted, passed its deadline or broke out of its stream while others still waited, the provider call was charged to nobody, or a stream was charged its estimate. Now the middleware waits for the shared request and charges its reported or estimated cost once, where a price is available, to that caller's budgets. This needs a `vern-llm` version with `ctx.sharedCall`, so upgrade both packages.

  A stalled usage store no longer holds calls open. The new `storeTimeoutMs` option, 1,000 by default, limits each wait, and a call's `signal` or `deadlineMs` ends it sooner. A reserve that takes longer follows `onStoreError`, so with `'deny'` a store slower than the limit now rejects calls. A commit that takes longer finishes on its own. The new `usage.flush()` waits for those, so await it before the process exits or that spend can be lost.

  ```ts
  usageMiddleware({ prices, pricesAsOf, budgets, attribute, store, storeTimeoutMs: 3000 });
  ```

  Existing code keeps compiling.

### Patch Changes

- dc8b302: Budgets now count calls that were cut off, and follow the calendar through clock changes.

  - A call aborted or timed out after its request was sent keeps its budget hold as spend, as an aborted stream already did. It used to free the hold, though the provider may bill the request. A call that ends before anything is sent still frees it, and so does a stream caller that only joined another call's request.
  - In zones such as `America/Havana` and `America/Santiago`, a daily budget no longer resets an hour early on the day the clocks change.
  - Every spelling of UTC, such as `'Etc/UTC'` or `'GMT'`, now shares the hourly windows of `'UTC'`.

  Existing code keeps compiling, but budgets can fill faster and reject calls sooner. See the [migration notes](https://vernllm.dev/docs/extensions/usage/migration-notes).

- cd159b7: Budget holds count tool definitions and response schemas once with a `vern-llm` whose own token estimate includes them. Without this update they would be held twice. With such a version they also include tool call arguments.
- 145ee4d: A call aborted or timed out while your own `dispatch` hook is still waiting to send it now frees its budget hold, since nothing was sent. A request started by a rerun inside this middleware is now charged to the run that started it, where it could be charged to another run. No code changes are needed.
- Updated dependencies: vern-llm@3.3.0

## 0.2.0

### Minor Changes

- b1bf3a7: `usage.reserve()`, `usage.settle()`, `usage.release()` and `usage.price()` meter a call made outside VernLLM against the same budgets, store and totals as a VernLLM call. With `redisUsageStore`, a budget is shared across every process on one key prefix, with or without VernLLM.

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

### Patch Changes

- Updated dependencies: vern-llm@3.2.0

## 0.1.0

### Minor Changes

- 6067f14: Introducing `vern-llm-usage`: estimated cost, wasted spend and budgets for vern-llm calls, built only on its public middleware system. It prices every call from a dated table you supply, or uses the cost the provider reports, and rejects a call that would go over a dollar or token budget before any provider is contacted, as `quota_exceeded` with code `budget_exceeded`. Cache hits and joins report `estimatedSavedUsd`. For calls that run more than one chain, `unkeptUsd` is the spend of chains whose answer was not returned.

  ```ts
  import { VernLLM } from 'vern-llm';
  import { usageMiddleware } from 'vern-llm-usage';

  const usage = usageMiddleware({
    prices: { 'gpt-6-sol': { input: 1.25, output: 10 } }, // dollars per 1M tokens
    pricesAsOf: '2026-10-01',
    attribute: ['tenantId'],
    budgets: [{ key: 'tenantId', limitUsd: 50, per: 'day' }],
  });
  const llm = new VernLLM({ client, model: 'gpt-6-sol', middleware: [usage] });

  usage.totals({ tenantId: 'acme' }); // includes estimatedCostUsd and unkeptUsd
  await usage.remaining({ tenantId: 'acme' });
  ```

  A new package, so existing code keeps compiling and behaving the same at runtime. It needs the vern-llm release that adds the `budget_exceeded` code.

### Patch Changes

- Updated dependencies: vern-llm@3.1.0
