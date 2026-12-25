---
'vern-llm-otel': patch
---

The captured output message now carries the call's real finish reason, streams included. Before, a cut off or filtered answer was recorded as `stop`.

`tool_calls` is written as `tool_call` for a tool call result, and as `stop` for a plain structured answer. `guardrail` is written as `content_filter`. No code changes are needed, but a dashboard that reads this field will start to see other values.
