---
'vern-llm': minor
---

Breaking for an exhaustive `switch`: `LLMErrorCode` gains `schema_enforcement_failed`.

- An answer where Claude reports `stop_reason: 'schema_enforcement_failed'` now fails with that code. It is not retried, moves on to the next fallback unless a stream already sent content, never counts toward the breaker, and its tokens reach `onUsageFailure`.
- Claude Sonnet 5.5 and later and Mythos 5.1 and later join the models that reject a forced `tool_choice`. `jsonSchema` uses native structured output on them instead of failing with a 400, and `toolChoice: 'required'` or `{ name }` throws `unsupported_capability` before dispatch.
- A `jsonSchema` call that used a forced tool could resolve with a partial object when cut off, without streaming or with a `parseJson` that repairs JSON. A partial answer now fails, with the retryable `response_truncated` for `max_tokens`, and with a `parse` error that is not retried for `model_context_window_exceeded`.
- A cut off answer where the forced tool never started now fails as `response_truncated` with type `api`, not a missing tool error. It is retried, falls back and never counts toward the breaker.
- Custom clients can set `incomplete` on a choice or a `finish` chunk to report cut off structured output. Cut off output never reaches `parseJson`.

```ts
try {
  await llm.call({ userContent, jsonSchema });
} catch (error) {
  if (isLLMError(error) && error.code === 'schema_enforcement_failed') {
    // Claude could not match the schema, and no fallback was configured.
  }
}
```

With fallback configured and no content streamed yet, the error arrives as `fallback_exhausted`, with the code on its `attempts`. See [Migration Notes](https://vernllm.dev/docs/migration-notes).
