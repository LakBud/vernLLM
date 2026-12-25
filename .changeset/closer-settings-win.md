---
'vern-llm': minor
---

Breaking: settings that could never work now throw `invalid_params`, and the closest reasoning setting now wins.

The constructor rejects a `client` with neither `create` nor `createStream`, a `NaN` or non numeric string in a timeout, delay or `default*` number, and a negative `defaultMaxTokens`. A call rejects a `schema` or `argumentsSchema` without `safeParse`, such as a raw ArkType, Valibot or TypeBox schema, before anything is sent. Before, an answer that had to be checked failed after it was billed, and a tool the model never called was accepted.

```ts
// Before: accepted, with no timeout. Now: throws, since an unset variable gives NaN.
new VernLLM({ client, model, timeoutMs: Number(process.env.TIMEOUT_MS) });
```

`reasoningEffort` and `budgetTokens` now resolve as one setting. A call's value beats the instance defaults, and a fallback's own default beats the primary's.

```ts
const llm = new VernLLM({ client, model, defaultBudgetTokens: 30_000 });
// Before: Claude with a manual budget and Gemini 2.5 got 30000 tokens. Now all get effort 'low'.
await llm.call({ userContent, reasoningEffort: 'low' });
```

With a budget default, a call's `reasoningEffort: 'high'` now asks for that effort's own budget, so on Claude models with manual thinking it can throw `thinking_budget` when `maxTokens` is not above it, as it already did without the default.

The client must be complete when it is passed in. One whose `chat` is assigned later now throws.

A Zod schema with `.meta({ id })` now works on Claude and Bedrock instead of being refused.

See [Migration Notes](https://vernllm.dev/docs/migration-notes).
