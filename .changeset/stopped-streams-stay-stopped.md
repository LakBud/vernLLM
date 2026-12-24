---
'vern-llm': patch
---

A stream that is aborted, or whose reader leaves early, now always rejects with `aborted`. The OpenAI and Anthropic SDKs end an aborted stream without an error, so the cut off text came back as a finished answer: `cachedCall` stored it for other callers, `refundUsage` did not run, and a half open circuit closed.
