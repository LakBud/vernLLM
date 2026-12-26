---
'vern-llm-guard': patch
---

Middleware that records content, such as `vern-llm-otel`, now gets the guard's tokens for the values it redacted, even after the answer has had them put back. The answer you get is unchanged. Upgrade both to get this in traces. No code changes are needed.
