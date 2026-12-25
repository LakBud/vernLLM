---
'vern-llm-bedrock': patch
---

- Claude Sonnet 5.5 and later and Mythos 5.1 and later reject a forced `tool_choice`. `jsonSchema` now uses native structured output on them instead of failing, and `toolChoice: 'required'` or `{ name }` throws `unsupported_capability` before dispatch.
- A `jsonSchema` call that used a forced tool could resolve with a partial object when cut off, without streaming or with a `parseJson` that repairs JSON. A partial answer now fails, with the retryable `response_truncated` for `max_tokens`, and with a `parse` error that is not retried for `model_context_window_exceeded`.
- A cut off answer where the forced tool never started now fails as `response_truncated` with type `api`, not a missing tool error. It is retried, falls back and never counts toward the breaker.
- The `schema_enforcement_failed` stop reason fails the call with that code.
