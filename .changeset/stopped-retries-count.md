---
'vern-llm': minor
---

The circuit breaker counts a real provider failure when its retry was stopped.

A retry can be refused by the retry budget or the rate limiter, or ended by an abort or `deadlineMs`. The breaker used to count nothing then, so a provider that was fully down could keep its circuit closed, and a half open trial could stay open for the next call. It now judges the last failure the provider gave: a 503 counts once, a 400 still does not. That includes an answer an abort hides, such as a middleware `dispatch` aborting the call after the response came in. The error a call throws is unchanged.

**What changes for you:** circuits open sooner during an outage, most of all with a `retryBudget` or a short `deadlineMs`. Raise `threshold` if yours was tuned around the old behavior. When every target refused the connection and the retry budget or the rate limiter stopped the retries, the call now fails with `network_unavailable` instead of `fallback_exhausted`.
