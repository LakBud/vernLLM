---
'vern-llm': minor
---

Half open trials are tracked per chain and target instead of per call, so every one settles.

- A breaker shared by a primary and its fallback no longer stays half open when the primary refuses connections. The failed trial counts, and the circuit reopens.
- A hedged call with `halfOpenProbes` of 2 or more no longer leaves the circuit half open for good.
- `CircuitBreakerCallContext` has a new `claim`. A custom breaker that tracks trial slots should key them by `context.claim` instead of `context.state`.

A call that is aborted, or passes its `deadlineMs`, while a fallback runs now throws `aborted` (code `deadline_exceeded` for a deadline) instead of `FallbackExhaustedError`.
