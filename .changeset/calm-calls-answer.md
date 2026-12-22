---
'vern-llm': minor
---

What a call returns now depends on the call, never on which provider answered it.

**Breaking:** calls return text by default. `jsonMode` used to be on unless a provider had no JSON mode, so the same call gave an object from OpenAI and a string from Claude. `jsonSchema` still turns JSON on by itself, and so does `schema` on a call without `tools`. With `tools`, `schema` still needs `jsonMode: true` or `jsonSchema` next to it, where the target supports it. If you relied on the old default, add a `schema` or `jsonMode: true`, and change the `cacheKey` of cached plain calls.

- `schema` without `jsonSchema` now works on Anthropic and Bedrock, which get a JSON Schema made from it. Before, such a call threw, so a Claude fallback failed exactly when OpenAI was down. This needs Zod 4.2 or later, or another validator with a Standard JSON Schema output. Nothing is added to your prompt.
- Every target a call may reach is checked for its JSON mode before the first one is contacted. `jsonMode: true` alone, or a `schema` that can't be converted, throws `invalid_params`, code `unsupported_capability`, when a target has no JSON mode, and says how to fix it. Before, this only showed once that target's turn came. Other provider limits, such as `jsonSchema` with `tools` on some Bedrock models, still show only then.
- With a `wrap` middleware, a call sent only to a fallback no longer fails because the primary couldn't serve it.
- Calls with no JSON option are typed as `string`, or `string | StreamCallResult<string>` when `stream` is a `boolean` known only at runtime.
- `ctx.targets` shows middleware the `responseFormat` each target would be sent, since it can differ per target.
