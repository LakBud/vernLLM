---
'vern-llm': minor
---

Behaviour change: a stream now keeps its `deadlineMs` until its first text or tool call, so thinking and pings count against it. It and `signal` also end a call on time.

Before, a client that ignored the signal held the call until it answered, and a keep alive ping turned `deadlineMs` off while retries kept running. Now the call, or its stream, rejects:

```ts
try {
  // Throws here when the stream has not opened by the deadline.
  const { finalResult } = await llm.call({ userContent, stream: true, deadlineMs: 30_000 });
  // Rejects here when it opened, but had no text or tool call by then.
  await finalResult;
} catch (error) {
  if (isLLMError(error) && error.code === 'deadline_exceeded') showTimeout();
}
```

As after `timeoutMs`, a client that ignores the signal keeps running after its rate limit slot is freed, so `maxConcurrent` can be exceeded at the provider. Its late usage is not reported, and the usage package keeps its estimate as spend, marked unknown.

A stream that ends with no content now has the code `empty_response` and reports its usage through `onUsageFailure`. An `LLMError` from the CommonJS build is now recognized by the ES module build, so it is treated like any other `LLMError`, and retryable ones are still retried.

Existing code keeps compiling. If a model thinks for longer than your `deadlineMs`, raise it. See [Migration Notes](https://vernllm.dev/docs/migration-notes).
