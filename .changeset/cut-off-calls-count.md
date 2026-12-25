---
'vern-llm-usage': patch
---

Budgets now count calls that were cut off, and follow the calendar through clock changes.

- A call aborted or timed out after its request was sent keeps its budget hold as spend, as an aborted stream already did. It used to free the hold, though the provider may bill the request. A call that ends before anything is sent still frees it, and so does a stream caller that only joined another call's request. One exception: an abort or deadline that arrives while your own `dispatch` hook inside this middleware is still waiting keeps the hold, though nothing was sent.
- In zones such as `America/Havana` and `America/Santiago`, a daily budget no longer resets an hour early on the day the clocks change.
- Every spelling of UTC, such as `'Etc/UTC'` or `'GMT'`, now shares the hourly windows of `'UTC'`.

Existing code keeps compiling, but budgets can fill faster and reject calls sooner. See the [migration notes](https://vernllm.dev/docs/extensions/usage/migration-notes).
