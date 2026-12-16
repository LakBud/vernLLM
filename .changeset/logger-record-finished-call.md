---
'vern-llm-logger': minor
---

`logger.record()` logs a call made outside VernLLM, through the same rolling stats, slow call detection, error grouping, sampling and sink as a VernLLM call. It takes a `FinishedCall` and writes the record a VernLLM call with the same facts would write.

```ts
const logger = loggerMiddleware({ sink: jsonSink() });

logger.record({ provider: 'openai', model: 'gpt-4o', durationMs: 840, usage });
logger.record({ provider: 'openai', model: 'gpt-4o', durationMs: 120, error });
```

Errors are classified like a VernLLM call's, and only `type`, `code` and `status` are kept. A call with an invalid field is dropped and reported through the `logger` option, and `record()` never throws. `logger.stats` then fits the router's `stats` option for calls made with any SDK.

Existing code keeps compiling and behaves the same. `FinishedCall` is a new exported type.
