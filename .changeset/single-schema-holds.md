---
'vern-llm-usage': patch
---

Budget holds count tool definitions and response schemas once with a `vern-llm` whose own token estimate includes them. Without this update they would be held twice. With such a version they also include tool call arguments.
