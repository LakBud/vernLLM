---
'vern-llm-router': patch
---

`capabilities: { jsonSchema: false }` now goes by the format each target would really be sent. Before, the primary's format decided for every target, so a call with only `schema` could reach a fallback that can't take a JSON schema, or skip one that would have used its JSON mode.
