---
'vern-llm': minor
---

Gemini thinking tokens now count in `completionTokens`, so cost and budget tracking include them.

`reasoningEffort` and `budgetTokens` now send adaptive thinking to every Claude 4.7 and later model, Haiku 5.5 included. These models reject a manual budget.

A Claude only reasoning limit (a budget below 1024 or not below `maxTokens`, or thinking with a forced tool) no longer stops a fallback chain. The error now has the code `unsupported_capability`, so the next target is tried. When every target refuses, the call throws `fallback_exhausted`.

Claude and Gemini now receive every system message. Only the first was sent before, so one added by a middleware was lost.

Tool call ids that VernLLM makes (for Gemini and compatible endpoints that send none) changed from `name#0` to the name plus a random suffix, unique across turns. The Anthropic adapter also rewrites ids in your history that Claude would reject, so a fallback to Claude in a tool conversation now works. An id that VernLLM makes is at most 40 characters, so OpenAI accepts it too.

An error that Anthropic, OpenAI or Groq sends inside a stream now has the same `type`, `status` and `code` as from a plain call. A numeric HTTP status in the error's `code`, as OpenRouter sends, is read as the status. A bad request is no longer retried or counted against the circuit breaker, and a rate limit reaches the limiter.

A stream that ends before the provider says its answer is complete now fails with
`LLMError('network')` and code `stream_incomplete`. Before, the partial text or tool call was
returned as the full answer and could be cached. It is retried and falls back when no content had
reached you. This covers the OpenAI compatible, Anthropic and Gemini adapters. A compatible
provider that never sends a `finish_reason` needs the new option:

```ts
fromOpenAICompatible(client, { sendsFinishReason: false });
```

`fromSnowflakeCortex` defaults it to `false`, since Cortex has been reported to leave it out.

Entries cached by an older version can still hold a partial answer, so change the `cacheKey` of cached streamed calls. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-cut-streams-fail).

Custom or test streams passed through those adapters must end with the provider's final event.
`fromFetch` and your own `createStream` are not checked. An exhaustive `switch` over `LLMErrorCode`
needs a case for the new code.
