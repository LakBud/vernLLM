---
'vern-llm': minor
---

An OpenAI 429 that reports an account with no credit left (`insufficient_quota`) now throws with the new code `provider_quota_exhausted` instead of `provider_rate_limited`. It is not retried, since a resend cannot succeed, but it still falls back and counts toward the circuit breaker, so once the circuit opens calls skip the empty account until a half-open trial finds it topped up.

```ts
try {
  await llm.call({ userContent: 'hi' });
} catch (err) {
  if (isLLMError(err) && err.code === 'provider_quota_exhausted') {
    // Add credit to the provider account. Retrying will not help.
  }
}
```

`fromOpenAICompatible` and its aliases recognise it whenever the client throws an error with `status: 429` and `code: 'insufficient_quota'`, as the official `openai` SDK does. A custom client that throws the same fields is recognised too. Every other error behaves the same as before, including other 429s. Since the code is no longer `provider_rate_limited`, `vern-llm-router` starts no 429 cooldown for it and leaves the target to the breaker. A new member on `LLMErrorCode` can break an exhaustive `switch` over it, which then needs the new case.
