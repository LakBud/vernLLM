---
'vern-llm-guard': patch
---

With `redactFor` returning `false`, `cachedCall` could store an answer holding one caller's real values and serve it to another. Such an answer is no longer cached, so each of those calls is paid for unless it joins a running request, which callers share only when they sent the same values. The same goes when the guard, or an enforced input `redact` or `block` check that is not `parallel`, fails open. Upgrade `vern-llm` too.

A check's `when` is now asked once per call. It was asked again for each attempt, so one that changed its mind could send and cache a value the guard had already found.

Raw answers already stored stay until they expire, so clear that cache after upgrading. With an input `redact` or `block` check whose detector has `callView: true`, callers share a running request only when all the guard reads in theirs is equal. Without that or `redactFor`, and with the guard and its checks failing closed, cache keys, hits, sharing and stored answers are as before.
