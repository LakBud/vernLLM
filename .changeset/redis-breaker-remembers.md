---
'vern-llm-redis': patch
---

`redisCircuitBreaker` now ignores the outcome of a call that was admitted before the circuit last opened, so a slow failure from before an outage no longer reopens a recovered circuit. This holds when Redis runs the admission check late, and each manual `open()` counts as a new opening.

It also remembers longer. A key with failures, or whose circuit has ever opened, now lasts at least a day past its cooldown, so failures spread over time are still counted and the growing cooldown is not forgotten. A rolling window longer than a day is kept for its whole length.
