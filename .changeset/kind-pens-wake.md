---
'vern-llm': patch
---

The in memory rate limiter no longer keeps a queued call waiting on an outdated wake up. After a refund served the call ahead of it, a call needing 0.5 seconds of refill could wait 8 seconds or time out in the queue.
