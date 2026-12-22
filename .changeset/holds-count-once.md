---
'vern-llm-redis': patch
---

`redisUsageStore` no longer strands budget holds.

- When ioredis reconnects and sends a `reserve` again, the amount is held once. The second hold used to stay until the budget window ended.
- With ioredis's own `keyPrefix` option, a hold left by a crashed process is freed once it expires. A hold stranded before or during the upgrade still lasts until its budget window ends.
