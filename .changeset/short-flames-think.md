---
'vern-llm': patch
---

On Gemini 2.5 Flash and Flash-Lite, `reasoningEffort: 'high'` sent a `thinkingBudget` of 32000, above their maximum of 24576, so the API rejected the call. A budget converted from `reasoningEffort` is now capped at 24576. An explicit `budgetTokens` is still sent as written.
