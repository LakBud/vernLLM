---
'vern-llm-router': minor
---

`router.preview()` now prices and scores each fallback target with its own model, as reported by `health`, instead of using `request.model` for all of them. The primary still uses `request.model`, so set it to what the call would send.

A `HealthSource` may report `model` on each entry. Without it, as with an older `vern-llm`, `preview()` uses `request.model` as before.

```ts
health: () => ({
  getCircuitStates: () => [
    { provider: 'main', index: 0, model: 'gpt-4o' },
    { provider: 'small', index: 1, model: 'gpt-4o-mini' },
  ],
});
```
