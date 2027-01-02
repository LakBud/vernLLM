---
'vern-llm': patch
---

An aborted `call()` or `cachedCall()`, streamed or not, now carries the reason of the signal that ended it on `cause`.

```ts
controller.abort(new Error('user left the page'));
// Before: err.cause was undefined
// After: err.cause is that error
```

Without a reason, `cause` stays `undefined`. A passed `deadlineMs` still gives `code: 'deadline_exceeded'` and no `cause`. Like every `cause`, it is left out of `toJSON()` and snapshots.
