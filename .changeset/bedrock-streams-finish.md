---
'vern-llm-bedrock': patch
---

A Bedrock stream that ends before its `messageStop` event now fails with `LLMError('network')` and code `stream_incomplete`. Before, the partial text or tool call was returned as the full answer and could be cached. It is retried and falls back when no content had reached you. Test streams must end with a `messageStop` event.

Entries cached by an older version can still hold a partial answer, so change the `cacheKey` of cached streamed calls. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-cut-streams-fail).

Exceptions that the AWS SDK throws during a stream now keep their type and status, so throttling is reported as a 429. A `ValidationException` during a stream, thrown or sent as an event, is now `LLMError('api')` with status 400 rather than type `validation`. Like a plain call's 400, it is not retried and the next fallback target is tried.

`reasoningEffort` and `budgetTokens` now send adaptive thinking to every Claude 4.7 and later model, Haiku 5.5 included. These models reject a manual budget.

A Claude only reasoning limit (a budget below 1024 or not below `maxTokens`, or thinking with a forced tool) no longer stops a fallback chain. The error now has the code `unsupported_capability`, so the next target is tried.

Bedrock now receives every system message. Only the first was sent before, so one added by a middleware was lost.

Tool call ids in your history that Claude would reject are rewritten, so a fallback to Bedrock in a tool conversation now works. An id that `fromBedrock` makes is unique across turns and at most 40 characters.

Existing code keeps compiling.
