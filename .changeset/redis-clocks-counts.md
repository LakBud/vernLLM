---
'vern-llm-redis': patch
---

Fixes to `redisCircuitBreaker`:

- The stored failure breakdown now starts again with the first failure after the count returned to 0, as in core.
- A failure reported while the circuit is open is no longer counted.
- After a clock is set back, on Redis or in your process, the wait left on an open circuit or a taken trial slot is now never more than two cooldowns or leases, however big the step.
