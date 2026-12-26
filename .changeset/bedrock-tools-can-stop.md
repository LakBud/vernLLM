---
'vern-llm-bedrock': minor
---

`toolChoice: 'none'` now works. Converse has no such choice, so no tools are sent.

```ts
// Before: threw LLMError('invalid_params'). Now: answers in words
await llm.call({ userContent: 'Summarize what you found', history, tools, toolChoice: 'none' });
```

A call without `tools` on a history with tool calls also works now. Bedrock rejected it before. In both cases the earlier tool calls and results are sent as plain text, without their reasoning blocks.

A fallback chain that relied on the old error now gets its answer from Bedrock.

Two streamed cases with a `jsonSchema` sent as a forced tool now return what a plain call returns. An answer of `{}` used to fail with "Empty LLM response", and a reply with two structured output blocks failed with "Invalid JSON response". Now `{}` is returned, and the first of the two blocks. A refused or cut off answer can still give a different error code on a stream.

A forced tool with no input, or an input of `{}`, is `{}` only when the model stopped with `tool_use`, `end_turn` or `stop_sequence`. A plain call used to return `{}` after a refusal or a guardrail stop too. It now fails as `model_refused`, and other stop reasons fail as an empty response. `max_tokens`, `model_context_window_exceeded` and `schema_enforcement_failed` keep their own errors.

With a forced tool, a stream no longer hits `chunkIdleTimeoutMs` while only dropped text or extra tool input is arriving.

Existing code keeps compiling.
