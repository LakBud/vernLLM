---
'vern-llm-logger': patch
---

An async `summary.onSummary` that rejects no longer crashes the process. The failure is logged once as `[VernLLM] logger: onSummary failed`, like a failing sink.
