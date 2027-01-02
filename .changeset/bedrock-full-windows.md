---
'vern-llm-bedrock': patch
---

With `jsonSchema` as native structured output, an answer that filled the context window now fails with a `parse` error, even if its JSON is complete. With no output at all, plain text calls included, it fails as `response_truncated` instead of an empty response. Responses with tool calls are not affected.

Existing code keeps compiling.
