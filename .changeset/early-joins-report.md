---
'vern-llm-policy': patch
---

A streamed `cachedCall` join now gets its `policy.cross_join` event and warning when it joins before the shared stream opens, or joins a plain `cachedCall`. No code changes are needed.
