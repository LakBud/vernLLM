---
'vern-llm': patch
---

`TieredCacheAdapter` no longer copies an L2 value into L1 over a write or delete made through the same adapter while it was being read,
including one whose differently formatted key `resolveKey` treats as the same, and `InMemoryCacheAdapter` rejects a size it can't keep to.

```ts
new InMemoryCacheAdapter(Number(process.env.CACHE_SIZE)); // unset
// Before: no size limit
// After: throws RangeError
```

`new InMemoryCacheAdapter` now throws for `NaN`, a negative or a fraction, as `cache: { maxSize }` already did. 0 still stores nothing and `Infinity` still means no limit, which `cache: { maxSize: Infinity }` now accepts too. Existing code with a whole number keeps behaving the same.
