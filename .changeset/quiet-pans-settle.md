---
'vern-llm': minor
---

Middleware can follow a shared `cachedCall` request after the caller that started it leaves, through the new `ctx.sharedCall?.()` on `PreDispatchContext`.

`vern-llm-usage` uses it to charge the reported or estimated cost of a request whose first caller aborted, passed its deadline or broke out of its stream while others still waited. Existing code keeps compiling and behaves the same.
