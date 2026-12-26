---
'vern-llm': minor
---

A middleware can now keep one `cachedCall` answer from reaching every caller, with the new `cacheScopeKey`. It sets a function in `ctx.state` from `wrap`: callers share a running request only when their `join` is equal, and the answer is stored only when `store` is `true`. When several are set, or seeded through a call's `state`, all of them count, so none can loosen another.

```ts
ctx.state.set(cacheScopeKey, () => ({ join: tenantId, store: false }));
```

Nothing changes unless a middleware sets it.
