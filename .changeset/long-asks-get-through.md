---
'vern-llm': patch
---

Fixes in `fromGemini` and `fromAnthropic`:

- `reasoningEffort: 'minimal'` is sent as `LOW` to Gemini models without `MINIMAL`, such as 3.7 and 3.8 Flash.
- A `jsonSchema` or tool schema with `$ref` now goes in `responseJsonSchema` or `parametersJsonSchema`. In the `GeminiClient` type, a function declaration's `parameters` is now optional.
- A tool result with `isError: true` is now sent under `error`, so Gemini sees that it failed.
- A plain Claude call with a large `maxTokens` is no longer refused by the Anthropic SDK. Raise `timeoutMs` (25 seconds by default) for such calls.
