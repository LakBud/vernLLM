---
'vern-llm-redis': patch
---

A `redisUsageStore` reserve that times out or fails no longer leaves its hold behind.

Before, when the client gave up on a `reserve` that Redis had run, or ran later, the amount stayed held for up to 10 minutes and later calls could be refused. The store now releases that hold, and tries again if Redis cannot be reached. Existing code keeps compiling.
