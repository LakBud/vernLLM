---
'vern-llm': minor
---

What a call returns now depends on the call, never on which provider answered it.

**Breaking:** calls return text by default. `jsonMode` used to be on unless a provider had no JSON mode, so the same call gave an object from OpenAI and a string from Claude. `schema` and `jsonSchema` still turn JSON on by themselves. If you relied on the old default, add a `schema` or `jsonMode: true`, and change the `cacheKey` of cached plain calls.

- `schema` without `jsonSchema` now works on Anthropic and Bedrock, which get a JSON Schema made from it. Before, such a call threw, so a Claude fallback failed exactly when OpenAI was down. This needs Zod 4.2 or later, or another validator with a Standard JSON Schema output. Nothing is added to your prompt.
- Every target a call may reach is checked before the first one is contacted. One that can't return the JSON you asked for throws `invalid_params`, code `unsupported_capability`, and says how to fix it. Before, this only showed once that target's turn came.
- With a `wrap` middleware, a call sent only to a fallback no longer fails because the primary couldn't serve it.
- Calls with no JSON option are typed as `string`.
