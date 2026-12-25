---
'vern-llm': minor
---

Middleware can now see more about a call. Everything here is optional, and existing code keeps compiling and behaving the same.

- `ctx.requestSent?.()` in `dispatch` says whether the attempt's request was handed to the client.
- `ctx.chainParents` lists the chains a `next.again()` rerun was started from.
- `CallResult.sharedMeta?.()` gives a streamed `cachedCall` join the shared call's `meta` once it is known.
- `captureTokenizerKey` is the `ctx.state` key where a redacting middleware puts a function that swaps its values out of content before it is recorded.

```ts
import { captureTokenizerKey } from 'vern-llm';

wrap: async (request, next, ctx) => {
  const result = await next();
  const tokenize = ctx.state.get(captureTokenizerKey);
  record(tokenize ? tokenize(result.value) : result.value);
  return result;
};
```
