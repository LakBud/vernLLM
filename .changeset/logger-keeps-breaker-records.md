---
'vern-llm-logger': patch
---

Error grouping no longer drops the record that shows a circuit breaker change. A change that arrives after its call was recorded was lost, and is now written as its own `breaker` entry. `level` still applies, so at `warn` or `error` a successful fallback call that opened the breaker is still filtered out.

A sink, `onSummary`, enricher or dimension that keeps failing is now logged once each, instead of on every call. No code changes are needed.
