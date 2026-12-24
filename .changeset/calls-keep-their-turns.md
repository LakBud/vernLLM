---
'vern-llm': patch
---

- Input that can't become a request, such as a `BigInt` or a circular object in a tool result, a tool schema or a `jsonSchema`, now throws `invalid_params`. It used to be retried and count toward the circuit breaker, so one caller could block everyone else without a single request being sent.
- `call()` and `cachedCall()` copy `history` and its plain object turns when they start. Pushing to the array or replacing a plain turn's `content` while a call runs no longer changes what a retry or fallback sends. The copy is shallow, so objects inside a turn are still shared.
