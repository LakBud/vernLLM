---
'vern-llm-usage': patch
---

A call aborted or timed out while your own `dispatch` hook is still waiting to send it now frees its budget hold, since nothing was sent. A request started by a rerun inside this middleware is now charged to the run that started it, where it could be charged to another run. No code changes are needed.
