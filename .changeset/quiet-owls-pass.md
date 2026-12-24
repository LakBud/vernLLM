---
'vern-llm': patch
---

A `wrap` middleware, the logger included, no longer turns an unclassified provider failure into `invalid_params` with code `middleware_threw`. An `LLMError` now reaches the caller with its own type, code, retryability and attempts. As documented, that also holds for one a `transform` or `dispatch` throws itself, so an `LLMError` of type `unknown` from there is retried and counts toward the circuit breaker. Use `invalid_params` to stop the call.

A `middlewareTimeoutMs` or middleware `timeoutMs` of `Infinity`, or past the longest timer delay, no longer times out after about 1ms, which could silently skip a middleware behind an async `enabled`. `NaN` now throws a `RangeError` at construction.
