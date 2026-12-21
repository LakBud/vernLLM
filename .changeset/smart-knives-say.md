---
'vern-llm': patch
---

`fromOpenAICompatible` now handles parallel tool calls from compatible endpoints that leave out `index` or `id`, as Gemini's OpenAI compatible endpoint does.

- A stream whose tool calls have no `index` keeps each call apart. Before, every call in the stream was merged into one, and the call failed with `tool_arguments_parse_failed`. Each `tool_call_delta` chunk now carries its call's index instead of `undefined`.
- A tool call with an empty or missing `id` gets its own id, made of the tool's name and the call's position, such as `get_weather#1`, with a suffix if the response already uses that id. Before, two such calls in one response failed with `duplicate_tool_call_id`, in plain and streamed calls alike. In a stream, the id arrives on a last `tool_call_delta` chunk once the stream ends, so an id the provider sends on a later delta is still the one kept.

Existing code keeps compiling and behaves the same. An `id` the provider sends is never changed, and a stream that sends `index` on every tool call keeps it, so responses from OpenAI and most compatible providers are unchanged.
