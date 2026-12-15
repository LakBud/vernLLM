---
'vern-llm': patch
---

A Gemini 429 that names its wait in a `google.rpc.RetryInfo` detail is now retried after that delay, instead of the ordinary jittered backoff. `@google/genai` errors carry no response headers, so `fromGemini` reads `retryDelay` from the error body, for HTTP errors and errors inside a stream.

The delay is capped by `maxRetryAfterMs` like a `Retry-After` header, sets `retryAfterHonored: true` on the `retry` event and fills `LLMError.retryAfterMs`, also when retries are disabled. A usable header still wins. A malformed or past `Retry-After` now falls through to the body delay instead of ending the lookup. Existing code keeps compiling. Raise `maxRetryAfterMs` above its 10 second default to wait a longer Gemini delay in full.

A retry wait longer than the timer limit (about 24.8 days), possible with `maxRetryAfterMs: Infinity`, is now waited in full instead of being cut at that limit.
