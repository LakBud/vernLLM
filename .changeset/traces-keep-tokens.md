---
'vern-llm-otel': patch
---

With `captureContent` and `vern-llm-guard`, captured output showed the real values the guard had redacted. It now shows the guard's tokens, and so does captured input, including for a target where `redactFor` returned `false`. Upgrade `vern-llm-guard` too. A `redact: (text) => guard.redactText(text)` added for this keeps working. Also, a cache hit or join returned after a rerun inside this middleware is no longer recorded as that attempt's output.
