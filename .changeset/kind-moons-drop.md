---
'vern-llm': minor
---

When every target in a fallback chain fails to connect in the same call, the call now fails with `FallbackExhaustedError` code `network_unavailable` instead of `fallback_exhausted`, and no breaker counts it. Before, a local network outage opened every breaker, so calls kept failing with `circuit_open` for the cooldown after the network came back. A lone target, or an unreachable target while another one answers, still counts as before.

```ts
if (isFallbackExhaustedError(err) && err.code === 'network_unavailable') {
  // the machine is offline, not the providers: retry once the network is back
}
```

`type` stays `fallback_exhausted`, so existing checks keep working. A new member on an exported union can break an exhaustive `switch` over `LLMErrorCode`, which then needs the new case.

Connection failures from the `openai` and `@anthropic-ai/sdk` SDKs are now typed `network` with code `connection_failed`. Both wrap `fetch`'s error a second time, which was read as `unknown`.
