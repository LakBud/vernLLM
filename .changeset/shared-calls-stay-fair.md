---
'vern-llm': patch
---

`cachedCall` handles callers that share or overlap a request better.

- A first caller whose `reserveUsage` fails no longer fails the others. The next one reserves with `coalesced: false` and runs the request. Others now reserve once the request has started, not beside the first.
- A first caller that aborts or times out while its `reserveUsage` is pending no longer blocks the others. If the reservation succeeds later, it is refunded.
- A first caller that aborts or times out after the request started is no longer refunded while the request still answers others. It is refunded if the request fails or everyone leaves.
- `deleteCache` is no longer undone by a request that was running: it answers those already waiting and is not cached. Later callers start a new one.
- `deleteCache` also drops an answer still waiting to be written, even if the adapter has no `delete`. An answer made while a slow `delete` runs is stored after it. If the delete takes over 5 seconds, the answer is stored first and again once the delete is done.
- An answer cut off at the token limit (`finishReason: 'length'`) is no longer cached.
- `resolveKey` runs once per `cachedCall` instead of twice, or three times with a rerun.

Existing code keeps compiling. Code that counts `reserveUsage`, `refundUsage` or `resolveKey` runs will see the changes above.
