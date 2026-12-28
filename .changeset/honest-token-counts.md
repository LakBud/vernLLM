---
'vern-llm': minor
---

The default token estimate now counts tool definitions, tool call arguments and JSON schemas, so calls that use them wait longer for `tokensPerMinute`.

They used to count as nothing, so an agent loop with large tools passed the limiter and hit the provider's 429 instead. A call whose estimate is above the whole `tokensPerMinute` now fails with `rate_limit_capacity_exceeded`. Everything built on `defaultEstimateTokens` sees the larger number too, such as size rules in `vern-llm-router` and `vern-llm-policy` and size buckets in `vern-llm-hedge`. A custom `estimateTokens` is not changed. Update `vern-llm-usage` together with this version, or its budget holds count tools and schemas twice. See [Migration Notes](https://vernllm.dev/docs/migration-notes).
