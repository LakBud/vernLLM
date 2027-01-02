---
'vern-llm': patch
---

A `fallbackOn` that throws, or returns a promise, no longer decides the call. The problem is logged and `defaultFallbackOn` answers, so a thrown hook error no longer replaces the provider's error.

```ts
// Before: rejected with the TypeError and never tried the fallback
// After: a 503 from the primary still goes to the fallback
new VernLLM({ client, model, fallback, fallbackOn: () => brokenCheck() });
```

An `async` hook used to always try the next target. It now follows the default policy, which stops on errors such as `validation`.
