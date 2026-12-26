---
'vern-llm': patch
---

Two streamed Claude cases with a `jsonSchema` now return what a plain call returns. An answer of `{}` used to fail with "Empty LLM response", and a reply with two structured output blocks failed with "Invalid JSON response". Now `{}` is returned, and the first of the two blocks. A refused or cut off answer can still give a different error code on a stream.

A forced tool with no input, or an input of `{}`, is `{}` only when the model stopped with `tool_use`, `end_turn` or `stop_sequence`. A plain call used to return `{}` after a refusal too. It now fails as `model_refused`, and other stop reasons fail as an empty response. `max_tokens`, `model_context_window_exceeded` and `schema_enforcement_failed` keep their own errors.

`fromGemini` now reports `meta.current.finishReason` as `tool_calls`, not `stop`, when the model calls a function. A blocked prompt that ends with `STOP` still reads as `refusal`.

```ts
// Before: 'stop'. Now: 'tool_calls'
await llm.call({ userContent, tools, meta });
meta.current?.finishReason;
```

With a forced tool, a stream no longer hits `chunkIdleTimeoutMs` while only dropped text or extra tool input is arriving.

Existing code keeps compiling. Check any code that tests for `stop` after a Gemini tool call. See [Migration Notes](https://vernllm.dev/docs/migration-notes).
