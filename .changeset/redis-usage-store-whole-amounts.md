---
'vern-llm-redis': patch
---

`redisUsageStore` now settles a hold so the sweep can never free it twice, and says whether a commit reached the budget.

- **Amounts are checked before any write.** `reserve()` and `commit()` throw a `TypeError` for an amount Redis could not add exactly, such as a fraction or a number past the safe integer range, and both scripts refuse one too.
- **A failed settle can no longer free a hold twice.** Redis keeps the writes of a script that fails partway. The settle script now takes the hold off the expiry list and marks it settled before it touches any scope, so a later sweep cannot free it again and understate every other hold on its scopes.
- **`commit()` resolves to whether the spend is in.** `true` when it was added, or was already added by an earlier commit whose reply was lost, so a retry adds nothing twice. `false` when the store no longer has the hold, or it was released, so nothing was added.

Existing code keeps compiling. `vern-llm-usage` reads the new `commit()` result, and reports a `false` through its `logger`.
