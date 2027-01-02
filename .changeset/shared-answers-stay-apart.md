---
'vern-llm': patch
---

Callers that share one `cachedCall` request no longer share a plain answer object, and a cache adapter that returns nothing or can't resolve a key no longer fails the call.

```ts
const [a, b] = await Promise.all([llm.cachedCall(params), llm.cachedCall(params)]);
// Before: a === b, so changing one changed the other
// After: b is a copy
```

- An answer made only of plain objects, arrays, maps, sets, dates and simple values is copied for each caller that joins. Anything else, such as a class instance, a subclass of `Array`, a function or a value with fields a copy would lose, is still shared.
- A `get` that returns nothing, or a `resolveKey` that throws or returns no string, is logged and treated as a miss. A failed `resolveKey` used to fail the call. Now the cache is neither read nor written for it, and it shares its request with no other call.
- `TieredCacheAdapter` asks L2 when the L1 `get` fails, without copying the value into L1, and returns an L2 hit even if copying it into L1 fails.
- `NormalizedCacheAdapter` now uses the `resolveKey` of the adapter it wraps, and hands the key it gives back to that adapter unchanged.

Existing code keeps compiling.
