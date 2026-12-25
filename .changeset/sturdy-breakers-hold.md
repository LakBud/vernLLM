---
'vern-llm': minor
---

Breaking: a circuit breaker setting that is `NaN`, negative or not numeric now throws `LLMError('invalid_params')` at construction.

- This covers `threshold`, `tripping.threshold`, `cooldownMs`, `cooldownBackoff.multiplier` and `cooldownBackoff.maxMs`.
- With `isolateByModel` too, a call admitted before the circuit opened is now ignored if it succeeds or fails after recovery, including its last retry, so a late success no longer clears newer failures.
- A `cooldownBackoff` function that throws or returns a bad value is logged once and `cooldownMs` is used, so the circuit can no longer stick half open or lose its cooldown.
- A `tripping` policy that throws, or an `onStateChange` that throws or rejects, is logged and never interrupts a state change. A failed `tripping.reset` logs that the circuit closed with its old failures, and is retried once before the next outcome.
- `CircuitBreaker` has a `setLogger` method. Used on its own it logs to the console.
