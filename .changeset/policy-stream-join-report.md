---
'vern-llm-policy': patch
---

A streamed `cachedCall` join is now checked for `policy.cross_join` when its stream ends, so the event names the target that answered. Before, a fallback after the stream opened could miss a forbidden target, or report one that never answered.

A shared stream that fails no longer reports a join, since no answer was handed over.

No code changes are needed.
