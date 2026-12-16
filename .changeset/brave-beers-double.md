---
'vern-llm': minor
---

An OpenAI 429 that reports a billing limit, either no credit left or a spend or usage limit reached, now throws with the new code `provider_quota_exhausted` instead of `provider_rate_limited`. It is not retried, since a resend cannot succeed, but it still falls back and counts toward the circuit breaker, so once the circuit opens calls skip the account until a half-open trial finds the limit cleared.

```ts
try {
  await llm.call({ userContent: 'hi' });
} catch (err) {
  if (isLLMError(err) && err.code === 'provider_quota_exhausted') {
    // Add credit or raise the spend limit. Retrying will not help.
  }
}
```

`fromOpenAICompatible` and its aliases recognise it whenever the client throws an error with `status: 429` and either a billing `code` (`insufficient_quota`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `organization_usage_limit_exceeded`) or `type: 'insufficient_quota'`, which OpenAI may keep for newer billing codes. The official `openai` SDK sets both fields, and a custom client that throws the same fields is recognised too. Every other error behaves the same as before, including other 429s. Since the code is no longer `provider_rate_limited`, `vern-llm-router` starts no 429 cooldown for it and leaves the target to the breaker. A new member on `LLMErrorCode` can break an exhaustive `switch` over it, which then needs the new case.
