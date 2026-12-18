---
'vern-llm-redis': patch
---

`redisUsageStore` now checks every scope before a reserve or settle writes, resumes a settle that stopped partway, and says whether it can confirm a commit.

- **Amounts are checked before any write.** `reserve()` and `commit()` throw a `TypeError` for an amount Redis could not add exactly, such as a fraction or a number past the safe integer range, and both scripts refuse one too.
- **A reserve checks every scope before any write.** A corrupted scope makes it fail with nothing held. Before, Redis kept the holds already added to earlier scopes, with no record that frees them, so those scopes stayed too full until their keys expired.
- **A settle checks every scope it will write before any write.** A corrupted scope, or a counter `HINCRBY` would refuse, such as `1.0`, makes it fail with the hold untouched, so a retry applies it in full once the key is repaired. Before, Redis kept the writes made before the failure, and the sweep could later free the hold again, understating every other hold on its scopes.
- **A settle that stops partway is resumed.** Each scope is marked done as it is written, and a retry and the sweep both skip done scopes, so each scope frees a hold once. A scope it found lost is kept, so the retry still reports it.
- **A settle needs `DEL`** besides the commands a reserve uses. On Redis 7 and later it checks that before any write, so an ACL that denies it fails the settle with the hold untouched.
- **`commit()` resolves to whether the store can confirm the spend is in.** `true` when it was added, or was already added by an earlier commit whose reply was lost, while the settled mark lasts, an hour, so a retry adds nothing twice. `false` when it cannot confirm it: the store no longer has the hold, the hold was released, or a scope key was lost before its window ended. After a lost reply, a `false` does not prove the spend is missing.
- **A settled hold keeps only a settled mark,** so an older version of this package sees nothing left to settle.

Before rolling back to an older version, let every settle finish. An older version does not read the progress a settle that failed partway left behind, so it would free that hold's finished scopes again. Holds settled in full, or not settled at all, are safe.

`vern-llm-usage` reads the new `commit()` result, and reports a `false` through its `logger`.

`RedisUsageStore.commit` now returns `Promise<boolean>` instead of `Promise<void>`. Code that awaits it or ignores its result still compiles. A wrapper annotated to return `Promise<void>` that returns `store.commit(...)` directly no longer compiles. Widen its return type to `Promise<boolean>`, or await the commit and drop its result.
