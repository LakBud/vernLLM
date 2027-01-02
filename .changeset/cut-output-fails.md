---
'vern-llm': minor
---

With `jsonMode`, `schema` or `jsonSchema`, complete JSON that stopped at the token limit now fails too.

```ts
// Before: {"a":"ha"} could be a repaired or unfinished answer. Now: LLMError 'response_truncated'
await llm.call({ userContent, jsonMode: true, maxTokens: 10 });
```

- Cut off JSON never reaches `parseJson`, with or without streaming. Responses with tool calls are not affected.
- Complete JSON at the limit used to take one provider call. Without streaming it is now retried, so it can be billed up to `maxRetries` more times, and by default does not fall back.
- On a stream, blank text plus a refusal now fails as `model_refused`, like a plain call, instead of `empty_response`.
- A call that hit the limit before any output fails as `response_truncated`, not `empty_response`. It is still retried and falls back, but no longer opens the circuit breaker.
- `fromAnthropic` now also fails JSON output, and an empty answer, that filled the context window.

Existing code keeps compiling. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-cut-off-structured-output-fails).
