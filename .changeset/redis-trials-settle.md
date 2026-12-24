---
'vern-llm-redis': patch
---

The Redis circuit breaker tracks each half open trial by the new `context.claim`, so every trial slot is given back.

- A breaker shared by a primary and its fallback no longer stays half open when the primary refuses connections.
- A hedged call with `halfOpenProbes` of 2 or more no longer leaves the circuit half open for good.

This needs a `vern-llm` version that sends `claim`. With an older one, trials are tracked per call as before. Existing code keeps compiling.
