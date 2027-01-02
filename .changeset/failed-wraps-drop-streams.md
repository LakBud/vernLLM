---
'vern-llm': patch
---

A stream is now cancelled when a `wrap` fails the call around it, by refusing the answer with `content_blocked` or by throwing before `next()` resolved. It used to keep running, holding its rate limit slot and usage reservation.

A request that is still waiting when a `wrap` throws is cancelled too, for plain calls as well as streams. Before, a provider that never answered could hold the slot for good with `timeoutMs: Infinity`.

Only a reader already on `chunks`, or other `cachedCall` callers of the same key, keep it running. A `wrap` that refuses and only waits for `finalResult`, or starts reading later, now gets `aborted`.

Usage for a stream cancelled this way counts as for a caller that aborts: once the request was sent, a `vern-llm-usage` budget is charged its estimate, not the few tokens that had arrived.
