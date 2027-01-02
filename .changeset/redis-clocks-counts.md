---
'vern-llm-redis': patch
---

Fixes to `redisCircuitBreaker`:

- The stored failure breakdown now starts again with the first failure after the count returned to 0, as in core.
- A process that only hears that another one opened the circuit by hand after a success no longer keeps its old breakdown.
- A failure reported while the circuit is open is no longer counted.
- After a clock is set back, on Redis or in your process, the wait left on an open circuit or a taken trial slot is now never more than two cooldowns or leases, however big the step.
