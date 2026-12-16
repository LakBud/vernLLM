---
'vern-llm-router': patch
---

`router.preview()` now says it needs a `HealthSource` when `health` returns nothing, instead of asking for a `VernLLM` instance. Any object with `getCircuitStates()` works, so `preview()` runs with no `VernLLM` at all.

```ts
const router = routerMiddleware({
  health: () => ({ getCircuitStates: () => [{ provider: 'main', index: 0 }] }),
  routes,
});

router.preview({ request });
```

Existing code keeps compiling and behaves the same. Only the error message changed, so update any test that matched the old text.
