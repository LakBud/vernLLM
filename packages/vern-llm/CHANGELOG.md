# vern-llm

## 3.3.0

### Minor Changes

- 9eead43: A middleware can now keep one `cachedCall` answer from reaching every caller, with the new `cacheScopeKey`. It sets a function in `ctx.state` from `wrap`: callers share a running request only when their `join` is equal, and the answer is stored only when `store` is `true`. When several are set, or seeded through a call's `state`, all of them count, so none can loosen another.

  ```ts
  ctx.state.set(cacheScopeKey, () => ({ join: tenantId, store: false }));
  ```

  Nothing changes unless a middleware sets it.

- c4856e1: What a call returns now depends on the call, never on which provider answered it.

  **Breaking:** calls return text by default. `jsonMode` used to be on unless a provider had no JSON mode, so the same call gave an object from OpenAI and a string from Claude. `jsonSchema` still turns JSON on by itself, and so does `schema` on a call without `tools`. With `tools`, `schema` still needs `jsonMode: true` or `jsonSchema` next to it, where the target supports it. If you relied on the old default, add a `schema` or `jsonMode: true`, and change the `cacheKey` of cached plain calls.

  - `schema` without `jsonSchema` now works on Anthropic and Bedrock, which get a JSON Schema made from it. Before, such a call threw, so a Claude fallback failed exactly when OpenAI was down. This needs Zod 4.2 or later, or another validator with a Standard JSON Schema output. Nothing is added to your prompt.
  - Every target a call may reach is checked for its JSON mode before the first one is contacted. `jsonMode: true` alone, or a `schema` that can't be converted, throws `invalid_params`, code `unsupported_capability`, when a target has no JSON mode, and says how to fix it. Before, this only showed once that target's turn came. Other provider limits, such as `jsonSchema` with `tools` on some Bedrock models, still show only then.
  - With a `wrap` middleware, a call sent only to a fallback no longer fails because the primary couldn't serve it.
  - Calls with no JSON option are typed as `string`, or `string | StreamCallResult<string>` when `stream` is a `boolean` known only at runtime.
  - `ctx.targets` shows middleware the `responseFormat` each target would be sent, since it can differ per target.

- dfd0e1c: `getCircuitStates()` and `readCircuitStates()` now report each target's configured `model`.

  ```ts
  llm.getCircuitStates();
  // [{ provider: 'openai', index: 0, model: 'gpt-4o', isFallback: false, ... }]
  ```

  Existing code keeps behaving the same. Code that builds a `TargetCircuitState` by hand, such as a test double, needs the new field to compile.

- dc4825f: Breaking for an exhaustive `switch`: `LLMErrorCode` gains `schema_enforcement_failed`.

  - An answer where Claude reports `stop_reason: 'schema_enforcement_failed'` now fails with that code. It is not retried, moves on to the next fallback unless a stream already sent content, never counts toward the breaker, and its tokens reach `onUsageFailure`.
  - Claude Sonnet 5.5 and later and Mythos 5.1 and later join the models that reject a forced `tool_choice`. `jsonSchema` uses native structured output on them instead of failing with a 400, and `toolChoice: 'required'` or `{ name }` throws `unsupported_capability` before dispatch.
  - A `jsonSchema` call that used a forced tool could resolve with a partial object when cut off, without streaming or with a `parseJson` that repairs JSON. A partial answer now fails, with the retryable `response_truncated` for `max_tokens`, and with a `parse` error that is not retried for `model_context_window_exceeded`.
  - A cut off answer where the forced tool never started now fails as `response_truncated` with type `api`, not a missing tool error. It is retried, falls back and never counts toward the breaker.
  - Custom clients can set `incomplete` on a choice or a `finish` chunk to report cut off structured output. Cut off output never reaches `parseJson`.

  ```ts
  try {
    await llm.call({ userContent, jsonSchema });
  } catch (error) {
    if (isLLMError(error) && error.code === 'schema_enforcement_failed') {
      // Claude could not match the schema, and no fallback was configured.
    }
  }
  ```

  With fallback configured and no content streamed yet, the error arrives as `fallback_exhausted`, with the code on its `attempts`. See [Migration Notes](https://vernllm.dev/docs/migration-notes).

- 50b8c4d: Breaking: settings that could never work now throw `invalid_params`, and the closest reasoning setting now wins.

  The constructor rejects a `client` with neither `create` nor `createStream`, a `NaN` or non numeric string in a timeout, delay or `default*` number, and a negative `defaultMaxTokens`. A call rejects a `schema` or `argumentsSchema` without `safeParse`, such as a raw ArkType, Valibot or TypeBox schema, before anything is sent. Before, an answer that had to be checked failed after it was billed, and a tool the model never called was accepted.

  ```ts
  // Before: accepted, with no timeout. Now: throws, since an unset variable gives NaN.
  new VernLLM({ client, model, timeoutMs: Number(process.env.TIMEOUT_MS) });
  ```

  `reasoningEffort` and `budgetTokens` now resolve as one setting. A call's value beats the instance defaults, and a fallback's own default beats the primary's.

  ```ts
  const llm = new VernLLM({ client, model, defaultBudgetTokens: 30_000 });
  // Before: Claude with a manual budget and Gemini 2.5 got 30000 tokens. Now all get effort 'low'.
  await llm.call({ userContent, reasoningEffort: 'low' });
  ```

  With a budget default, a call's `reasoningEffort: 'high'` now asks for that effort's own budget, so on Claude models with manual thinking it can throw `thinking_budget` when `maxTokens` is not above it, as it already did without the default.

  The client must be complete when it is passed in. One whose `chat` is assigned later now throws.

  A Zod schema with `.meta({ id })` now works on Claude and Bedrock instead of being refused.

  See [Migration Notes](https://vernllm.dev/docs/migration-notes).

- 6bba9d6: With `jsonMode`, `schema` or `jsonSchema`, complete JSON that stopped at the token limit now fails too.

  ```ts
  // Before: {"a":"ha"} could be a repaired or unfinished answer. Now: LLMError 'response_truncated'
  await llm.call({ userContent, jsonMode: true, maxTokens: 10 });
  ```

  - Cut off JSON never reaches `parseJson`, with or without streaming. Responses with tool calls are not affected.
  - Complete JSON at the limit used to take one provider call. Without streaming it is now retried, so it can be billed up to `maxRetries` more times, and by default does not fall back.
  - On a stream, blank text plus a refusal now fails as `model_refused`, like a plain call, instead of `empty_response`.
  - A call that hit the limit before any output fails as `response_truncated`, not `empty_response`. It is still retried and falls back, but no longer opens the circuit breaker.
  - `fromAnthropic` now also fails JSON output, and an empty answer, that filled the context window.

  Existing code keeps compiling. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-cut-off-structured-output-fails).

- cd159b7: The default token estimate now counts tool definitions, tool call arguments and JSON schemas, so calls that use them wait longer for `tokensPerMinute`.

  They used to count as nothing, so an agent loop with large tools passed the limiter and hit the provider's 429 instead. A call whose estimate is above the whole `tokensPerMinute` now fails with `rate_limit_capacity_exceeded`. Everything built on `defaultEstimateTokens` sees the larger number too, such as size rules in `vern-llm-router` and `vern-llm-policy` and size buckets in `vern-llm-hedge`. A custom `estimateTokens` is not changed. Update `vern-llm-usage` together with this version, or its budget holds count tools and schemas twice. See [Migration Notes](https://vernllm.dev/docs/migration-notes).

- 145ee4d: Middleware can now see more about a call. Everything here is optional, and existing code keeps compiling and behaving the same.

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

- 94519d6: Behaviour change: a stream now keeps its `deadlineMs` until its first text or tool call, so thinking and pings count against it. It and `signal` also end a call on time.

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

- 4899981: Gemini thinking tokens now count in `completionTokens`, so cost and budget tracking include them.

  `reasoningEffort` and `budgetTokens` now send adaptive thinking to every Claude 4.7 and later model, Haiku 5.5 included. These models reject a manual budget.

  A Claude only reasoning limit (a budget below 1024 or not below `maxTokens`, or thinking with a forced tool) no longer stops a fallback chain. The error now has the code `unsupported_capability`, so the next target is tried. When every target refuses, the call throws `fallback_exhausted`.

  Claude and Gemini now receive every system message. Only the first was sent before, so one added by a middleware was lost.

  Tool call ids that VernLLM makes (for Gemini and compatible endpoints that send none) changed from `name#0` to the name plus a random suffix, unique across turns. The Anthropic adapter also rewrites ids in your history that Claude would reject, so a fallback to Claude in a tool conversation now works. An id that VernLLM makes is at most 40 characters, so OpenAI accepts it too.

  An error that Anthropic, OpenAI or Groq sends inside a stream now has the same `type`, `status` and `code` as from a plain call. A numeric HTTP status in the error's `code`, as OpenRouter sends, is read as the status. A bad request is no longer retried or counted against the circuit breaker, and a rate limit reaches the limiter.

  A stream that ends before the provider says its answer is complete now fails with
  `LLMError('network')` and code `stream_incomplete`. Before, the partial text or tool call was
  returned as the full answer and could be cached. It is retried and falls back when no content had
  reached you. This covers the OpenAI compatible, Anthropic and Gemini adapters. A compatible
  provider that never sends a `finish_reason` needs the new option:

  ```ts
  fromOpenAICompatible(client, { sendsFinishReason: false });
  ```

  `fromSnowflakeCortex` defaults it to `false`, since Cortex has been reported to leave it out.

  Entries cached by an older version can still hold a partial answer, so change the `cacheKey` of cached streamed calls. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-cut-streams-fail).

  Custom or test streams passed through those adapters must end with the provider's final event.
  `fromFetch` and your own `createStream` are not checked. An exhaustive `switch` over `LLMErrorCode`
  needs a case for the new code.

- d408a35: Middleware can follow a shared `cachedCall` request after the caller that started it leaves, through the new `ctx.sharedCall?.()` on `PreDispatchContext`.

  `vern-llm-usage` uses it to charge the reported or estimated cost of a request whose first caller aborted, passed its deadline or broke out of its stream while others still waited. Existing code keeps compiling and behaves the same.

- fba0a9a: Behavior change: `aimd.increaseBy` is now spread over a minute of calls instead of being added on every clean release.

  Before, the ceiling climbed back within seconds of a rate limit error but was lowered at most once a minute, so AIMD barely reduced 429s. Now a minute of calls at the current ceiling raises it by about `increaseBy` in total, and the ceiling can be fractional.

  ```ts
  const rateLimit = {
    requestsPerMinute: 500,
    aimd: { increaseBy: 50, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 1000 },
  };
  // Before: each success added 50
  // Now: each success adds 50 divided by the ceiling
  ```

  Existing code keeps compiling. A small `increaseBy` now recovers much more slowly, so review it: about a tenth of the provider's limit is a good start. See [Migration Notes](https://vernllm.dev/docs/migration-notes).

- 14cae5e: The circuit breaker counts a real provider failure when its retry was stopped.

  A retry can be refused by the retry budget or the rate limiter, or ended by an abort or `deadlineMs`. The breaker used to count nothing then, so a provider that was fully down could keep its circuit closed, and a half open trial could stay open for the next call. It now judges the last failure the provider gave: a 503 counts once, a 400 still does not. That includes an answer an abort hides, such as a middleware `dispatch` aborting the call after the response came in. The error a call throws is unchanged.

  **What changes for you:** circuits open sooner during an outage, most of all with a `retryBudget` or a short `deadlineMs`. Raise `threshold` if yours was tuned around the old behavior. When every target refused the connection and the retry budget or the rate limiter stopped the retries, the call now fails with `network_unavailable` instead of `fallback_exhausted`.

- 28b1c41: Breaking: a circuit breaker setting that is `NaN`, negative or not numeric now throws `LLMError('invalid_params')` at construction.

  - This covers `threshold`, `tripping.threshold`, `cooldownMs`, `cooldownBackoff.multiplier` and `cooldownBackoff.maxMs`.
  - With `isolateByModel` too, a call admitted before the circuit opened is now ignored if it succeeds or fails after recovery, including its last retry, so a late success no longer clears newer failures.
  - A `cooldownBackoff` function that throws or returns a bad value is logged once and `cooldownMs` is used, so the circuit can no longer stick half open or lose its cooldown.
  - A `tripping` policy that throws, or an `onStateChange` that throws or rejects, is logged and never interrupts a state change. A failed `tripping.reset` logs that the circuit closed with its old failures, and is retried once before the next outcome.
  - `CircuitBreaker` has a `setLogger` method. Used on its own it logs to the console.

- 4899981: Half open trials are tracked per chain and target instead of per call, so every one settles.

  - A breaker shared by a primary and its fallback no longer stays half open when the primary refuses connections. The failed trial counts, and the circuit reopens.
  - A hedged call with `halfOpenProbes` of 2 or more no longer leaves the circuit half open for good.
  - `CircuitBreakerCallContext` has a new `claim`. A custom breaker that tracks trial slots should key them by `context.claim` instead of `context.state`.

  A call that is aborted, or passes its `deadlineMs`, while a fallback runs now throws `aborted` (code `deadline_exceeded` for a deadline) instead of `FallbackExhaustedError`.

### Patch Changes

- a04bd57: After the system clock is set back, the wait left on an open circuit breaker is now never more than two cooldowns, however big the step.
- a65f20d: `TieredCacheAdapter` no longer copies an L2 value into L1 over a write or delete made through the same adapter while it was being read,
  including one whose differently formatted key `resolveKey` treats as the same, and `InMemoryCacheAdapter` rejects a size it can't keep to.

  ```ts
  new InMemoryCacheAdapter(Number(process.env.CACHE_SIZE)); // unset
  // Before: no size limit
  // After: throws RangeError
  ```

  `new InMemoryCacheAdapter` now throws for `NaN`, a negative or a fraction, as `cache: { maxSize }` already did. 0 still stores nothing and `Infinity` still means no limit, which `cache: { maxSize: Infinity }` now accepts too. Existing code with a whole number keeps behaving the same.

- d408a35: - Input that can't become a request, such as a `BigInt` or a circular object in a tool result, a tool schema or a `jsonSchema`, now throws `invalid_params`. It used to be retried and count toward the circuit breaker, so one caller could block everyone else without a single request being sent.
  - `call()` and `cachedCall()` copy `history` and its plain object turns when they start. Pushing to the array or replacing a plain turn's `content` while a call runs no longer changes what a retry or fallback sends. The copy is shallow, so objects inside a turn are still shared.
- 2be6d4a: A stream is now cancelled when a `wrap` fails the call around it, by refusing the answer with `content_blocked` or by throwing before `next()` resolved. It used to keep running, holding its rate limit slot and usage reservation.

  A request that is still waiting when a `wrap` throws is cancelled too, for plain calls as well as streams. Before, a provider that never answered could hold the slot for good with `timeoutMs: Infinity`.

  Only a reader already on `chunks`, or other `cachedCall` callers of the same key, keep it running. A `wrap` that refuses and only waits for `finalResult`, or starts reading later, now gets `aborted`.

  Usage for a stream cancelled this way counts as for a caller that aborts: once the request was sent, a `vern-llm-usage` budget is charged its estimate, not the few tokens that had arrived.

- 2be6d4a: A `fallbackOn` that throws, or returns a promise, no longer decides the call. The problem is logged and `defaultFallbackOn` answers, so a thrown hook error no longer replaces the provider's error.

  ```ts
  // Before: rejected with the TypeError and never tried the fallback
  // After: a 503 from the primary still goes to the fallback
  new VernLLM({ client, model, fallback, fallbackOn: () => brokenCheck() });
  ```

  An `async` hook used to always try the next target. It now follows the default policy, which stops on errors such as `validation`.

- 2be6d4a: In the `usage failure` log line, a stream failure before any content is now numbered like a plain call's (`attempt 1/3`) instead of called terminal. That holds even when no retry follows in the end, as with a 400, a refusal or an empty retry budget. A check that fails a finished stream now says it is terminal instead of numbering the attempt.
- ebfb58c: The in memory rate limiter no longer keeps a queued call waiting on an outdated wake up. After a refund served the call ahead of it, a call needing 0.5 seconds of refill could wait 8 seconds or time out in the queue.
- 490af2a: Fixes in `fromGemini` and `fromAnthropic`:

  - `reasoningEffort: 'minimal'` is sent as `LOW` to Gemini models without `MINIMAL`, such as 3.7 and 3.8 Flash.
  - A `jsonSchema` or tool schema with `$ref` now goes in `responseJsonSchema` or `parametersJsonSchema`. In the `GeminiClient` type, a function declaration's `parameters` is now optional.
  - A tool result with `isError: true` is now sent under `error`, so Gemini sees that it failed.
  - A plain Claude call with a large `maxTokens` is no longer refused by the Anthropic SDK. Raise `timeoutMs` (25 seconds by default) for such calls.

- a9557fa: Two streamed Claude cases with a `jsonSchema` now return what a plain call returns. An answer of `{}` used to fail with "Empty LLM response", and a reply with two structured output blocks failed with "Invalid JSON response". Now `{}` is returned, and the first of the two blocks. A refused or cut off answer can still give a different error code on a stream.

  A forced tool with no input, or an input of `{}`, is `{}` only when the model stopped with `tool_use`, `end_turn` or `stop_sequence`. A plain call used to return `{}` after a refusal too. It now fails as `model_refused`, and other stop reasons fail as an empty response. `max_tokens`, `model_context_window_exceeded` and `schema_enforcement_failed` keep their own errors.

  `fromGemini` now reports `meta.current.finishReason` as `tool_calls`, not `stop`, when the model calls a function. A blocked prompt that ends with `STOP` still reads as `refusal`.

  ```ts
  // Before: 'stop'. Now: 'tool_calls'
  await llm.call({ userContent, tools, meta });
  meta.current?.finishReason;
  ```

  With a forced tool, a stream no longer hits `chunkIdleTimeoutMs` while only dropped text or extra tool input is arriving.

  Existing code keeps compiling. Check any code that tests for `stop` after a Gemini tool call. See [Migration Notes](https://vernllm.dev/docs/migration-notes).

- d408a35: A slow or dead cache no longer ignores `signal` and `deadlineMs`, and a cache write no longer holds back an answer that already arrived.

  `cachedCall` now stops waiting on `resolveKey` and `get` when the caller aborts or its deadline passes, so an already aborted call is rejected even on a cache hit. It no longer waits for `set`. While a write is pending, the same instance serves a copy of the answer as a hit for up to 5 seconds, and `deleteCache` waits for it before deleting. A write that lands later than that, after its key was deleted or written again, is removed when the adapter has `delete`, and the same instance never serves it. Existing code keeps compiling. Code that read the cache store directly right after `cachedCall` resolved may find a slow write still pending.

- d408a35: A `wrap` middleware, the logger included, no longer turns an unclassified provider failure into `invalid_params` with code `middleware_threw`. An `LLMError` now reaches the caller with its own type, code, retryability and attempts. As documented, that also holds for one a `transform` or `dispatch` throws itself, so an `LLMError` of type `unknown` from there is retried and counts toward the circuit breaker. Use `invalid_params` to stop the call.

  A `middlewareTimeoutMs` or middleware `timeoutMs` of `Infinity`, or past the longest timer delay, no longer times out after about 1ms, which could silently skip a middleware behind an async `enabled`. `NaN` now throws a `RangeError` at construction.

- 6d7adae: Callers that share one `cachedCall` request no longer share a plain answer object, and a cache adapter that returns nothing or can't resolve a key no longer fails the call.

  ```ts
  const [a, b] = await Promise.all([llm.cachedCall(params), llm.cachedCall(params)]);
  // Before: a === b, so changing one changed the other
  // After: b is a copy
  ```

  - An answer made only of plain objects, arrays, maps, sets, dates and simple values is copied for each caller that joins. Anything else, such as a class instance, a subclass of `Array`, a function or a value with fields a copy would lose, is still shared.
  - A `get` that returns nothing, or a `resolveKey` that throws or returns no string, is logged and treated as a miss. A failed `resolveKey` used to fail the call. Now the cache is neither read nor written for it, and it shares its request with no other call.
  - `TieredCacheAdapter` asks L2 when the L1 `get` fails, without copying the value into L1, and returns an L2 hit even if copying it into L1 fails.
  - `NormalizedCacheAdapter` now uses the `resolveKey` of the adapter it wraps, and hands the key it gives back to that adapter unchanged.

  Existing code keeps compiling.

- 5990948: `cachedCall` handles callers that share or overlap a request better.

  - A first caller whose `reserveUsage` fails no longer fails the others. The next one reserves with `coalesced: false` and runs the request. Others now reserve once the request has started, not beside the first.
  - A first caller that aborts or times out while its `reserveUsage` is pending no longer blocks the others. If the reservation succeeds later, it is refunded.
  - A first caller that aborts or times out after the request started is no longer refunded while the request still answers others. It is refunded if the request fails or everyone leaves.
  - `deleteCache` is no longer undone by a request that was running: it answers those already waiting and is not cached. Later callers start a new one.
  - `deleteCache` also drops an answer still waiting to be written, even if the adapter has no `delete`. An answer made while a slow `delete` runs is stored after it. If the delete takes over 5 seconds, the answer is stored first and again once the delete is done.
  - An answer cut off at the token limit (`finishReason: 'length'`) is no longer cached.
  - `resolveKey` runs once per `cachedCall` instead of twice, or three times with a rerun.

  Existing code keeps compiling. Code that counts `reserveUsage`, `refundUsage` or `resolveKey` runs will see the changes above.

- 731cb32: On Gemini 2.5 Flash and Flash-Lite, `reasoningEffort: 'high'` sent a `thinkingBudget` of 32000, above their maximum of 24576, so the API rejected the call. A budget converted from `reasoningEffort` is now capped at 24576. An explicit `budgetTokens` is still sent as written.
- 50c3c9c: With `aimd` set, the in memory rate limiter now starts inside `[minCapacity, maxCapacity]`. Before, it started at `requestsPerMinute` even outside those bounds.

  ```ts
  const rateLimit = {
    requestsPerMinute: 1000,
    aimd: { increaseBy: 1, decreaseFactor: 0.5, minCapacity: 1, maxCapacity: 100 },
  };
  // Before: starts at 1000 requests per minute
  // Now: starts at 100
  ```

  A `requestsPerMinute` below `minCapacity` now starts at `minCapacity`, which is higher than before. Before, the first rate limit error raised the ceiling to `minCapacity` instead of lowering it. To keep the old starting rate, lower `minCapacity`. Existing code keeps compiling. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-aimd-starts-inside-its-bounds).

- 9be00b5: A stream that is aborted, or whose reader leaves early, now always rejects with `aborted`. The OpenAI and Anthropic SDKs end an aborted stream without an error, so the cut off text came back as a finished answer: `cachedCall` stored it for other callers, `refundUsage` did not run, and a half open circuit closed.

## 3.2.0

### Minor Changes

- a51b628: An OpenAI 429 that reports a billing limit, either no credit left or a spend or usage limit reached, now throws with the new code `provider_quota_exhausted` instead of `provider_rate_limited`. It is not retried, since a resend cannot succeed, but it still falls back and counts toward the circuit breaker, so once the circuit opens calls skip the account until a half-open trial finds the limit cleared.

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

- 6ea07f9: `fromGemini` now sends a function call's `thoughtSignature` back when the call is replayed in `history`. Before, it was dropped, so Gemini models that enforce signatures rejected the next tool loop request with a 400.

  The signature is kept on the new optional `ToolCall.providerMetadata`, for `call()`, `stream: true` chunks, `finalResult` and cached replays:

  ```ts
  const first = await llm.call({ userContent: 'Weather in New York?', tools: [weatherTool] });

  if (first.type === 'tool_calls') {
    first.toolCalls[0].providerMetadata; // { gemini: { thoughtSignature: '...' } }

    await llm.call({
      userContent: 'Weather in New York?',
      tools: [weatherTool],
      history: [
        { role: 'assistant', toolCalls: first.toolCalls },
        { role: 'tool', toolResults },
      ],
    });
  }
  ```

  Existing code keeps compiling, and passing `toolCalls` back as returned needs no change. Code that rebuilds calls from `id`, `name` and `arguments` must also copy `providerMetadata`. Each target receives only its own namespace, so an OpenAI compatible fallback never sees it, and request snapshots in `attempts` leave it out. Gemini function responses are now sent in the order of the calls they answer.

- ba1517d: When every target in a fallback chain fails to connect in the same call, the call now fails with `FallbackExhaustedError` code `network_unavailable` instead of `fallback_exhausted`, and no breaker counts it. Before, a local network outage opened every breaker, so calls kept failing with `circuit_open` for the cooldown after the network came back. A lone target, an abort, or any provider response during the call still counts as before.

  ```ts
  if (isFallbackExhaustedError(err) && err.code === 'network_unavailable') {
    // the machine is offline, not the providers: retry once the network is back
  }
  ```

  `type` stays `fallback_exhausted`, so existing checks keep working. A new member on an exported union can break an exhaustive `switch` over `LLMErrorCode`, which then needs the new case.

  Connection failures from the `openai` and `@anthropic-ai/sdk` SDKs are now typed `network` with code `connection_failed`. Both wrap `fetch`'s error a second time, which was read as `unknown`.

### Patch Changes

- 6ea07f9: A Gemini 429 that names its wait in a `google.rpc.RetryInfo` detail is now retried after that delay, instead of the ordinary jittered backoff. `@google/genai` errors carry no response headers, so `fromGemini` reads `retryDelay` from the error body, for HTTP errors and errors inside a stream.

  The delay is capped by `maxRetryAfterMs` like a `Retry-After` header, sets `retryAfterHonored: true` on the `retry` event and fills `LLMError.retryAfterMs`, also when retries are disabled. A usable header still wins. A malformed or past `Retry-After` now falls through to the body delay instead of ending the lookup. Existing code keeps compiling. Raise `maxRetryAfterMs` above its 10 second default to wait a longer Gemini delay in full.

  A retry wait longer than the timer limit (about 24.8 days), possible with `maxRetryAfterMs: Infinity`, is now waited in full instead of being cut at that limit.

- 283389c: `fromOpenAICompatible` now handles parallel tool calls from compatible endpoints that leave out `index` or `id`, as Gemini's OpenAI compatible endpoint does.

  - A stream whose tool calls have no `index` keeps each call apart. Before, every call in the stream was merged into one, and the call failed with `tool_arguments_parse_failed`. Each `tool_call_delta` chunk now carries its call's index instead of `undefined`.
  - A tool call with an empty or missing `id` gets its own id, made of the tool's name and the call's position, such as `get_weather#1`, with a suffix if the response already uses that id. Before, two such calls in one response failed with `duplicate_tool_call_id`, in plain and streamed calls alike. In a stream, the id arrives on a last `tool_call_delta` chunk once the stream ends, so an id the provider sends on a later delta is still the one kept.

  Existing code keeps compiling and behaves the same. An `id` the provider sends is never changed, and a stream that sends `index` on every tool call keeps it, so responses from OpenAI and most compatible providers are unchanged.

## 3.1.0

### Minor Changes

- a56208b: `retryBudget` accepts a `RetryBudgetAdapter`, so one budget can be shared across processes, and `readRetryBudgetState()` reads it live.

  Pass an object with `assertAvailable` and `recordAttempt`, plus optional `getSnapshot`, `readState` and `setLogger`, where the options would go. Options still build the in-process `RetryBudget`, which now implements the interface. An object with only one of the two required methods, or an optional member that is not a function, throws `LLMError('invalid_params')` at construction.

  `VernLLM.readRetryBudgetState(target?)` calls the adapter's `readState` and falls back to `getRetryBudgetState()`, like `readRateLimitState()` and `readCircuitStates()`.

  A budget never breaks a call: a `recordAttempt` that throws or returns a rejected promise is logged, and an `assertAvailable` that throws anything but an `LLMError` is logged and the retry goes ahead. `RetryBudgetAdapter` and `RetryBudgetSnapshot` are exported.

- 224632a: A provider refusal with no content now fails once as `LLMError('invalid_params')` with the code `model_refused`, instead of retrying and falling back.

  OpenAI returns a refusal as `message.refusal` with `content: null`, which used to throw the retryable `empty_response`. The call was billed again, then answered by a fallback provider. `model_refused` is never retried, never counts toward the breaker and does not fall back by default. The refused attempt's tokens are reported as a usage failure. To fail over on a refusal, return `'next'` from `fallbackOn` for that code.

  What counts as a refusal, in each adapter:

  - OpenAI compatible: `message.refusal`, or `delta.refusal` on a stream.
  - `fromAnthropic`: `stop_reason: 'refusal'`.
  - `fromFetch`: `refusal` from `mapResponse`, or a `{ type: 'refusal' }` chunk from `mapStreamEvent`.
  - `fromGemini`: a candidate `finishReason` of `SAFETY`, `BLOCKLIST`, `PROHIBITED_CONTENT` or `SPII`, and a blocked prompt (any `promptFeedback.blockReason` but `BLOCKED_REASON_UNSPECIFIED`). `RECITATION`, `LANGUAGE` and `OTHER` finishes are not mapped and still fail as `empty_response`.

  `LLMClient` responses gain an optional `message.refusal`, and `WireStreamChunk` gains `{ type: 'refusal'; delta?: string }`, which is never surfaced to callers. A `switch` over `WireStreamChunk` with no default may stop compiling. On a stream the error reaches `chunks` and `finalResult`, not the `call()` promise. A partial answer that ends in a refusal is returned as before, and text refusals and empty responses with no `refusal` are unchanged.

  An empty text delta no longer counts as the first content of a stream, for every adapter. Anthropic opens with an empty text block, so counting it would have opened the stream before a refusal could be seen. The effect is that a stream is retried and can fall back until its first non empty text or tool call, and a stream that only ever sends empty text now fails as `empty_response`, the same as a non streaming call with empty content did before.

- ab379e1: `LLMErrorCode` gains `budget_exceeded` (type `quota_exceeded`) and `policy_denied` (type `invalid_params`), so packages can reject a call before any provider is contacted with a code callers can branch on. The core does not throw either one itself.

  `budget_exceeded` is not retryable even though `quota_exceeded` otherwise is, since a spent budget stays spent until its window resets. Neither code counts toward the circuit breaker.

  ```ts
  if (isLLMError(err) && err.code === 'budget_exceeded') {
    // back off until the budget window resets
  }
  ```

  Existing code keeps behaving the same at runtime. A new member on an exported union can break an exhaustive `switch` over `LLMErrorCode`, which then needs the two new cases.

- ab379e1: Add `TokenUsage.costUsd`, the cost the provider says a call had, in USD.

  It is filled from OpenRouter's `usage.cost` by the OpenAI compatible adapter, for plain and streamed calls, and from the `costUsd` a `fromFetch` `mapResponse` returns. It stays out of the usage when the response has no cost, or a negative or non finite one.

  ```ts
  onUsage: ({ costUsd, totalTokens }) => billing.record({ costUsd, totalTokens }),
  ```

  Nothing existing changes: the field is optional and no adapter reports it unless the provider sends one.

- 4cefe9c: `fromAnthropic` no longer sends `temperature`. `@anthropic-ai/sdk` 1.x sends API version `2026-10-21`, which removes it on every model and answers `temperature: Extra inputs are not permitted`, so a default config call failed. A client pinned to an older API version opts back in with `sendTemperature: true`; Claude 4.7 and later and calls with thinking on still never get it.

  ```ts
  fromAnthropic(client, { sendTemperature: true });
  ```

  Nothing changes for SDK 1.x clients, whose requests failed before. See [Migration Notes](/docs/migration-notes).

- efd7c10: A `wrap` can run everything inside it again as a separate chain with `next.again()`, at the same time as the first chain or after it.

  ```ts
  const rerunOnce: VernLLMMiddleware = {
    name: 'rerun-once',
    reruns: true,
    wrap: async (request, next) => {
      const first = await next();
      if (!next.again || isAcceptable(first.value)) return first;
      return next.again({ targets: ['fallback'] });
    },
  };
  ```

  Set `reruns: true` on the middleware entry to get it. When the `wrap` settles, every chain whose result it didn't return is cancelled, so return a chain's result unchanged; on a throw, every chain is cancelled. Targets narrow as with `next({ targets })`. Each chain reserves and refunds with `reserveUsage` and `refundUsage` like a call of its own. At most 4 per call, after which `next.again` is `undefined`, as it is for entries without `reruns`. In `cachedCall()`, a rerun is a fresh call for this caller that never reads the cache or joins a shared call, reserves as a full spend, and writes its answer to the cache.

  Contexts, events and `CallMeta` carry an optional `chain`, absent for the main chain. Middleware inside a rerunning `wrap` get one `ctx.own` per chain; middleware outside it keep one `ctx.own` per call, in every hook. `WrapNext` and `WrapNextOptions` are exported.

  Existing code keeps compiling and behaving the same at runtime: entries without `reruns` run exactly as before, and every new field and `next.again` is optional.

- 7cd4a9d: `LLMErrorCode` gains `content_blocked` (type `invalid_params`), for a middleware that refuses a call, or the answer it got, because of its content. It is told apart from provider faults, budgets and policy in logs and `catch` blocks. Like any `invalid_params` error it is not retried, stops fallback and never counts toward the circuit breaker. The core does not throw it itself.

  A `wrap` can now refuse a result it has seen. An `LLMError` with code `content_blocked` thrown after `next()` resolved is rethrown to the caller. Every other throw after `next()` is still logged and swallowed, so a bug in post processing can't fail a billed call.

  ```ts
  const refuseEmpty: VernLLMMiddleware = {
    name: 'refuse-empty',
    wrap: async (request, next) => {
      const result = await next();
      if (result.value === '') {
        throw new LLMError(
          'Call blocked: content refused by middleware "refuse-empty"',
          'invalid_params',
          {
            code: 'content_blocked',
          },
        );
      }
      return result;
    },
  };
  ```

  A new member on an exported union can break an exhaustive `switch` over `LLMErrorCode`, which then needs the new case.

- 7897628: Middleware `ctx` carries three read only facts about how the call started: `streaming`, `callTargets` and `deadlineAt`.

  `ctx.streaming` is whether the call asked for a stream. `ctx.callTargets` is the call's own `targets`, a frozen copy, when it passed one, and an order another middleware passes to `next({ targets })` never changes it. `ctx.deadlineAt` is when the call's `deadlineMs` runs out, in epoch milliseconds, and is absent without a deadline.

  All three are optional and read the same way `ctx.context` is, in every hook, stage and fallback attempt. For `cachedCall`, each caller's `deadlineAt` comes from its own `deadlineMs`.

- c41037c: `CallMeta.finishReason` says why the answering target stopped: `stop`, `length`, `tool_calls`, `refusal`, `guardrail`, `content_filter` or `other`. A call that returns text does not throw when a provider stops early, so this is how a caller tells a complete answer from one cut off by a filter, a guardrail or the output limit. It is set for every adapter that reports a reason, and for a stream once `finalResult` resolves. It is absent on a cache hit. Retries and fallback are unchanged. One error changes: a streamed JSON answer that is cut off at the output limit and cannot be parsed now fails as `response_truncated`, as a non streaming call already did, instead of a plain `parse` error.

  Per adapter: OpenAI compatible reads `finish_reason`, on streams too, and reports a refusal that came with text as `refusal`. `fromAnthropic` maps `stop_reason`, `fromGemini` maps the candidate `finishReason` (the safety reasons are `content_filter`), and `fromFetch` takes `finishReason` from `mapResponse` or a `{ type: 'finish', reason }` chunk from `mapStreamEvent`.

  `LLMClient` responses read `finish_reason` as before, but adapters now send every reason, not only `length`. `WireStreamChunk` gains `{ type: 'finish'; reason: string }`, which is never surfaced to callers. A `switch` over `WireStreamChunk` with no default may stop compiling.

- a5d4af8: `CallResult` gains `cache?: 'hit' | 'join'`, set by `cachedCall()` when no call of its own ran, so a middleware can tell a stored value from a shared in flight call.

  A streamed join returns before the shared call has answered, so its `meta` is still unset when `next()` returns and it looked like a hit. `cache` is decided when the cache is read, so it is known at once, for streams too.

  Existing code keeps compiling and behaving the same: the field is optional and only `cachedCall()` sets it.

## 3.0.0

### Major Changes

- 9121676: Stopping a stream early cancels it, tool arguments come back as the `argumentsSchema` output, and invalid rate limits throw.

  Streaming: leaving a `for await` over `chunks` before the end, by `break`, `return`, a throw in the loop body, or `return()`, cancels the provider stream. `finalResult` rejects with `LLMError('aborted')` and the rate limiter slot is freed. A stream that already finished is left alone. On a `cachedCall()` miss, only that caller leaves: the shared stream keeps running, and is cached, while another caller waits on it.

  Tools: `ToolCall.arguments` is now the `argumentsSchema` output, so defaults, coercion and transforms apply. Tools without a schema are unchanged.

  Rate limiting: `RateLimiter` throws `LLMError('invalid_params')` at construction for a negative, `NaN` or `Infinity` limit, a `requestsPerMinute` or `tokensPerMinute` between 0 and 1, a fractional `maxConcurrent` or `maxQueueSize`, a `maxQueueMs` past `2147483647`, a bad `aimd.proactiveFloor`, and `aimd` without `requestsPerMinute`. `0` still means unlimited.

- df1d501: Adapters import from `vern-llm/adapters`, `fromGemini` takes the top level client, and `fromBedrock` moves to its own package, `vern-llm-bedrock`.

  Adapters: every `from*` factory, their option types, `ModelCapabilityOverride`, `parseSseStream` and `SSE_PING` moved off the root entry to the new `vern-llm/adapters` subpath. `LLMClient`, the wire types and everything else stay on `vern-llm`. Both entries share one `LLMError` class, so `instanceof` checks keep working. The rules adapter packages share with the built-in adapters are exported there too: `supportsNativeStructuredOutput`, `rejectsForcedToolChoice`, `assertForcedToolChoiceSupported`, `throwMissingForcedJsonSchemaTool`, `assertForcedJsonSchemaToolInputIsObject`, `assertSupportedImageMimeType`, the Claude reasoning budget helpers, and `planClaudeStructuredOutput` and `resolveClaudeThinking`, which apply Claude's structured output and thinking rules to a request.

  Gemini: pass `ai`, the `GoogleGenAI` instance. `fromGemini(ai.models)` throws a plain `Error` at construction that says to pass `ai`, and `GeminiClient` now describes the top level client, with the model methods under `models`.

  Bedrock: `fromBedrock` now ships in `vern-llm-bedrock`. Install it with `@aws-sdk/client-bedrock-runtime`, import `fromBedrock` from it, and pass a `BedrockRuntimeClient`. The hand-written `{ converse, converseStream }` client form and `BedrockConverseClient` are gone. `vern-llm` no longer loads the AWS SDK at all.

- 5ec7a11: `promptTokens` is now every input token the provider processed, cache reads and writes included, and `TokenUsage` reports the cache split.

  Usage: `fromAnthropic` adds `cache_read_input_tokens` to `promptTokens` and `totalTokens`, on top of the cache writes it already counted. Streams take the input counts from the final `message_delta` when it sends them, since they are cumulative totals, as Anthropic's own SDK does. OpenAI compatible adapters and `fromGemini` already worked this way, and `fromFetch` reports what `mapResponse` returns. `TokenUsage` gains `cacheReadTokens`, `cacheWriteTokens` and `cacheWriteTokensByTtl`, each a subset of `promptTokens` and `undefined` when the provider doesn't report it. The wire usage gains `prompt_tokens_details` with `cached_tokens`, `cache_write_tokens` and `cache_write_tokens_by_ttl`. `fromOpenAICompatible` fills `cached_tokens` from DeepSeek's `prompt_cache_hit_tokens`, and `fromFetch`'s `mapResponse` can return the three cache counts.

  Rate limiting: `LLMClient` gains `cacheReadsCountTowardRateLimit`, default `true`. `fromAnthropic` sets it to `false`, since Anthropic's input limit skips cache reads, so the token rate limiter reconciles against the total less `cacheReadTokens` and its numbers don't change.

  ```ts
  // Before: cache reads were left out of promptTokens on Anthropic
  const total = usage.promptTokens + (usage.cacheReadTokens ?? 0);

  // After: promptTokens already includes them
  const total = usage.promptTokens;
  ```

  Existing code keeps compiling. At runtime, `promptTokens` and `totalTokens` are higher on Anthropic calls that read the prompt cache, in `onUsage`, the `'usage'` event and OpenTelemetry's `gen_ai.usage.input_tokens`. Code that added cache reads to `promptTokens` by hand now counts them twice. See [Migration Notes](/docs/migration-notes#300-prompttokens-includes-cache-reads-and-writes).

### Minor Changes

- d02c2a7: Caching, rate limiting, retry, fallback, middleware, and streaming fixes, plus a new `response_truncated` error code.

  Caching: `NormalizedCacheAdapter` no longer strips punctuation or case, so `"2+2"` and `"2-2"` no longer share an answer. It only normalizes Unicode composition, line endings, and outer whitespace. `InMemoryCacheAdapter` copies values on write and read, and doesn't cache a value it can't copy faithfully (a class instance or function anywhere inside it). A missing, NaN, zero, or negative `ttl` stores nothing instead of an entry that never expires. `cachedCall` warns when `ttl` is missing or NaN and skips the write. `TieredCacheAdapter` no longer serves a value after L2 has expired it.

  Rate limiting: the default token estimate counts each image as 1,600 tokens instead of reading its base64 as text. AIMD shrinks at most once per 60 seconds. A blank rate limit header is treated as missing, and all zero usage keeps the estimate. An error thrown by a limiter's `estimate` or `acquire` never counts toward the circuit breaker.

  Retries: a negative or NaN `maxRetries` means one attempt instead of none, with a warning. Output cut off at `max_tokens` that fails to parse throws `LLMError('parse')` with the new code `response_truncated`, which is retried and never counts toward the breaker. `fromAnthropic`, `fromGemini`, and `fromBedrock` report when they stopped at `max_tokens`. Custom clients can set `finish_reason: 'length'` on a choice.

  Fallback: a per call `model` override applies to the primary target only. Fallback targets run their own `model`, and every report of the model names the one each target ran.

  Middleware: `ctx.own` persists for one middleware across all its hooks within a logical call. An unnamed middleware is labeled `[i]` everywhere, including `ctx.registeredMiddlewareNames`, and a `name` that matches another entry's `[i]` label throws at construction. The response body in a `fromFetch` error passes through `redact`. A circuit transition with no call behind it reaches middleware `onEvent`.

  Streaming: a stream that fails before its first content chunk is retried and falls back, even after a keep-alive ping opened it. `call()` still resolves on the first ping, so a long thinking phase stays outside `timeoutMs`. `chunks` and `finalResult` follow whichever attempt produces content, and `meta.current` is updated in place if a different target answers.

  Existing code keeps compiling unless it has an exhaustive `switch` over `LLMErrorCode`, which needs a case for `response_truncated`. At runtime: prompts that only matched through case or punctuation stop sharing a cache entry, code that matched an unnamed middleware in `registeredMiddlewareNames` by its bare index must use `[i]`, and a failure between a ping and the first content chunk now retries instead of rejecting `finalResult`.

- 63c976f: A call can seed `ctx.state` before any middleware runs, with the new `state` param and `stateEntry` helper.

  ```ts
  const routeDecisionKey = createStateKey<RouteDecision>('router.decision');

  await llm.call({ userContent, state: [stateEntry(routeDecisionKey, decision)] });
  ```

  `stateEntry` checks the value against the key's type. Raw `[key, value]` pairs also work, and a later entry wins over an earlier one with the same key. `createMiddlewareStateBag` accepts the same entries. The seed is never sent to the provider, never reported on events or usage, and not part of the `cachedCall` cache key. With `cachedCall`, each caller's `wrap` sees that caller's `state`, while the shared request sees the state of the caller that started it. Anything that isn't an array of `[key, value]` pairs throws `invalid_params` with the new code `invalid_state`, before any hook runs.

  Existing code keeps compiling, and nothing changes at runtime until a call passes `state`.

- f3ab557: A call takes a `context`, plain JSON that middleware, events and usage carry.

  ```ts
  await llm.call({
    userContent,
    context: { tenantId: 't1', routing: { only: ['bedrock'] } },
  });
  ```

  Middleware reads it as `ctx.context` in every hook and stage, fallback attempts included. Every event the call reports has it as `event.context`, and so does the `TokenUsage` in `onUsage` and the `'usage'` event, so a cost middleware can attribute spend to a tenant. It is a frozen copy made when the call starts, is never sent to the provider, and is not part of the `cachedCall` cache key. VernLLM defines no keys: whatever is built on it owns its own.

  Anything that isn't a plain JSON object throws `LLMError` of type `invalid_params` with the new code `invalid_context`, before any hook runs or request is sent.

  Existing code keeps compiling unless it has an exhaustive `switch` over `LLMErrorCode`, which needs a case for `invalid_context`, or builds `AttemptContext`/`PreDispatchContext` objects by hand, which need `context`. At runtime nothing changes until a call passes `context`.

- f1ce144: Target names must be unique.

  `VernLLM` now throws at construction when two targets, the primary or a fallback, share a name. Defaults count, so a fallback named `primary` collides with an unnamed primary. Usage and events identify a target by name, so a shared name merged their data.

- 987189c: Middleware dispatch hook, adapter context, a configurable Retry-After cap, an opt-in reader stall timeout, Claude thinking blocks in tool loops, and request fixes for newer Claude and GPT models.

  Middleware: a new `dispatch` hook wraps each attempt's provider request, after the rate limiter and every `transform`, and sees exactly what is sent. It observes the request, it can't change the outcome. `AttemptContext.adapter` and `PreDispatchContext.primaryAdapter` name the adapter and, when certain, the provider. Every context gains `transformMiddlewareNames`. `LLMClient` gains optional `adapter` and `setLogger`. `fromOpenAICompatible` takes a `provider` option and `fromFetch` a `provider` field.

  Retries: `maxRetryAfterMs` caps the honored Retry-After wait and `LLMError.retryAfterMs`. The default stays 10 seconds.

  Streaming: `readerStallTimeoutMs`, off by default, detaches a `chunks` reader that holds a full buffer that long. Its next pull rejects with the new code `reader_stall_timeout`, and `finalResult` still settles.

  Tools: with thinking on, `fromAnthropic` and `fromBedrock` return Claude's reasoning on `ToolCallResult.thinking`, and an assistant history turn takes it back, so a tool loop can continue.

  ```ts
  history: [
    { role: 'assistant', toolCalls: first.toolCalls, thinking: first.thinking },
    { role: 'tool', toolResults },
  ];
  ```

  Models: on Claude Fable 5.1 and later, Opus 5.5 and later, and every Claude major 6 and later, a forced `toolChoice` throws `unsupported_capability` before dispatch, and `jsonSchema` uses native structured output. GPT-6 and later with tools get `reasoning_effort: "none"` when no reasoning was asked for, and throw `unsupported_capability` when it was. `forcedToolChoiceUnsupportedModels` and `noReasoningToolModels` replace either rule.

  Existing code keeps compiling unless it has an exhaustive `switch` over `LLMErrorCode` or `WireStreamChunk`, which needs a case for `reader_stall_timeout` or `thinking_block`, or builds `AttemptContext`/`PreDispatchContext` objects by hand, which need the new fields. At runtime every request that works today behaves the same. The requests that change already fail at the provider: they now either succeed or fail earlier with a clearer error.

- f3ab557: Middleware can report its own events with `ctx.emit`, delivered as a new `'custom'` event.

  ```ts
  wrap: async (request, next, ctx) => {
    ctx.emit('router.decision', { deployment: 'claude', strategy: 'weighted' });
    return next();
  };
  ```

  The event carries `requestId`, `name`, the emitting middleware's label as `source`, and optional JSON `data`. It reaches `onEvent` and every enabled middleware's `onEvent`, the emitter included. VernLLM sets no meaning for `name` or `data`, so a router, policy layer, or cost tracker owns its own. `ctx.emit` never throws: an empty name or data that isn't plain JSON is dropped with one warning per call, an emit made from inside a `'custom'` handler is dropped, and a call delivers at most 100 custom events.

  Existing code keeps compiling unless it has an exhaustive `switch` over `VernLLMEvent['kind']`, which needs a case for `custom`, or builds `AttemptContext`/`PreDispatchContext` objects by hand, which need `emit`. At runtime nothing changes until a middleware calls `ctx.emit`.

- d7681f0: A call, or a `wrap`, can choose which configured targets to try and in what order. Nothing is created per call, and core runs the list it is given without choosing it.

  ```ts
  await llm.call({ userContent, targets: ['bedrock', 'primary'] });

  const policy: VernLLMMiddleware = {
    name: 'policy',
    wrap: (request, next, ctx) =>
      next({
        targets: ctx.targets.filter((t) => t.adapter.provider === 'anthropic').map((t) => t.name),
      }),
  };
  ```

  `targets` selects by name. Each `wrap` sees the order it can use as `ctx.targets` (`TargetInfo`: `name`, declared `index`, `model`, `adapter`) and may reorder or drop through `next({ targets })`, outermost first. An inner `wrap` can never widen the order: a name an outer one removed is ignored and logged. An unknown name throws `invalid_params` with the new code `unknown_target`, and an empty or repeating order, or one with nothing left, throws `no_eligible_targets`, both before any provider is contacted.

  Events, `FallbackAttempt.index`, `fallbackIndex` and `usedFallback` keep the declared indices. The new `CallMeta.position` is where the answering target sat in the order tried, and `fallbackOn`'s `isLastTarget` follows the order tried. The per call `model` still applies to the primary only. `targets` is not part of the `cachedCall` cache key, and a coalesced follower's `targets` are ignored.

  Existing code keeps compiling unless it has an exhaustive `switch` over `LLMErrorCode`, which needs a case for `unknown_target` and `no_eligible_targets`, or builds `PreDispatchContext` or `CallMeta` objects by hand, which need `targets` and `position`. At runtime nothing changes until a call passes `targets` or a `wrap` passes it to `next`.

- bc4ccf3: `FallbackTarget.circuitBreaker` now accepts a `CircuitBreakerAdapter`, so a fallback target's health can be shared across instances or processes. Options and `true` behave as before, and the breaker is still never inherited from the parent instance.
- d7681f0: `fallbackOn` is told which target failed and which one would come next.

  ```ts
  fallbackOn: (error, { failed, next }) =>
    next && next.model !== failed.model && error.type === 'validation'
      ? 'stop'
      : defaultFallbackOn(error, { isLastTarget: !next }),
  ```

  The context gains `failed` and `next`, both `TargetInfo` (`name`, declared `index`, `model`, `adapter`) and in the order tried, so a per call `targets` order shows up as given. `next` is left out on the last target. `failed.model` is the model that target ran, so the per call `model` shows on the primary only. The new `FallbackOnContext` type names the context.

  `defaultFallbackOn` is unchanged, and its context parameter still only needs `isLastTarget`. Existing policies keep compiling and behaving the same, since they ignore the new fields. Only code that calls a `FallbackOn` by hand needs to pass `failed`.

### Patch Changes

- 8ae597d: Streaming fixes.

  A rate-limit hint that arrives before the first real chunk no longer counts as the stream having opened, so a failure on that first chunk is retried and can fall back.
  A slow reader of `chunks` pauses the stream instead of silently losing chunks. Eviction now only applies while nobody is reading, such as before the first read or after a `break`.
  SSE parsing runs in linear time on large frames split across many chunks.

- 5b4858c: Adapter payload fixes.

  `fromBedrock` merges consecutive same-role turns, so a tool result followed by a user message no longer breaks Converse role alternation.
  `fromOpenAICompatible` adds a JSON instruction when `json_object` is set and no message mentions "json", so a default `call()` no longer gets a 400 from OpenAI.
  OpenAI reasoning models (the o-series and GPT 5 onward, such as `gpt-6-sol`) get `max_completion_tokens` instead of `max_tokens`, and no `temperature`.
  A failed tool result on OpenAI-compatible adapters keeps its failure, sent as content prefixed with `Error: ` instead of being dropped.

- c45a708: Coalescing, abort, and deadline fixes.

  One caller's abort or deadline no longer fails every coalesced `cachedCall`. The shared request is aborted only once every caller has left.
  A joiner's own abort rejects it right away, instead of waiting for the trigger to settle.
  `deadlineMs: Infinity` means no deadline, instead of aborting after about 1ms. NaN and values past the timer range are treated the same way.

- c417a00: Circuit breaker fixes.

  Caller side 4xx statuses no longer count toward the breaker. 408, 425, and 429 still do.
  413 is no longer retried, and the default `nonRetryableStatus` now includes 402 and 413.
  `defaultFallbackOn` stops on `invalid_params`, except `unsupported_capability`.
  Outcomes from calls admitted before the latest open are ignored, so they can't close the circuit, extend its cooldown, or count against a recovered generation.
  `cooldownBackoff` never drops a cooldown below `cooldownMs`, even with a multiplier below 1, unless `maxMs` is lower.
  `getState` reports `half-open` once the cooldown has elapsed.
  Rolling tripping now trips under `isolateByModel`. A success no longer wipes that model's rolling window.

- 82ffcb4: A `dispatch` hook's `next()` settles at a stream's first content chunk instead of its first keep-alive ping.

  A stream that fails after a ping but before content now rejects `next()` with that attempt's error, so a hook timing or tracing the provider request sees the same outcome the retry loop does. `call()` still resolves on the first ping.

  Existing code keeps compiling. At runtime only `dispatch` hooks on streams see a change: `next()` settles later when the provider sends pings first.

- 5a5ff4b: Warn when a provider SDK retries on its own.

  `fromOpenAICompatible` (and every alias such as `fromOpenAI`), `fromAnthropic`, and `fromGemini` log a `warn` at `VernLLM` construction, once per process for each SDK, when the wrapped SDK client would retry failed requests itself, since those retries are hidden from VernLLM's retries, circuit breaker, rate limiter, and events. Nothing else changes at runtime: the client is never modified. Pass `maxRetries: 0` to OpenAI and Anthropic clients, and leave out `httpOptions.retryOptions` on Gemini, to silence it.

## 2.9.1

### Patch Changes

- 805908b: Fix circuit breaker recovery with the rolling policy: a successful half open trial now resets the tripping window, so old failures no longer reopen the circuit right after recovery. Fix `withTimeout` to race the call against the timer, so a client that ignores the abort signal or throws its own abort error type still produces a `timeout` error.

## 2.9.0

### Minor Changes

- 2de140f: `fromBedrock`'s legacy `jsonSchema` path now throws `LLMError('validation')` when Bedrock doesn't return a compliant forced tool call, in both `create()` and `createStream()`.

  Two cases are covered. The tool is missing entirely (previously resolved with empty content). The tool's `input` isn't a JSON object (previously stringified whatever was returned, e.g. `null` or an array, as if it were valid structured output).

  This matches `fromAnthropic`'s existing behavior for the same scenario. Anyone relying on the old silent empty content or malformed passthrough should catch `LLMError` with `type: 'validation'` instead.

- 7277ee1: Add `CircuitBreakerAdapter`, a pluggable interface for `circuitBreaker`, the same pattern `RateLimiterAdapter` already offers for `rateLimit`. Pass a full adapter (a cross process breaker, for example a Redis backed one) instead of `CircuitBreakerOptions`, and VernLLM drives it the same way it drives the built in `CircuitBreaker`.

  `CircuitBreaker` now implements `CircuitBreakerAdapter`, so existing code using `circuitBreaker: { ... }` or `circuitBreaker: true` is unchanged.

  ```ts
  import { VernLLM, fromOpenAI, type CircuitBreakerAdapter } from 'vern-llm';

  const myBreaker: CircuitBreakerAdapter = {
    assertClosed(model, context) {
      /* throw an LLMError('circuit_open', ...) when tripped */
    },
    recordSuccess(model, context) {
      /* ... */
    },
    recordFailure(model, context, code) {
      /* ... */
    },
    onStateChange(from, to, consecutiveFailures, model) {
      /* required, but a no-op () => {} is a valid implementation */
    },
    // all four below are optional
    getState(model) {
      return 'closed';
    },
    getFailureBreakdown(model) {
      return {};
    },
    open(model, context) {
      /* ... */
    },
    close(model, context) {
      /* ... */
    },
  };

  const client = new VernLLM({
    provider: fromOpenAI({ apiKey }),
    circuitBreaker: myBreaker,
  });
  ```

  `assertClosed`, `recordSuccess`, `recordFailure`, and `onStateChange` are required, four members for four things, the same shape as `RateLimiterAdapter`'s four required methods. `getState`, `getFailureBreakdown`, `isolateByModel`, `open`, and `close` are all optional, plain data or opt-in control an adapter can simply skip. `llm.getCircuitState()`/`getFailureBreakdown()` return `undefined` and `llm.openCircuit()`/`closeCircuit()` become no-ops for a target whose adapter doesn't implement the corresponding member, the same as a target with no breaker configured at all.

  `open`/`close` stay optional rather than required on purpose: they hand VernLLM the ability to force a transition from outside, which a distributed adapter may deliberately not want to grant, one caller unilaterally forcing every replica open, for example.

  `onStateChange` is required rather than optional, unlike the other five. It's the one member whose absence has no visible symptom: an adapter missing it still trips and recovers correctly, the only effect is that `circuit_state` events silently never fire for that target, which the middleware ecosystem's `onEvent` and any alerting built on it depend on. Requiring it turns a silent omission into an explicit choice, `onStateChange: () => {}` is a perfectly fine implementation for an adapter that genuinely doesn't want the notification. VernLLM wraps whatever you provide the same way it wraps the built in class's: reports the `circuit_state` event first, then calls your handler, even a no-op one.

  Passing an object that implements some but not all four required members throws `LLMError('invalid_params')` at construction, naming what's missing, rather than surfacing later as a confusing runtime error. `onStateChange` alone, with none of `assertClosed`/`recordSuccess`/`recordFailure`, is never treated as an incomplete adapter, since it's a legitimate `CircuitBreakerOptions` field too (`circuitBreaker: { threshold: 5, onStateChange: fn }` keeps working exactly as before). A present but non function `getState`/`getFailureBreakdown`/`open`/`close` also throws at construction, the same treatment `RateLimiterAdapter`'s `getState` already gets.

  One thing to note: sharing one adapter instance across more than one target is supported. Every sharing target still gets its own correctly tagged `circuit_state` event, and your original `onStateChange` fires exactly once per real transition, not once per sharing target. VernLLM logs a `[VernLLM] circuitBreaker: this adapter instance is already wired...` warning the first time it notices sharing, once per adapter, not once per additional target, so accidental sharing is visible without being noisy.

  Minor, not breaking. Every existing `circuitBreaker` option keeps working exactly as before.

  Also exports `CircuitBreakerAdapter`, `CircuitBreakerCallContext`, and `CircuitBreakerStateChangeHandler` from the package root, alongside the existing `CircuitBreaker`/`CircuitBreakerOptions`/`CircuitState` exports.

  Fixes a sharing bug found in review: passing the same `CircuitBreakerAdapter` instance to more than one target previously chained `onStateChange` wrapping one call deeper on every build, an unbounded, invisible call chain over the life of the process. It now installs exactly one dispatcher per adapter instance, every sharing target still gets its own correctly tagged `circuit_state` event, and the adapter's own original `onStateChange` fires exactly once per real transition, not once per sharing target. A `[VernLLM] circuitBreaker: this adapter instance is already wired...` warning is logged the first time sharing is detected.

- 0187299: Order `position: 'outermost'` and `position: 'innermost'` claimants by registration, not by `priority`.

  The docs already said that when several middleware claim `'outermost'` (or `'innermost'`), registration order should decide who holds the real edge slot. In practice their `priority` decided it, because the claimants kept their `transform` order, which is sorted by `priority` first. A middleware that needed a late `transform` slot, for example to see the request after redaction, therefore lost its outer `wrap` slot to any other claimant with a lower priority.

  Now `wrap` nesting among pinned entries follows registration order only: the first registered claimant is truly outermost, and the last registered claimant is truly innermost. `priority` and `runsAfter`/`runsBefore` still decide `transform` and `onEvent` order, and entries without a pin are unaffected.

  ```ts
  const llm = new VernLLM({
    client,
    model: 'gpt-4o',
    middleware: [
      { name: 'audit', position: 'outermost', priority: 1000, wrap: audit },
      { name: 'metering', position: 'outermost', priority: -1000, wrap: metering },
    ],
  });

  // Before: metering wrapped audit, because its priority was lower.
  // Now: audit wraps metering, because it was registered first.
  ```

  This changes `wrap` nesting only for setups where two entries pin the same side and their priorities disagree with their registration order. To keep the old nesting, register the entry you want outermost first. Everything else, including setups that pin a single entry or leave `priority` unset, behaves the same.

- 00b1c0f: Fix a circuit breaker that could stay half-open forever, let circuit breaker and rate limiter adapters with remote state cooperate with `VernLLM` (an async `prepare` step, live `readState` reads), and let them follow the instance's `logger`.

  A half-open breaker lets one trial call through. If that call ended in an error the breaker deliberately ignores (quota, validation, a caller abort, a local rate limit rejection, a failure before dispatch), nothing recorded an outcome, so the trial slot stayed claimed and every later call was rejected with "no trial available". `VernLLM` now hands the slot back whenever a call ends without a recorded outcome, so the next call becomes the new trial.

  `assertClosed` has to decide synchronously, so an adapter whose real state is remote (Redis) can only decide from a local copy: a key it has never seen reads as closed, and the first call after a cooldown is rejected while a background check wins the trial. A new optional `prepare` on `CircuitBreakerAdapter` fixes this. `VernLLM` awaits it right before `assertClosed`, so the adapter can refresh its copy first. It never blocks or fails a call: a rejection, or taking longer than `prepareTimeoutMs` (default 1000), is logged as a warning and the call carries on with the adapter's local state. A call aborted while waiting rejects with `aborted`.

  Adapters can also implement `readState` for a live read, surfaced as `VernLLM.readCircuitStates()` and `VernLLM.readRateLimitState()`. Both fall back to `getState` when an adapter has no `readState`. Finally, `recordSuccess`, `recordFailure` and `releaseTrial` are fire and forget, so if an adapter hands back a promise from one of them and it rejects, `VernLLM` now logs it instead of leaving an unhandled rejection that could end the process after the call had already succeeded.

  ```ts
  import type { CircuitBreakerAdapter, Logger, RateLimiterAdapter } from 'vern-llm';

  // The new optional members, shown on their own. Your adapter still
  // implements the rest of the interface as before.
  const breaker: Pick<
    CircuitBreakerAdapter,
    'prepare' | 'prepareTimeoutMs' | 'readState' | 'releaseTrial' | 'setLogger'
  > = {
    async prepare(model, context) {
      // Refresh local state from the remote store. Return quickly when it is
      // already fresh, this runs on every call's path.
    },
    prepareTimeoutMs: 250,
    async readState(model) {
      return 'closed'; // the live state, not a local copy
    },
    releaseTrial(model, context) {
      // Give back the trial slot this call claimed. Must be idempotent, and a
      // no-op for a call that holds no slot.
    },
    setLogger(logger: Logger) {
      // Called once with the instance's own logger.
    },
  };

  const limiter: Pick<RateLimiterAdapter, 'readState' | 'setLogger'> = {
    async readState() {
      return { requestsRemaining: 42 }; // live levels
    },
    setLogger(logger: Logger) {
      // Same handoff, so background failures follow `logger` and `'silent'`.
    },
  };

  const live = await llm.readCircuitStates();
  const levels = await llm.readRateLimitState();
  ```

  Existing code keeps compiling: every new member is optional, and an adapter that omits them behaves exactly as before, with no extra wait. Runtime differences to know about. The built in `CircuitBreaker` now treats a call's half-open permit as spent once its success or failure is recorded, so a duplicate outcome for the same call is no longer counted twice. A custom adapter whose `prepare`, `readState`, `releaseTrial` or `setLogger` is present but not a function, or whose `prepareTimeoutMs` is not a finite number greater than 0, now fails validation at construction, like its other optional members. The same applies to a rate limiter adapter's `readState`.

- abac0fb: Add `'usage'` and `'usage_failure'` to `VernLLMEvent`, so a middleware's own `onEvent` can observe token usage the same way it already observes `retry`/`fallback`/`rate_limited`/`circuit_state`.

  `VernLLMOptions.onUsage`/`onUsageFailure` are unchanged. They're now driven from these same two events rather than a separate reporting path, so they and a middleware's `onEvent` observe identical data independently: neither knows the other ran, and a throwing handler in one can't stop the other from running.

  ```ts
  import type { VernLLMMiddleware } from 'vern-llm';

  const costTracking: VernLLMMiddleware = {
    name: 'cost-tracking',
    onEvent: (event) => {
      if (event.kind === 'usage') {
        recordTokenCost(event.requestId, event.usage.totalTokens);
      }
    },
  };
  ```

  Minor, not breaking at runtime. Nothing about `onUsage`/`onUsageFailure`'s existing behavior, timing, or field shape changes, and a handler written as a `switch` with a `default` branch already treats unknown `kind` values as expected.

  An exhaustive `switch` over `event.kind` with no `default` (e.g. an `assertNever(event)` fallback) will fail to compile until it adds cases for `'usage'` and `'usage_failure'`, the same as every prior addition to this union. Add the two new cases wherever such a switch exists; each new case can simply call the same logic as `default` used to, or a no op if usage was never handled there.

### Patch Changes

- b6b1400: Deliver a middleware's `onEvent` synchronously, before the code that emitted the event continues.

  Handlers of a middleware with no `enabled` function, or a boolean one, now run in registration order in the same tick as the event. A `'usage'` event has therefore arrived before the code after `await next()` in `wrap` runs, and before a stream's `finalResult` settles. Previously each handler ran after an awaited `enabled` check, so a middleware relying on `'usage'` to finish its work could be called after the call had already returned.

  A function `enabled` is now resolved independently per middleware. A slow predicate on one middleware no longer delays the `onEvent` of the middleware after it.

  What to expect:

  1. A handler can observe state before the emitting code's next line runs.
  2. A slow synchronous handler delays the emitting call path when `enabled` is static or absent, so keep handlers fast. It always did, only later. A handler behind a function `enabled` runs asynchronously and does not delay it.
  3. A handler that calls `llm.call()` is fine and cannot deadlock.
  4. A throwing or rejecting handler is still logged and never affects the call.

## 2.8.0

### Minor Changes

- 2565924: Add `requireRef` and `RequiredMiddlewareRef` for mandatory `runsAfter`/`runsBefore` dependencies.

  A bare `MiddlewareRef` in `runsAfter`/`runsBefore` stays optional: if it doesn't resolve, `VernLLM` warns and continues. Wrap a ref with `requireRef` to make it mandatory instead: if it doesn't resolve, construction throws immediately, naming the missing dependency.

  ```ts
  import { createMiddlewareRef, requireRef, type VernLLMMiddleware } from 'vern-llm';

  const moderationRef = createMiddlewareRef('moderation');

  const logging: VernLLMMiddleware = {
    name: 'logging',
    runsAfter: [requireRef(moderationRef)], // must run after moderation, no exceptions
  };
  ```

  Purely additive. `runsAfter`/`runsBefore` still accept bare `MiddlewareRef`s unchanged; nothing existing needs to change.

- f17e8e0: Add `MiddlewareRef` and `createMiddlewareRef` for `runsAfter`/`runsBefore`.

  `runsAfter`/`runsBefore` now take a `MiddlewareRef` instead of a `name` string. Create one with `createMiddlewareRef`, attach it to a middleware via `ref`, and have a dependent import the same reference to target it. A typo or a stale copy simply fails to resolve, since matching is by object identity, not string equality.

  `name` is unchanged. It still sets a middleware's log label and the `'middleware'` event's display name; it plays no role in ordering.

  This is a breaking change for `runsAfter`/`runsBefore` only. Existing string values there need to become `MiddlewareRef`s. `name`, `priority`, and `position` are unaffected.

- 1e4f6e8: Add `usage` to `SoftFailureMeta`, the context object passed to `detectSoftFailure`. Carries the same `TokenUsage` `onUsage` would report for the attempt, `undefined` when the provider omitted it on that response, not when usage was zero.

  `detectSoftFailure` is the only hook that runs before the circuit breaker records a result and whose return value can turn a technically successful response into a real failure. `onUsage` and `onUsageFailure` can already see usage, but `onUsage` fires after the breaker already recorded success and cannot change the outcome, and `onUsageFailure` only fires when a call already failed for another reason, never for a clean but expensive one. This lets a caller trip on real spend, for example reclassifying a response over a token cap as `soft_failure_detected`, using the same mechanism already used for empty or low confidence responses.

  Purely additive. `usage` is optional and every existing `detectSoftFailure` implementation keeps working unchanged.

## 2.7.0

### Minor Changes

- e149039: Add `logger: 'silent'` shorthand to `VernLLMOptions`, backed by an internal no-op logger. Silencing all output no longer requires stubbing `debug`, `warn`, and `error` yourself.

  Also improved internal log message consistency. Every "hook failed" log (`onEvent`, `onUsage`, `onUsageFailure`, `circuitBreaker.onStateChange`, and labeled middleware hooks) now goes through a shared `logHookError` helper, always includes the error's `stack` alongside `message`, and uses the same `[VernLLM] <hook> failed` shape. Fixed a `detectSoftFailure` warning that was missing the `[VernLLM]` prefix. The debug output line for a call's raw response now appends a truncation notice with the full character count when the logged content is cut off, instead of silently dropping the rest.

- 55a87b3: Add `estimateFraction` to `RateLimitOptions`. Scales the pre-flight token estimate down before it's reserved against `tokensPerMinute`, since most calls don't use their full `max_tokens` budget. Default `1`, matching prior behavior. Never changes the `max_tokens` sent to the provider; reconciliation against real usage on `release` is unaffected.
- 5c4b677: Add `runsAfter`/`runsBefore` and `position` to `VernLLMMiddleware` for composing middleware from more than one source without every author agreeing on the same `priority` numbers ahead of time.

  `runsAfter`/`runsBefore` reference another entry's `name` and resolve into `transform`/`onEvent` order alongside `priority`; a referenced name that isn't registered is dropped with a warning, and a cycle throws at `VernLLM` construction time naming every middleware in the cycle. `position: 'outermost' | 'innermost' | number` pins a middleware's slot in `wrap` nesting independently of `transform`/`onEvent` order, so a middleware like a billing meter can guarantee it sees the net `CallResult` of every retry and fallback target regardless of what else gets registered later.

  Every hook's `ctx` now also carries `registeredMiddlewareNames`, every registered middleware's resolved label, so a middleware can detect another one by name (e.g. skip a duplicate action) without coordinating at registration time.

  A priority-only setup keeps its exact current order; this also fixes an internal bug where `applyMiddlewareTransforms` re-sorted an already-ordered middleware array a second time, which was harmless while ordering was a flat `priority` sort but would have silently diverged from `wrap`'s own ordering once `runsAfter`/`runsBefore`/`position` were introduced. Order is now decided once, at construction time, in a single `MiddlewarePipeline`, and every consumer (`transform`, `wrap`, `onEvent`, context construction) reads the one view it needs off that instead of re-deriving it.

- b910eb6: Add `getRateLimitState(target?)`, rounding out rate limiting's introspection to match the circuit breaker's `getCircuitState()` and the retry budget's `getRetryBudgetState()`. Returns `{ requestsRemaining, tokensRemaining, concurrentInFlight }`, each `undefined` if that bucket isn't configured, or `undefined` entirely if the target has no `rateLimit` configured.

  `RateLimiterAdapter` gains an optional `getState?()` method powering this. It's optional, not required: an existing custom adapter that omits it keeps working unchanged, and `getRateLimitState()` simply returns `undefined` for it, same as no limiter at all.

## 2.6.2

### Patch Changes

- 60d4cd1: Add `isStreamResult()`, a runtime check for whether a `call()` result is a `StreamCallResult`, mirroring the existing `isToolCallResult()`. Useful when `stream` was computed conditionally: `call()`'s overloads only pick the streaming return type for a literal `stream: true` at the call site, so a conditionally-set `stream` still needs a manual cast to access `chunks`/`finalResult` safely, `isStreamResult()` narrows that cast instead of trusting it blindly.

## 2.6.1

### Patch Changes

- da0528e: Fix a handful of small, non-breaking issues:

  - **Fix `call()`'s `toolChoice: 'none'` overload silently losing to the tools-enabled overload.** Calling `call({ tools: [...], toolChoice: 'none' })` with a plain inline `tools` array and no explicit `call<T>()` type argument previously resolved to `CallWithToolsResult<T, Tools>` instead of the intended `ContentResult<T>`, defeating the whole point of `toolChoice: 'none'` (proving at the type level that a `tool_calls` response can't happen). This happened because the tools-disabled overload didn't have its own `Tools` type parameter, so it lost inference to the tools-enabled overload's `const Tools`. Both the streaming and non-streaming tools-disabled overloads now declare `const Tools` themselves, matching the tools-enabled ones, so a plain `tools: [...]` array resolves correctly without needing a workaround type argument.

  - Replace the bare `crypto` import (`import { randomUUID } from 'crypto'`) with `globalThis.crypto.randomUUID()`. The bare specifier doesn't resolve to the Node builtin on edge runtimes, and bundlers targeting browsers would either pull in a deprecated `crypto` shim or fail outright. This matters for `fromCloudflareWorkersAI`, `fromVercelAIGateway`, and `fromFetch`, which exist specifically for edge deploys. `globalThis.crypto.randomUUID()` works in Node 19+, Deno, Bun, Workers, and browsers with no import at all.

  - Downgrade the `typescript` devDependency from `7.0.2` to `5.9.3`. TypeScript 7's API is still marked experimental by `tsdown` at build time, which is an unnecessary risk for a package whose main value is its published types.

  - Lower the `engines.node` floor from `>=24.20.0` to `>=22.22.0`. The full test suite passes on Node 22.22, and nothing in the codebase actually requires 24, so the stricter floor was excluding Node 22 LTS (supported into 2027) for no benefit.

  - Fix the Tool Execution Loop guide's "Full flow, put together" example, which only handled a single request/execute/continue round. If the model requested tools again after seeing the results, the old example's `final.type` would be `'tool_calls'` and the function would return `undefined`. The example now uses a bounded loop that accumulates `history` across hops.

  - Add a dedicated test file (`vernLLM.overloadMatrix.unit.test.ts`) pinning the return type of every `call()`/`cachedCall()` overload, in declaration order. The overload ordering is load-bearing and previously untested directly. A refactor reordering two signatures could silently change which one wins for a given call shape without any runtime test catching it.

## 2.6.0

### Minor Changes

- b0b2249: Add `detectSoftFailure`, a hook that can reclassify a technically successful response as a
  failure.

  A response can parse cleanly and pass schema validation without actually being a good answer: a
  placeholder string, an empty-but-present response, or a low-confidence refusal all look like
  successes to retries and the circuit breaker today. `detectSoftFailure` runs once per attempt,
  right after a response is shaped, and lets you turn that result into a real failure before it
  reaches the caller:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    detectSoftFailure: (result, meta) => {
      if (typeof result === 'string' && result.trim() === 'N/A') {
        return 'soft_failure_detected';
      }
      return undefined;
    },
  });
  ```

  Returning `undefined` leaves the result as a success. Returning an `LLMErrorCode` fails the
  attempt with that code, feeding the same retry and circuit breaker paths a thrown error would. A
  throwing hook is caught, logged, and treated as no soft failure. `fallback` targets accept their
  own `detectSoftFailure`, inheriting the parent instance's hook when left unset.

  A soft failure on a streaming call rejects `finalResult` and counts toward the circuit breaker,
  same as a non-streaming failure would, even though the streaming attempt has already returned
  successfully from VernLLM's own retry loop by that point.

  Adds `soft_failure_detected` as a new `LLMErrorCode`. See the
  [Error Handling](/docs/core/error-handling#soft-failure-detection) docs for details.

- 492d34e: Add `RateLimiterAdapter`, a pluggable extension point so `rateLimit` can be backed by a limiter
  that coordinates across processes, not just the built in in-process `RateLimiter`.

  Today, `rateLimit` on `VernLLMOptions` and `FallbackTarget` always builds a fresh in-process
  `RateLimiter`. A second VernLLM instance, a second server process, or a horizontally scaled
  deployment each get their own independent bucket, so the real ceiling a provider enforces is
  never actually shared across any of them, and there was no way to plug in a limiter that is.

  ```ts
  import { VernLLM, type RateLimiterAdapter } from 'vern-llm';

  const sharedLimiter: RateLimiterAdapter = new MyRedisBackedRateLimiter(/* ... */);

  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    rateLimit: sharedLimiter,
  });
  ```

  `RateLimiterAdapter` is the same surface `RateLimiter` already exposes: `estimate`, `acquire`,
  `signalRateLimit`, `reactToRateLimitHint`. Handing over an object satisfying it, instead of a
  plain `RateLimitOptions` config, is used as is, no wrapping. The same instance can be shared
  across the primary and any fallback target on purpose, e.g. two targets that really do draw on
  one provider account's real ceiling.

  Passing a plain `RateLimitOptions` object (today's only option) keeps building an in-process
  `RateLimiter` exactly as before, zero behavioral change.

- e2aa869: Add `retryBudget`, capping how much of a target's recent traffic is allowed to be retries,
  independent of the circuit breaker.

  `maxRetries` only bounds one call's own retries. A target can be perfectly healthy, never opening
  its breaker, while every single call still needs a retry, and today nothing catches that:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    retryBudget: { windowMs: 60_000, minCalls: 10, retryRatio: 0.1 },
  });
  ```

  Once at least `minCalls` calls have landed in the trailing `windowMs` and the fraction of them that
  were retries reaches `retryRatio`, further retries against that target throw
  `LLMError('rate_limited')` with `code: 'retry_budget_exhausted'` instead of retrying. `minCalls`
  gates the check the same way it already does for `tripping: { kind: 'rolling', ... }`, so a cold
  start with too little traffic to judge doesn't trip. Reuses the same `RollingRatio` primitive
  `RollingTripping` is built on. `minCalls` and `retryRatio` are validated at construction (a
  non-negative integer, and a finite number in `[0, 1]`, respectively), thrown as `RangeError`.

  The breaker and the budget are independent gates asking different questions, breaker health vs
  retry cost, and never fire for the same reason: the breaker's gate runs once per logical call,
  before it starts; the budget's gate runs fresh at each retry, inside the call's own loop. A call
  can clear the breaker and still get cut off by the budget mid retry, distinguishable by `code`
  (`circuit_cooling_down`/`circuit_trial_in_flight` vs `retry_budget_exhausted`).

  `retryBudget` is built once per target, same as `circuitBreaker`/`rateLimit`, and `fallback`
  targets get their own, never inherited from the parent. Every model routed through one target
  shares one budget, since a budget protects that target's real capacity regardless of which model
  a call asked for.

  ```ts
  llm.getRetryBudgetState();
  // { attempts: 42, retryRatio: 0.07 }

  llm.getRetryBudgetState({ index: 1 }); // first fallback target
  ```

  `undefined` for a target with no budget configured. Omitting `retryBudget` entirely keeps today's
  exact behavior. Adds `retry_budget_exhausted` as a new `LLMErrorCode`. See [Retry
  Budget](/docs/core/retry-budget) for details.

- 2af8dda: Add `cooldownBackoff` to `CircuitBreakerOptions`, growing the cooldown on each repeat open instead
  of using the same fixed wait every time.

  Today, `cooldownMs` is a fixed value applied identically every time the circuit opens. A provider
  that keeps failing every cooldown period cycles through the same fixed wait forever. `cooldownBackoff`
  lets that wait grow the more times the circuit reopens:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    circuitBreaker: {
      threshold: 5,
      cooldownMs: 30_000,
      cooldownBackoff: { multiplier: 2, maxMs: 5 * 60_000 },
    },
  });
  ```

  `{ multiplier, maxMs }` is shorthand for exponential growth, the shape most callers reach for, and
  always applies full jitter (randomized anywhere between zero and the full computed cooldown), so
  several client instances don't reopen in lockstep. A `CooldownBackoff` function, `(reopenCount,
baseCooldownMs) => number`, is the escape hatch for anything else, a linear ramp or an exact
  deterministic value, and is never jittered automatically. `reopenCount` only increments on a trial
  that failed back to open, not on the first open from closed.

  Omitted (the default), `cooldownMs` stays fixed, exactly reproducing today's behavior.

- 282f147: Add `halfOpenProbes` and `halfOpenSuccessRatio` to `CircuitBreakerOptions`, letting a half-open
  circuit admit more than one trial call before deciding to close or reopen.

  Today, exactly one trial call is let through once cooldown elapses: a single success closes the
  circuit, a single failure reopens it. That is a noisy signal for a provider whose failures are
  intermittent rather than total, one lucky or unlucky call decides the outcome. `halfOpenProbes`
  lets several trials run, and `halfOpenSuccessRatio` decides how many of them need to succeed:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    circuitBreaker: {
      threshold: 5,
      cooldownMs: 30_000,
      halfOpenProbes: 3,
      halfOpenSuccessRatio: 2 / 3, // 2 of 3 trials succeeding closes the circuit
    },
  });
  ```

  `halfOpenProbes` defaults to 1 and `halfOpenSuccessRatio` defaults to 1, exactly reproducing
  today's single trial, must succeed behavior when both are left unset. Both are clamped at
  construction (`halfOpenProbes` to at least 1, `halfOpenSuccessRatio` to `[0, 1]`) rather than
  thrown, since a bad value here shouldn't take down the call path.

  A concurrent caller beyond the configured number of probes is still rejected with
  `circuit_trial_in_flight`, same as today.

- deb48ee: Add AIMD (additive increase / multiplicative decrease) to `RateLimiter`, letting a target's
  requests-per-minute ceiling grow gradually on success and shrink on a real rate limit rather than
  staying fixed:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    rateLimit: {
      requestsPerMinute: 500,
      aimd: { increaseBy: 10, decreaseFactor: 0.5, minCapacity: 50, maxCapacity: 1000 },
    },
  });
  ```

  `increaseBy` is added to the ceiling on every clean release; `decreaseFactor` multiplies it down
  whenever the limiter reacts to a rate limit, bounded to `[minCapacity, maxCapacity]`. Reacting to
  a real 429 works for every provider unconditionally, no adapter changes required.

  `fromOpenAI` and `fromAnthropic` can additionally react proactively, before a real 429 happens, by
  reading a provider's own rate limit headers off a successful response. This needs an explicit
  opt-in, since it depends on the underlying client supporting `.withResponse()`:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai, { supportsWithResponse: true }),
    model: 'gpt-4o',
    rateLimit: {
      requestsPerMinute: 500,
      aimd: {
        increaseBy: 10,
        decreaseFactor: 0.5,
        minCapacity: 50,
        maxCapacity: 1000,
        proactiveFloor: 20,
      },
    },
  });
  ```

  With `proactiveFloor` set, the limiter shrinks as soon as a response reports remaining capacity at
  or below that number, rather than waiting for an actual rejection. `fromFetch` gets the same
  proactive path with no opt-in needed (a new `parseRateLimitHint` config option, defaulting to
  OpenAI's header shape), since it already has direct access to the response headers. `fromGemini`
  and `fromBedrock` get reactive-only AIMD: neither provider exposes a remaining-capacity header to
  react to proactively, confirmed against their own current documentation and SDK source, so only
  the real-429 path applies there.

  `TokenBucket.resize()` is new internal plumbing this relies on: a bucket's capacity can now change
  after construction, with its refill rate rescaled proportionally so a shrink doesn't leave the
  bucket refilling at its old, relatively-too-fast rate.

- 4a54b37: Add `tripping` to `CircuitBreakerOptions`, so a circuit can open off a rolling failure ratio
  instead of only a fixed streak of consecutive failures.

  Today, `threshold` counts consecutive failures and opens the circuit once that streak is reached.
  That's a poor fit for a provider whose failures are frequent but not literally back-to-back:
  `tripping` lets a caller open the circuit once a failure ratio is reached over a trailing window
  instead:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    circuitBreaker: {
      cooldownMs: 30_000,
      tripping: { kind: 'rolling', windowMs: 60_000, minCalls: 20, failureRatio: 0.5 },
    },
  });
  ```

  `{ kind: 'consecutive', threshold }` (the default, matching `threshold` on its own) opens after
  that many failures in a row. `{ kind: 'rolling', windowMs, minCalls, failureRatio }` opens once at
  least `minCalls` calls have landed in the trailing `windowMs` and the failure ratio among them
  reaches `failureRatio`. A hand-built `TrippingPolicy` is the escape hatch for anything else, no
  class required, a plain object satisfying the interface works:

  ```ts
  interface TrippingPolicy {
    onSuccess(key: string): void;
    onFailure(key: string): boolean; // true opens the circuit for key
    reset(key: string): void;
    forget?(key: string): void; // optional: called when key's bucket is discarded
  }
  ```

  `key` is the resolved model under `isolateByModel`, or one fixed shared key otherwise. Exactly one
  instance of a policy is ever constructed, so `isolateByModel` isolation comes entirely from `key`:
  a policy that tracks its own state per key gets real per-model isolation automatically, no special
  handling needed, the same way the two built-in policies already do internally. A policy that
  ignores `key` and tracks one flat counter stays intentionally shared across every model, a choice
  the policy makes rather than a limitation of `isolateByModel` itself.

  `onStateChange`, the `circuit_state` event, and the open-circuit error message still report a true
  consecutive-failure count regardless of which policy is configured, since that count is tracked
  independently of whatever a policy uses to decide when to trip.

  Omitted (the default), behavior is unchanged: consecutive-failure tripping against `threshold`.

  `{ kind: 'rolling', ... }`'s `minCalls` and `failureRatio` are now validated at construction:
  `minCalls` must be a non-negative integer, `failureRatio` a finite number in `[0, 1]`, both thrown
  as `RangeError` otherwise, the same way `windowMs` already is. Previously an out-of-range value
  silently produced a degenerate policy (always tripping or never tripping) instead of surfacing the
  mistake. Every value already in a valid range keeps working exactly as before.

  Also reorganizes `circuitBreaker.ts` into clearly labeled sections (options, cooldown backoff,
  tripping policy, bucket state, the `CircuitBreaker` class), with the class's public API methods
  grouped separately from its private helpers. Pure code motion alongside the feature above: no
  additional behavior, type, or export changes.

- 14c4797: Add `eviction` to `InMemoryCacheAdapter`, choosing between `'fifo'` (default) and `'lru'` once
  `maxSize` is exceeded.

  Previously, `InMemoryCacheAdapter` always evicted the oldest inserted entry, regardless of how
  recently it was read. A key that's read constantly but written once still aged out on schedule
  alongside keys nobody had touched since.

  ```ts
  const cache = new InMemoryCacheAdapter(1000, 'lru');
  ```

  `VernLLMOptions.cache` also gains a plain config shorthand, so the built-in adapter no longer
  needs an import or a `new`:

  ```ts
  const llm = new VernLLM({
    client: fromOpenAI(openai),
    model: 'gpt-4o',
    cache: { maxSize: 1000, eviction: 'lru' },
  });
  ```

  Passing a `CacheAdapter` directly still works exactly as before, `cache` accepts either shape and
  resolves structurally. Omitting `cache` entirely, or passing `new InMemoryCacheAdapter()` (no
  second argument), keeps today's exact default: fifo eviction, `maxSize` 1000.

  There's no custom eviction extension point beyond `'fifo'`/`'lru'`. Anything past those two is a
  different cache backend through `CacheAdapter` (a real Redis or Upstash instance, for example),
  not a third in-process algorithm.

  See [Eviction](/docs/core/caching#eviction) for details.

- d11ab7c: Add `getFailureBreakdown` to `VernLLM`, `CircuitBreaker`, and the internal call executor, exposing
  why a circuit's failures are happening rather than just how many.

  Today, a circuit's failure count is a single number: consecutive failures crossing `threshold`.
  That number does not distinguish a run of timeouts from a run of 500s from a run of empty
  responses, all of which count the same way toward opening the circuit. `getFailureBreakdown` reports
  those reasons separately:

  ```ts
  llm.getFailureBreakdown();
  // { server_error: 3, request_timeout: 1 }

  llm.getFailureBreakdown({ index: 1 }); // first fallback target
  llm.getFailureBreakdown({ model: 'gpt-4o' }); // for a target with isolateByModel
  ```

  It takes the same `target: { index?, model? }` shape as `getCircuitState`, returns `undefined` for
  a target with no breaker configured, and `{}` for a bucket that hasn't failed yet. A failure that
  carried no `LLMErrorCode` attributes to `'unknown'`.

  The breakdown is attribution only, it never decides whether the circuit trips, and clears whenever
  the bucket does: on a successful call, a successful half-open trial, or a manual `closeCircuit()`.

  No breaking changes. `CircuitBreaker.recordFailure`'s existing `code` parameter, added in an earlier
  release to carry this data without a signature change, is now actually read.

### Patch Changes

- b0b2249: Fix: a `quota_exceeded` failure no longer counts toward the circuit breaker.

  `LLMError.countsTowardBreaker` is now distinct from `LLMError.retryable`. A usage reservation
  rejection is a caller or account level limit, not a signal that the provider itself is unhealthy,
  so repeated `quota_exceeded` failures no longer push a healthy provider's circuit toward opening,
  even though they're still retried. Every other error type is unaffected.

  `CircuitBreaker.recordFailure` also accepts a new optional fourth argument, the failing error's
  `LLMErrorCode`. It isn't read yet, existing calls are unaffected, and this lands ahead of upcoming
  circuit breaker attribution work.

- 96a1aea: `getBackoffDelay` now uses full jitter instead of equal jitter for retry backoff delays.

  The computed delay is now randomized anywhere between zero and the full exponential value,
  `random() * exp`, instead of `exp / 2 + random() * (exp / 2)`. AWS's own analysis found full
  jitter does less client work and completes retries faster than equal jitter under contention,
  since it spreads retries over a wider window instead of clustering them in the top half of the
  range. See [Exponential Backoff and
  Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/).

  This changes the actual delay values retries wait for, but not the retry logic itself, no
  options or public API changed.

## 2.5.0

### Minor Changes

- 03bb03d: Computed backoff now differs by failure type when no `Retry-After` header is present. A rate-limited (429) response backs off hardest, a server error (500 through 599) backs off somewhat more than the default curve, and every other retryable failure keeps the default curve. `getBackoffDelay` gains two new optional parameters, `rateLimited` and `serverError`, both defaulting to `false`, so any existing caller passing neither keeps today's exact behavior.
- 1356095: `call()` and `cachedCall()` now accept an optional `deadlineMs`, a total time budget for the whole logical call spanning every retry and every fallback target, unlike `timeoutMs` which resets on each attempt. Once `deadlineMs` elapses, the call is aborted with `LLMError('aborted', { code: 'deadline_exceeded' })`, distinguishable from an abort caused by a caller-supplied `signal`. Purely additive: omitting `deadlineMs` leaves existing behavior unchanged.
- d633815: Adds middleware support via a new `middleware` option on `VernLLMOptions`. Each entry can `transform` the outgoing wire request per attempt (patches, not full replacement; `addMessages`/`addTools` append without clobbering another middleware's own additions), `wrap` one whole logical call exactly once regardless of how many retries or fallback targets ran underneath it (with the ability to short-circuit the real call entirely), observe the same events reported on `onEvent` via its own `onEvent`, and gate itself per call via `enabled`. `wrap` and `transform` compose across several middleware in `priority` order, and can coordinate through a typed, collision-proof `ctx.state` (see the new `createStateKey`). A new `createMiddleware` helper adds an `onError` convenience on top of `wrap` for the common "I only care about failures" case. A new `middlewareTimeoutMs` option (default 5000) bounds `transform` and a function `enabled`; values `<= 0` disable the timeout (unbounded). `wrap` itself is intentionally never bounded by it, since it legitimately spans the whole call.

  `MiddlewareContext` is now a discriminated union, `AttemptContext | PreDispatchContext`, tagged by `ctx.stage`. `transform`'s own `ctx` narrows to `AttemptContext` (`requestedProvider`/`requestedModel`/`isFallbackAttempt`/`attempt`, all accurate to the real target for that attempt). `wrap`'s own `ctx` (and `createMiddleware`'s `onError`, built from `wrap` internally) narrows to `PreDispatchContext`, which only carries `primaryProvider`/`primaryModel`: there is no real target yet when `wrap` runs, so the placeholder `isFallbackAttempt`/`attempt` fields from the previous single-shape `MiddlewareContext` are gone rather than silently always reporting `false`/`1`. `enabled` and `onEvent` are called from both stages, so they keep receiving the full `MiddlewareContext` union and narrow on `ctx.stage` when they need a stage-specific field. `dispatchEventToMiddleware` also now catches a rejected async `onEvent`, not just a synchronous throw, logging it the same way instead of leaving an unhandled rejection.

  Purely additive to `VernLLMOptions`/`call()`/`cachedCall()` themselves: `middleware` defaults to an empty array, and no existing option or method changes shape. `MiddlewareContext`'s own shape does change, as described above. The only migration needed is a `wrap`/`onError` implementation that read `ctx.requestedProvider`/`requestedModel`/`isFallbackAttempt`/`attempt` directly, which should switch to `ctx.primaryProvider`/`primaryModel` (or read `result.meta` after `next()` resolves for the real target).

### Patch Changes

- 0b8653d: Retry After parsing now checks millisecond headers (`Retry-After-Ms`, `X-Retry-After-Ms`) some providers send in addition to the standard `Retry-After` header, accepts a decimal seconds value, and treats a negative delta or a past HTTP date as absent instead of clamping it to an immediate 0ms retry.
- 583eac0: Two type-only additions from the CallExecutor refactor plan, no behavior change.

  Added `metaRef()`, a small helper that returns `{}` typed as `{ current?: CallMeta }`, for use as
  `CallParams['meta']`. Saves writing that type out by hand when reading the target that answered
  off `call()`'s `meta` out-parameter. A hand-written `{ current?: CallMeta }` literal still works
  exactly the same.

  Added `LLMRequestShape<T, Tools>`, the request-only fields a call takes, without the
  `reserveUsage`/`refundUsage` hooks from `UsageHooks`. `CallParams<T, Tools>` is now defined as
  `LLMRequestShape<T, Tools> & UsageHooks`, and `CachedCallParams`, `CachedToolCallParams`,
  `CachedConditionalToolCallParams`, `CachedJsonModeDisabledCallParams`,
  `CachedJsonModeEnabledCallParams`, `CachedStreamCallParams`, `CachedStreamToolCallParams`,
  `CachedStreamConditionalToolCallParams`, `CachedStreamJsonModeDisabledCallParams`, and
  `CachedStreamJsonModeEnabledCallParams` are now derived from `LLMRequestShape` directly instead of
  each separately re-deriving `Omit<CallParams<T>, 'reserveUsage' | 'refundUsage'>`. No field on any
  of these types changes shape; `LLMRequestShape` is also exported for anyone who wants the request
  shape on its own.

## 2.4.2

### Patch Changes

- 25677cc: Anthropic and Bedrock now classify `tools` combined with `jsonSchema` on models outside
  `nativeStructuredOutputModels` as `LLMError('invalid_params')` with
  `code: 'unsupported_capability'` and `issues: { capability: 'tools_with_json_schema' }`. The
  existing `defaultFallbackOn` policy can therefore continue to the next target instead of stopping
  on the adapter's local capability restriction.
- f9dbdfe: Fixed two bugs in the Gemini adapter's tool call handling.

  Parallel calls to the same tool in one turn no longer throw a spurious `duplicate_tool_call_id` validation error. The adapter previously built every wire tool call id from the function name alone, so two calls to `get_weather` in the same turn always collided. Gemini 3 and later now populate a native, unique `id` on every `functionCall`, and the adapter uses it when present. On models before Gemini 3 that omit it, an id is synthesized from the function name plus how many times that name has already appeared in the response, so repeated calls to the same tool still get distinct ids.

  `functionResponse.name` sent back to Gemini is now resolved from the assistant turn's own prior tool call, instead of being assumed equal to the wire tool call id. The old assumption only held because ids were always synthesized from the name; it silently sent the wrong function name whenever a native id didn't match the name string.

  No change to `WireToolCall`, `ToolCall`, or any other adapter. Every fix stays inside `adapters/gemini.ts`.

- d8fa998: `buildStreamResult` now bounds its streamed `tool_call_delta` accumulator. `toolCallAcc` accepts at
  most 10,000 distinct tool-call indices, and each entry retains at most 1,000,000 argument
  characters. Both checks run before inserting a new map entry or appending to an existing argument
  string, so a misbehaving provider cannot grow either structure without limit.

  Exceeding either limit throws `LLMError('validation')` through the existing stream failure path.
  The iterator is cleaned up, the stream is aborted, and both `chunks` and `finalResult` observe the
  normalized failure instead of allowing the accumulator to continue consuming provider output.

- 64010df: `ToolCall.arguments` is now typed per tool instead of `unknown`, when TypeScript can see the exact tools passed to `call()`/`cachedCall()`.

  `ToolDefinition` is generic over the tool's `name` and its `argumentsSchema`'s inferred argument type. A new `defineTool()` helper preserves a tool's literal `name` (without requiring `as const`), which is what lets a `ToolCall` be matched back to the tool that produced it:

  ```ts
  import { z } from 'zod';
  import { defineTool } from 'vern-llm';

  const weatherTool = defineTool({
    name: 'get_weather',
    description: 'Gets the current weather for a city',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
    argumentsSchema: z.object({ city: z.string() }),
  });

  const result = await llm.call({
    userContent: 'What is the weather?',
    tools: [weatherTool],
  });

  if (result.type === 'tool_calls') {
    const call = result.toolCalls[0];
    call.arguments.city; // typed as string, no cast or re-parse needed
  }
  ```

  With more than one tool in the array, `arguments` is a discriminated union keyed by `name`; narrowing on `call.name` (`if (call.name === 'get_weather')` or a `switch`) is required before accessing a tool-specific field, the same way `isToolCallResult()` narrows `call()`'s own result union today.

  This only applies when TypeScript can see the exact tools at the `call()`/`cachedCall()` call site. A plain `const tools = [weatherTool, cancelOrder]` variable (assigned once, not conditionally, without its own type annotation) still narrows correctly when passed through, same as an inline array literal. Conditional tools (`tools: someCondition ? [weatherTool] : undefined`) also narrow correctly: `isToolCallResult()` is now generic and infers `Tools` from the result automatically in this case, no type argument needed. `arguments` falls back to `unknown` in three cases, all variations on TypeScript no longer having the literal tool objects to work with: the `tools` variable itself is explicitly annotated (`const tools: ToolDefinition[] = [...]`), the params object carries an explicit `: CallParams<T>` annotation, or `T` is pinned explicitly (`call<string>(...)`) alongside a literal `tools` array, TypeScript's own generic inference rules suppress inference for every subsequent type parameter once any leading one is explicit, not something specific to this library. Pass `Tools` explicitly to `isToolCallResult<typeof tools>()` (for the first two cases) or to `call<T, Tools>()`/`cachedCall<T, Tools>()` (for the third), or route through `defineCallParams()` instead of a `:` annotation, to recover typing in each case. Nothing about runtime behavior changes: validation, parsing, and error handling for tool arguments are unaffected.

- a14dd2a: Improve TypeScript inference for calls that combine `jsonMode: false` with conditional `tools`.
  `call()` and `cachedCall()`, with or without `stream: true`, now infer string content for the
  non-tool result without requiring an explicit response type, while preserving the wrapped content
  and tool-call result union when tools are present.

  The conditional string-tool parameter shapes are exposed as named helper types for reuse:
  `ConditionalStringToolCallParams`, `CachedConditionalStringToolCallParams`,
  `StreamConditionalStringToolCallParams`, and `CachedStreamConditionalStringToolCallParams`.

## 2.4.1

### Patch Changes

- dee6dbc: Fix the published bundle shipping unminified: `tsdown.config.ts` was missing `minify: true`, so the package shipped full source with comments instead of a minified build (~206 kB / ~59 kB gzipped instead of the intended ~72 kB / ~21 kB gzipped).

  While fixing this, also enabled `publint` and `unused` checks in the build and resolved what they found:

  - Fixed `exports["."].types` to resolve correctly under both `import` and `require` conditions (previously CJS consumers using `require()` with TypeScript could get the wrong types).
  - Added `"sideEffects": false` so bundlers can tree-shake the package.
  - Fixed `repository.url` to a full git URL.
  - Pinned `unplugin-unused` to `^0.4.4` to match the peer range `tsdown@0.9.9` actually requires.

  No public API changes.

## 2.4.0

### Minor Changes

- 411164c: A round of fixes and additions from a hands-on DX report exercising every built-in adapter
  end-to-end. One real build-level bug, one error-message improvement, and one new capability
  (with matching pre-flight validation) that came directly out of hitting these while wiring up a
  real multi-provider example app.

  **Fixed:** `fromBedrock`'s raw-AWS-SDK-client path threw `TypeError: ConverseCommand is not a constructor` (or the same for `ConverseStreamCommand`) on every call. The published build was
  bundling `@aws-sdk/client-bedrock-runtime` into a local chunk instead of leaving the dynamic
  `import('@aws-sdk/client-bedrock-runtime')` in `wrapAwsSendClient` as a genuine runtime import
  resolved from the consumer's own `node_modules`. The bundler's CJS interop for that inlined chunk
  only produced a `default` export, not real named exports, so destructuring
  `ConverseCommand`/`ConverseStreamCommand` off the resolved module returned `undefined` for both.
  `@aws-sdk/client-bedrock-runtime` (and every other provider SDK package, defensively, even though
  none of the others are currently dynamically imported) is now marked `external` in the build
  config, so it's never bundled. This also restores the documented zero-runtime-dependency
  guarantee for this path: the AWS SDK was being silently embedded (~937KB) into every install
  regardless of whether this path was ever used.

  **Improved:** `LLMError.message` for provider API errors (`type: 'api'`) now includes the provider's own error description instead of always being the generic `"LLM request failed"`.
  `describeError()` already existed internally and correctly extracted a provider's error body (it
  was previously only used for `debug: true` logging); that detail is now folded into the thrown
  error's own `.message` unconditionally. When a provider genuinely returns no error detail at all
  (a non-2xx response with an empty body, which some providers do for certain field-validation
  failures, e.g. sending `reasoning_effort` to a model that doesn't support it), the message now
  says so explicitly and points at the likely cause, instead of falling back to the same
  uninformative string every other API error got:

  ```text
  LLM request failed with status 400 and no error detail from the provider. This usually means a
  field or value in the request isn't supported by the specific model (for example, a
  reasoning/thinking parameter the model doesn't accept), rather than a transport or auth problem.
  ```

  `status`, `code`, `cause`, and every other field on `LLMError` are unchanged, this only affects
  `.message` on `type: 'api'` errors. If you were matching on the exact previous message, match on
  `.type === 'api'` and `.status` instead, both unaffected and always the more precise way to
  branch on this.

  **Added:** `budgetTokens`/`reasoningEffort` now accept `null` to explicitly skip an
  instance-level `defaultBudgetTokens`/`defaultReasoningEffort` for one call, mirroring the
  existing `temperature: number | null` pattern. Previously there was no way to say "not for this
  call" once an instance default was set, only `undefined` (defer to the instance default) or a
  real value (override it).

  **Added:** Anthropic (and Claude models on Bedrock) now pre-validate `budgetTokens`/
  `reasoningEffort` combined with a forced `toolChoice`. Anthropic rejects `thinking` (manual or
  adaptive) alongside a `tool_choice` that forces tool use, a forced single tool or `'required'`,
  with a 400: `"Thinking may not be enabled when tool_choice forces tool use."` This is now caught
  locally and thrown as `LLMError('invalid_params')` before any request is sent, the same treatment
  `budgetTokens >= maxTokens` already got. This also covers the implicit case where `jsonSchema`
  silently forces a single synthetic tool call to emulate structured output on a model without
  native support, even with no `toolChoice` of the caller's own set.

  The last two land together because the second directly motivated the first: an instance-wide
  `defaultBudgetTokens` used to make every forced-tool-choice call on that instance fail, with no
  way to opt just that one call out short of dropping the instance default entirely.

  ```ts title="null-override-and-forced-tool-choice.ts"
  const llm = new VernLLM({
    client: fromAnthropic(anthropic),
    model: 'claude-sonnet-4-6',
    defaultBudgetTokens: 1024, // reasoning on by default
  });

  // Throws LLMError('invalid_params') before any request is sent: forced
  // toolChoice + budgetTokens (from the instance default) is a real
  // Anthropic-side conflict.
  await llm.call({
    userContent: 'summarize',
    tools: [summarizeTool],
    toolChoice: { name: 'summarize' },
  });

  // Fixed: explicitly opt this one call out of the instance-level reasoning
  // default instead of dropping it for every call.
  await llm.call({
    userContent: 'summarize',
    tools: [summarizeTool],
    toolChoice: { name: 'summarize' },
    budgetTokens: null,
  });
  ```

- c203fb2: `response_format: { type: 'json_object' }` is no longer emulated on `fromAnthropic`/`fromBedrock`
  via an unenforced system-prompt instruction ("Respond with valid JSON only, no prose or markdown
  fences."). Neither provider has a request field that mechanically guarantees JSON output for this
  mode. That instruction was a weaker guarantee than the type implied: the model could still ignore
  it, wrap output in prose, or add a markdown fence. This was also the one place in the codebase
  where an unsupported provider feature was silently degraded instead of failing loudly, unlike
  every other cross-provider gap (e.g. `jsonSchema` + `tools` on an unsupported model already throws
  instead of degrading).

  Both `LLMClient` implementations now report this via a new `supportsJsonObjectMode?: boolean`
  field (defaults to `true` when omitted; every OpenAI-compatible client and `fromGemini` are
  unaffected, since both map `json_object` to a real API field). `fromAnthropic` and `fromBedrock`
  set it to `false`, and `RequestBuilder`'s behavior branches on it:

  - **An explicit `jsonMode: true`** (or `VernLLM.call({ jsonSchema })` isn't set and you asked for
    JSON directly) on a client with `supportsJsonObjectMode: false` now throws
    `LLMError('invalid_params')` before the request is ever sent, naming the client and pointing at
    `jsonSchema` as the real alternative.
  - **The _default_, unset `jsonMode`, with no `schema` to validate against**, the common case of a
    plain `llm.call({ userContent })`, is silently downgraded to plain text instead of throwing.
    This keeps a bare `llm.call({ userContent })` working exactly as before on Anthropic/Bedrock, for
    callers who never actually wanted JSON and were just getting the library's default.
  - **`schema` without `jsonSchema`** always requires real JSON output to validate against, so it
    always throws `LLMError('invalid_params')` on `supportsJsonObjectMode: false` clients, naming
    the real cause, whether `jsonMode` was set explicitly or left at its default. An implicit request
    for JSON (via `schema`) is deliberately not silently downgraded the way a schema-less call is:
    doing so would skip validation entirely while reporting success.
  - **`jsonSchema`** is unaffected either way: it was never routed through `json_object`, and maps
    to a real API-level constraint on both providers (native structured output or a forced single
    tool call).

  If you were relying on `jsonMode: true` (explicitly or by default) to get JSON-shaped text on
  Anthropic/Bedrock without a `jsonSchema`, switch to `jsonSchema`. It's a strictly stronger
  guarantee anyway.

- 6d0bcdb: `fromBedrock` now accepts a raw AWS SDK v3 client directly. It takes either a hand-written
  `BedrockConverseClient` (`.converse()`/`.converseStream()`) or a real `BedrockRuntimeClient`
  (anything with `.send()`), and detects which one it got. No wrapper is required for the latter:

  ```ts
  import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
  import { VernLLM, fromBedrock } from 'vern-llm';

  const client = new BedrockRuntimeClient({ region: 'us-east-1' });

  const llm = new VernLLM({
    client: fromBedrock(client),
    model: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
  });
  ```

  `vern-llm` still has zero runtime dependencies. `@aws-sdk/client-bedrock-runtime` is not a
  dependency, not even a peer dependency. A raw AWS client pulls in
  `ConverseCommand`/`ConverseStreamCommand` with a dynamic `import()` on the first real request, not
  when `fromBedrock` is called. A missing install throws a clear `LLMError` naming what's missing.

  Also fixed two typing gaps between AWS's generated types and `BedrockConverseClient`, previously
  bridged with a plain `as` assertion:

  - AWS types `ConverseStreamCommandOutput.stream` as optional. `BedrockConverseClient`'s own
    `converseStream` always returns `{ stream: AsyncIterable<...> }`. A response missing `stream`
    now throws a clear `LLMError('api')` instead of crashing the internal `for await` loop.
  - AWS's real streaming event union includes a generated `$unknown` member VernLLM doesn't model.
    Every event is now narrowed through an explicit check first. Anything unmodeled, including
    `$unknown`, is dropped rather than forwarded.

  `fromBedrock(converseClient)` with a hand-written `BedrockConverseClient` is unaffected. It's
  still the zero-dependency option for a different AWS SDK generation or a hand-rolled HTTP client.

- 4756645: `call()` and `cachedCall()` return better types for JSON mode.

  Before, `jsonMode: false` still typed the result as `unknown`, even though the runtime value was always a `string`:

  ```ts
  const response = await llm.call({
    userContent: 'Hello',
    jsonMode: false,
  });
  // response: unknown, but really a string
  ```

  Now the return type matches the requested mode:

  ```ts
  const response = await llm.call({
    userContent: 'Hello',
    jsonMode: false,
  });
  // response: string

  const parsed = await llm.call({
    userContent: 'Hello',
    jsonMode: true,
  });
  // parsed: JsonValue
  ```

  `JsonValue` is a new exported type for any valid JSON shape:

  ```ts
  type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
  ```

  A call site that also sets `schema` still gets `T` inferred from the schema, exactly as before. This overload change only affects calls that don't use `schema`. Streaming calls (`stream: true`) get the same treatment: `finalResult` now resolves to `string`/`JsonValue` instead of `unknown` for the same two `jsonMode` cases, for both `call()` and `cachedCall()`.

  `ConversationTurn` assistant `content` now also accepts a parsed `JsonValue`, so a `jsonMode: true` result can be pushed straight into `history` without stringifying it yourself:

  ```ts
  import type { ConversationTurn } from 'vern-llm';

  const history: ConversationTurn[] = [];

  const parsed = await llm.call({
    userContent: 'Give me a JSON summary.',
    jsonMode: true,
  });

  history.push(
    { role: 'user', content: 'Give me a JSON summary.' },
    { role: 'assistant', content: parsed },
  );
  ```

  VernLLM's request construction `JSON.stringify`s non-string assistant `content` before it's sent as part of the wire request, so no manual stringifying is needed on the caller's side.

- b3a5de4: Added `budgetTokens` on `CallParams`, a numeric reasoning budget alongside the existing
  `reasoningEffort` tier string.

  Each adapter reads its own native field first. Anthropic and Gemini use `budgetTokens` directly.
  OpenAI compatible clients use `reasoningEffort` directly. Bedrock forwards a budget only for Claude
  models. When only the other field is set, it is converted through a shared table, documented in
  `adapters/internal/reasoningBudget.utils.ts`.

  Also added `reasoningTokens` on `TokenUsage`, a subset of `completionTokens`, populated whenever
  the provider reports a separate figure for internal reasoning. Undefined for Bedrock today, since
  Converse only returns that figure if the request explicitly asks for it, a separate feature outside
  this change.

  Added `defaultReasoningEffort` and `defaultBudgetTokens` on `VernLLMOptions` and `FallbackTarget`,
  matching the existing `defaultTemperature` pattern. Resolution order is per call value, then the
  fallback target's own default, then the instance default.

  Added `reasoningEffortTokens` as an option on `fromAnthropic`, `fromGemini`,
  `fromOpenAICompatible`, and `fromBedrock`, letting the conversion table itself be overridden per
  adapter instance. Only the tiers listed are changed, any tier left out keeps the built in default.

  Neither field is required. Existing calls and instances that set nothing here are unaffected.

  See the `budgetTokens` row in the
  [Call Params reference](https://vernllm.dev/docs/API-reference/call-params) for full per
  provider behavior.

- d420f6f: `fromGemini` now accepts the whole `@google/genai` client, not just `ai.models`, and unwraps
  `.models` internally:

  ```ts
  import { GoogleGenAI } from '@google/genai';
  import { VernLLM, fromGemini } from 'vern-llm';

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

  const llm = new VernLLM({
    client: fromGemini(ai),
    model: 'gemini-2.5-flash',
  });
  ```

  `fromGemini(ai.models)` still works exactly as before. `GeminiClient` now models both shapes
  itself, via an optional self-referencing `models?: GeminiClient` field, so there's nothing new to
  import: passing `ai` directly, or `ai.models`, both type-check against the real `GoogleGenAI`
  client with no `as GeminiClient`/`as unknown as` cast required anywhere. Previously, `GeminiClient`
  diverged from the real SDK's generated types on `model` (optional here vs. required there),
  `functionCall.args`/`functionResponse.response` (`unknown` here vs. `Record<string, unknown>`
  there), and `toolConfig.functionCallingConfig.mode` (a plain string union here vs. a real string
  enum there, which TypeScript never treats as structurally compatible); all three are now aligned.

  **Behavior change:** `parseToolResult` (used for `role: 'tool'` messages) now always produces an
  object for Gemini's `functionResponse.response`, matching the real SDK's
  `Record<string, unknown>` requirement there. A tool result whose `content` parses to something
  other than a plain JSON object, a bare string, number, array, or unparseable text, is now wrapped
  under an `output` key (e.g. `content: '"sunny"'` sends `{ output: 'sunny' }` instead of the bare
  string `'sunny'`). Tool results that are already JSON objects are unaffected.

  `fromGemini` now throws `LLMError('invalid_params')` immediately if the client it's given, and its
  `.models` if present, has no `generateContent` (or `generateContentStream`, for `stream: true`
  calls) that's actually a function, instead of deferring to a confusing native `TypeError` on the
  first real call.

- adca7fb: Every recorded `RetryAttempt` now also carries `request`, a snapshot of what was actually sent for
  that attempt, sitting next to the existing `error` snapshot of what came back:

  ```ts
  try {
    await llm.call({ userContent: 'Hello' });
  } catch (err) {
    if (isLLMError(err)) {
      for (const attempt of err.attempts ?? []) {
        console.log(attempt.error.message, attempt.request?.body);
      }
    }
  }
  ```

  `request` is an `LLMRequestSnapshot`:

  ```ts
  interface LLMRequestSnapshot {
    provider: string;
    model: string;
    body: unknown;
    headers?: Record<string, string>;
    startedAt: number;
  }
  ```

  Auth headers (`Authorization`, `x-api-key`, `x-goog-api-key`, `api-key`) are always stripped
  before the snapshot is built, case insensitively, so they never end up in `headers`.

  `request` is optional and additive. It is `undefined` on attempts recorded before this field
  existed, and `FallbackAttempt` picks it up for free since it already extends `RetryAttempt`. No
  existing field, method, or constructor option changes shape.

### Patch Changes

- 40212b7: `call()`/`cachedCall()` (including their `stream: true` variants) no longer silently mistype a
  `tool_calls` result as plain content when `tools` is set conditionally:

  ```ts
  const tools = condition ? [myTool] : undefined;

  const result = await llm.call({ userContent, tools });
  // Before: typed `unknown` (or whatever T you asked for), even though the
  // runtime value could genuinely be a `tool_calls` result once `tools` was
  // actually an array at call time.
  // Now:    typed `T | CallWithToolsResult<T>`, so `isToolCallResult(result)`
  // is required (and correctly enforced) before treating it as plain content.
  ```

  The runtime behavior was already correct: `call()` has always returned a real
  `CallWithToolsResult<T>` whenever the model was actually offered tools, regardless of whether
  `tools` was a literal array or a variable. Only the _type_ was wrong, `tools: ToolDefinition[] |
undefined` matched neither the tools-enabled nor the tools-disabled overload, so TypeScript fell
  through to the final generic overload and typed the result as plain `T`.

  This adds a `ConditionalToolCallParams<T>` overload (and cached/streaming counterparts
  `CachedConditionalToolCallParams<T>`, `CachedStreamConditionalToolCallParams<T>`) that catches this
  shape and returns the honest union instead. It's picked up automatically; no code changes are
  needed to benefit from it, as long as `tools`'s narrower type reaches `call()` intact (an inline
  literal, or a variable that hasn't been widened by an explicit `: CallParams<T>` annotation, see
  below). Call sites using a literal `tools: [...]` array are unaffected and keep inferring
  `CallWithToolsResult<T>` directly, same as before. Call sites that omit `tools` entirely are also
  unaffected, since tools genuinely cannot have run there.

  **New exports: `defineCallParams()` / `defineCachedCallParams()`.** A `: CallParams<T>` variable
  annotation widens `tools` away before it ever reaches `call()`, no overload fix can recover from
  that (it's how TypeScript's type annotations work, not a gap in this library). These two are
  identity functions, return exactly what you pass them, for building a `call()`/`cachedCall()`
  params object in a named, reusable variable without hitting that trap:

  ```ts
  import { defineCallParams } from 'vern-llm';

  const params = defineCallParams({
    userContent: 'What is the weather?',
    tools: someCondition ? [weatherTool] : undefined,
  });

  const result = await llm.call<string>(params);
  // result: string | CallWithToolsResult<string> (defaults to unknown if T
  // isn't pinned via call<T>() or schema)
  ```

  They work by giving `P` (the whole params object) a single, plain generic parameter, no `const`
  type parameter needed. TypeScript 5.0's `const` type parameters would also solve this, but they'd
  silently raise this package's effective minimum TypeScript version (this package declares none
  today, and the whole package's `.d.ts` would fail to parse on TypeScript `<5.0`, not just these two
  functions), and turned out to be unnecessary here anyway: `tools: someCondition ? [tool] :
undefined`'s type is already the union the ternary computes, not a literal that needs `const` to
  avoid being widened. `T` isn't a parameter of `defineCallParams()` itself; pin it the normal way,
  via `llm.call<T>(params)`, exactly as you would with an inline object. `satisfies CallParams<T>`
  remains a valid, import-free alternative to `defineCallParams()` for the same purpose.

  `isToolCallResult()` was already the documented way to narrow a dynamically-typed result; this
  change makes TypeScript require that check for the conditional-tools case instead of only
  recommending it in a doc comment.

## 2.3.0

### Minor Changes

- a441b47: `LLMError` now defines `toJSON()`, controlling what `JSON.stringify(err)` produces:
  `name`, `message`, `type`, `status`, `issues`, `retryAfterMs`, `code`, `retryable`, `attempts`.
  `LLMErrorSnapshot` (the shape of `RetryAttempt.error`, also what `toSnapshot()` returns) carries
  the same fields except `name`: `message`, `type`, `status`, `issues`, `retryAfterMs`, `code`,
  `retryable`, `attempts`.

  `cause` is left out of both, deliberately. `cause` is `unknown` and never validated by VernLLM, so
  it is the one field on `LLMError` that is not guaranteed safe to hand to `JSON.stringify`: some
  SDKs throw errors with circular internal references, which `JSON.stringify` cannot serialize.
  `err.cause` on the live, just-caught error is unaffected and still holds the exact original value.
  That is where `cause` is meant to be read, on the spot, not folded into serialization or carried
  inside retry history.

  `message` and `retryable` are included even though a plain property walk would miss both:
  `message` is non-enumerable on `Error`, and `retryable` is a getter, not an own property.

  `issues` is included, but not unconditionally. For a schema validation failure, `issues` is a
  caller supplied `SchemaLike` validator's own `error: unknown`, not controlled by VernLLM and not
  guaranteed circular free. A circular `issues` value is replaced with an explicit marker string in
  the serialized output, rather than dropped silently or left to throw. `err.issues` on the live
  error is unaffected. This check runs recursively through every nested `attempts` entry's own
  `issues` too, not just the top level `issues`, since `attempts` is itself a public constructor
  option a caller can hand build, and a previously safe `issues` reference on a snapshot can be
  mutated into a circular one later.

- 7af6ecd: Reworked the `LLMError` taxonomy so `type` stays a small, closed set a caller can exhaustively `switch` over, while `code` carries the specific reason underneath it. This is a breaking change to several already-shipped `type`/`code` values, accepted on minor since `vern-llm` is still in beta:

  - Tool contract failures (`unknown_tool`, `duplicate_tool_call_id`, `tool_choice_none_violated`, and the previously uncoded "provider returned `tool_calls` with no `tools` sent" case, now `code: 'unexpected_tool_calls'`) move from `type: 'api'` to `type: 'validation'`. They're a provider contract violation, not an HTTP failure.
  - A new `type: 'invalid_params'` splits off from `type: 'validation'` for every check that's deterministic on the caller's own input and never touches the network: the `requestBuilder.ts` checks (empty/duplicate tools, `toolChoice` issues, schema/`jsonMode` conflicts, history ordering), the `cachedCall` `reserveUsage`/`refundUsage` guard, `imageFormat.ts`'s mimeType check, and "no provider targets configured." A new `code: 'unsupported_capability'` covers the one pattern repeated across adapters: `stream: true` against a client with no streaming method, a model outside `toolUseSupportedModels`, or `toolChoice: 'none'` against a provider with no equivalent.
  - Local rate-limit rejections move from `type: 'quota_exceeded'`, `code: 'local_rate_limit'` to `type: 'rate_limited'`, split into three specific codes: `rate_limit_queue_full`, `rate_limit_queue_timeout`, and `rate_limit_capacity_exceeded`. The old single code couldn't tell a caller whether waiting and retrying later was worth attempting; `rate_limit_capacity_exceeded` never will, the other two usually will once load drops. `type: 'quota_exceeded'` now means only what it originally described: a `reserveUsage` hook rejecting the call.
  - `code: 'invalid_credentials'` is replaced by `authentication` (401) and `authorization` (403), so a caller can tell a missing key apart from a key that lacks access without VernLLM inventing a new `type` for every HTTP status. New codes `not_found` (404), `payload_too_large` (413), `server_error` (5xx), and `empty_response` round out the HTTP-status-derived set.
  - A new `type: 'network'` with `code: 'connection_failed'` separates transport-level failures (DNS, connection refused, connection reset) from the catch-all `type: 'unknown'`.
  - `FallbackExhaustedError.type` is now always `'fallback_exhausted'`, its own identity, instead of inheriting the last attempted target's `type`. `status` and `retryAfterMs` still inherit from the last attempt.

  Added `LLMError.retryable`, computed purely from `type`/`code`, independent of any specific call's `nonRetryableStatus` list or its signal's abort state. `FallbackExhaustedError` overrides it to defer to the last attempted target's own `retryable`, since `type: 'fallback_exhausted'` alone carries no retry signal.

  `LLMError`'s constructor collapses everything after `type` into one optional object: `new LLMError(message, type, { status, code, issues, cause, retryAfterMs })`. Previously these were five more positional parameters, so a throw site that only needed `code` still had to write four `undefined`s to reach it. This breaks any `new LLMError(...)` call site outside the package itself, including a custom `LLMClient` adapter or a subclass calling `super()` positionally. The break is narrower than it sounds, since callers normally only catch `LLMError`, not construct it, but worth naming directly: the last time this constructor grew, the explicit goal was that every existing call site would keep compiling unchanged, and this change knowingly reverses that.

  Removed the deprecated `toolIssues` getter/setter on `LLMError`. `issues` is now the only place tool contract problems (or a schema validator's error object) are carried; read `error.issues` instead of `error.toolIssues`.

  `LLMError.retryable` now also returns `false` for `type: 'aborted'`, matching the taxonomy's own type table (previously an aborted error would report `retryable: true`, which contradicted intentional-cancellation semantics). `CallExecutor`'s internal retry/circuit-breaker accounting is unaffected, since an aborted signal was already checked separately before either ever consulted `retryable`.

  `issues` gained real types instead of being blanket `unknown`. `LLMErrorIssuesByCode` maps every code that carries structured data to its exact shape, and a new `hasIssues(err, code)` type guard narrows `err.issues` off that same `code` with no manual cast:

  ```ts
  if (isLLMError(err) && hasIssues(err, 'duplicate_tool_names')) {
    console.log(err.issues.names); // string[], fully typed
  }
  ```

  Five new codes back this: `duplicate_tool_names` and `unknown_tool_choice` (both `requestBuilder.ts` checks that previously threw uncoded), and `duplicate_tool_result_ids`/`unknown_tool_result_ids`/`missing_tool_results` (the three `history` "tool" turn checks, also previously uncoded). All five, plus the existing `unsupported_capability`, now carry a typed `issues` payload built from the same list the `message` already string-joins, rather than making a caller re-parse it out of prose. `unknown_tool`/`duplicate_tool_call_id` (`ToolIssue[]`) are unchanged, just added to the same lookup table. Every other `invalid_params` check stays uncoded and without `issues`, since it's a single deterministic fact the `message` already states in full. Schema-validation failures (`type: 'validation'`, no `code`) are the one deliberate exception left as `unknown`: that payload is the caller's own Zod-compatible validator's error object, a shape VernLLM can't know in advance.

- 532ebf4: LLMError now carries an optional attempts array, one entry per attempt made against the current target before the error was thrown, each with that attempt's index and a snapshot of that attempt's error. Absent when nothing was retried.

  Added RetryAttempt, the shape of each entry, and LLMErrorSnapshot, the shape of `RetryAttempt.error`: an inert, point-in-time copy of an LLMError's fields (message, type, code, status, issues, retryAfterMs, cause, retryable), produced by the new `LLMError.toSnapshot()`. A recorded attempt is a record, not a live, throwable error, so `RetryAttempt.error` is a snapshot rather than an `LLMError` itself; this also keeps `RetryAttempt` from being self-referential through `LLMError.attempts`. FallbackAttempt now extends RetryAttempt instead of declaring its own index and error fields, so FallbackExhaustedError.attempts keeps its existing shape unchanged, provider and model alongside the inherited index and error.

  Added isFallbackExhaustedError, a guard function for narrowing a caught error to FallbackExhaustedError without a manual instanceof check.

- 53ec728: Added manual circuit-breaker control: `VernLLM.openCircuit(target?)` and `VernLLM.closeCircuit(target?)` let a caller force a target's breaker open or closed (e.g. to pull a provider out of rotation ahead of known maintenance, or to skip the cooldown once a provider is confirmed healthy again), without waiting for real traffic to trip it. Both take an optional `{ index?, model? }`, defaulting to the primary target's shared circuit.

  `getCircuitState` now takes the same `{ index?, model? }` shape instead of a bare `model` string, so it can address fallback targets too, not just the primary. This is a breaking change to an already-shipped signature: `llm.getCircuitState('gpt-4o')` becomes `llm.getCircuitState({ model: 'gpt-4o' })`. Being accepted on minor since `vern-llm` is still in beta and `getCircuitState` was itself a fairly recent addition.

  An out-of-range `index` on `getCircuitState`/`openCircuit`/`closeCircuit` now throws `RangeError`, so it stays distinguishable from a real target that simply has no breaker configured (which still returns/no-ops normally). Passing `model` to a target whose breaker doesn't have `circuitBreaker.isolateByModel` on now logs a warning instead of silently doing nothing, since the shared-bucket state or action is used regardless.

  When `model` is omitted on `getCircuitState`/`openCircuit`/`closeCircuit`/`getCircuitStates`, it now defaults to that target's own configured model instead of the unlabeled bucket, matching the bucket real call failures/successes are recorded under for a target with `isolateByModel` on. An explicit `model` argument is unaffected.

  `getCircuitStates()` entries now include `isolateByModel`, so a caller sweeping `model` across a fallback chain with mixed per-target configs can tell which entries actually honored it.

### Patch Changes

- af02955: The internal logger is now wrapped so a throwing custom logger can no longer break the call it was logging about. If a user-supplied logger.debug, logger.warn, or logger.error throws, the error is caught and dropped, and the original operation still completes normally.
- b56c35b: Cache adapter failures now go through logger.warn instead of being invisible. A get failure is treated as a miss and falls through to a real provider call. A set failure happens after the result is already computed and is still swallowed, just now logged. A delete failure used to propagate as a thrown error; it is now caught and logged instead.

## 2.2.0

### Minor Changes

- d1f7d17: Added a `call()` overload for `toolChoice: 'none'`, narrowing the return type to `ContentResult<T>`
  instead of the full `CallWithToolsResult<T>` union, since the model is structurally barred from
  returning a `tool_calls` result in that case. This can change the inferred return type at existing
  call sites that already pass `tools` with `toolChoice: 'none'`: code that defensively checked
  `isToolCallResult(result)` or accessed `result.toolCalls` there will now see a type error, since
  `toolCalls` isn't a field on `ContentResult<T>`.

  The `ContentResult<T>` guarantee is now also enforced at runtime: if a provider (or a custom
  adapter) returns `tool_calls` anyway despite `toolChoice: 'none'`, `call()` throws
  `LLMError('api')` instead of silently returning a `{ type: 'tool_calls', ... }` result that would
  contradict the narrowed type.

  Also tightened `cachedCall`: `reserveUsage`/`refundUsage` no longer type-check inside the nested
  `call` object on `CachedCallParams`/`CachedToolCallParams`/`CachedStreamCallParams`/
  `CachedStreamToolCallParams`, they belong at the top level alongside `cacheKey`/`ttl`. A caller that
  bypasses the type system and sets them inside `call` anyway now gets `LLMError('validation')`
  instead of a runtime warning and silent no-op.

### Patch Changes

- ad44612: Removed GitHub model and klusterAI from openAI compatible aliases and tests since they are deprecated.
- 49b7fbf: Fixed two bugs found during a code review pass:

  `FallbackExhaustedError` now inherits `retryAfterMs` from the last failed target's error, matching
  the `type`/`status`/`cause` it already inherited. Previously `retryAfterMs` was hardcoded to
  `undefined`, so a caller following the documented pattern of reading `err.retryAfterMs` on an
  `'api'`-typed error would silently lose the provider's actual Retry-After value in the one case
  where every target, including the last, failed with a rate limit.

  `RateLimiter`'s internal `TokenBucket` no longer loses already-refilled capacity when the system
  clock moves backward (NTP correction, VM migration, etc.). A negative elapsed time between refills
  was previously multiplied straight into the bucket's `available` count, silently discarding real
  capacity and rate-limiting harder than configured until the bucket caught back up. Elapsed time
  below zero is now treated as no time having passed, rather than negative time.

  Also removed a dead-code `maxQueueSize` check in `RateLimiter.acquire`'s fast path (the queue is
  always empty there, so the check could never fire); no behavior change.

## 2.1.1

### Patch Changes

- 09c330b: Added `fromOpenAI`, an alias of `fromOpenAICompatible` for OpenAI clients. The
  existing `fromOpenAICompatible` adapter supports providers such as Groq and Mistral.

  Passing a raw `new OpenAI(...)` instance directly as `client` structurally satisfies `LLMClient`
  for basic non-streaming, text-only calls, but silently misses two things that only live in the
  adapter layer: `ContentBlock[]` multimodal translation to OpenAI's `image_url` format, and
  `createStream` wiring for `stream: true` (the raw SDK has no `createStream` method). Newer `openai`
  SDK majors (v7+) also widened `ChatCompletionContentPart` in ways that can make an unwrapped client
  fail to typecheck against `LLMClient` altogether, independent of any VernLLM version, since `openai`
  is not a peer dependency here.

  `fromOpenAI(client)` is a plain alias for `fromOpenAICompatible(client)`, no behavior change beyond
  the name. Existing code passing a raw client is unaffected; `fromOpenAI` is the recommended path
  going forward. See [Migration Notes](https://vernllm.dev/docs/migration-notes) for details.

## 2.1.0

### Minor Changes

- 8014818: Added observability events, provider labeling, and fixed a tool-contract retry defect.

  `VernLLMOptions.onEvent` reports `'retry'` and `'circuit_state'` events as they happen. Fire-and-forget, mirroring the existing `onUsage` pattern exactly: a throwing handler is caught and logged, its return value is never read, and it can only ever change what gets reported, never what the call does.

  `VernLLMOptions.name` (default `'primary'`) labels a `VernLLM` instance. It's threaded into `TokenUsage.provider` and every emitted event, so a shared `onEvent`/`onUsage` handler can tell multiple instances apart. This also lays the groundwork for multi-target fallback in a future release.

  `CircuitBreaker` was refactored so every state mutation routes through a single `transition()` method, guaranteeing `onStateChange` (and now `onEvent`'s `'circuit_state'`) fires exactly once per real transition, never on a no-op like open to open. `assertClosed`/`recordSuccess`/`recordFailure` now accept an optional `model` param, reported on the transition it triggers; the breaker's failure counting is unchanged, still shared-fate across models by default, so this only affects what's reported, not when the circuit opens or closes.

  Both the `'retry'`/`'circuit_state'` events and the breaker's `assertClosed` gate now use the model actually resolved for that call (honoring a per-call `model` override) instead of always the instance default.

  Fixed `validateToolCallArguments`: an unknown tool name or a duplicate tool-call id was previously classified `type: 'api'` with no distinguishing code, which meant `shouldRetry` treated it as retryable, burning the whole retry budget on a request that was guaranteed to fail identically every time (the wire request doesn't change between attempts). These failures now carry `code: 'unknown_tool'` or `code: 'duplicate_tool_call_id'` (still `type: 'api'`, so no existing type check breaks) and are excluded from retry. Every such issue in a response is now aggregated into one error's `toolIssues: ToolIssue[]`, instead of throwing on the first and hiding the rest. Schema-validation failures are unchanged: still a separate pass, still `type: 'validation'`, still first-failure-only.

  `LLMError` gains two new optional, additive fields: `code: LLMErrorCode` and `toolIssues?: ToolIssue[]`. Both are appended as the last positional constructor params, so every existing `new LLMError(...)` call site keeps compiling unchanged.

- 11c83db: Added `VernLLMOptions.redact`, applied to model output before it reaches the debug logger.

  `debug: true` logs up to 800 characters of raw model output on success, and the provider's original error on failure, including a stream-open failure. Until now there was no way to scrub that output before it hit the logger, an accidental spot for prompt content or PII to end up in logs. `redact` closes that gap:

  ```ts
  const llm = new VernLLM({
    client: openai,
    model: 'gpt-4o',
    debug: true,
    redact: (text) => text.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED]'),
  });
  ```

  Applied to every internal debug log line, the success output, a failed `call()`, and a failed stream open, the one place an app has no other way to intercept, since these are direct `logger.debug` calls rather than something routed through a callback. `onEvent` payloads, `LLMError.cause`, and `onUsageFailure` already hand raw content straight to app-owned callbacks, so redacting those needs no help from `VernLLM`; only the debug log required a new option.

  `redact` runs before every internal `logger.debug()` call regardless of whether that call ends up emitting anything. With the default console logger, `debug: false` (the default) means nothing is logged, so `redact` has no visible effect. With a custom `logger`, `VernLLM` doesn't check `debug` at all before calling into it, that logger's own `debug()` decides whether to emit, so `redact` runs and can have a visible effect even without `debug: true`.

  Additive and optional. Omitting `redact` is a no-op, identical to today's behavior.

- 8014818: Added client-side rate limiting.

  `VernLLMOptions.rateLimit` queues calls locally to stay under configured `requestsPerMinute`, `tokensPerMinute`, and/or `maxConcurrent` caps, instead of dispatching and letting the provider reject with a 429. This is proactive, unlike the existing `Retry-After` handling in the retry loop, which only reacts after a self-inflicted rate limit has already cost a round trip. Omit `rateLimit` for unlimited, exactly matching pre-existing behavior.

  ```ts
  new VernLLM({
    client,
    model: 'gpt-4o',
    rateLimit: { requestsPerMinute: 500, maxConcurrent: 20 },
  });
  ```

  Capacity is acquired per retry attempt, not once per call, since every retry is a real request against the same limits. For `stream: true`, capacity is held for the connection's full lifetime and released only once the stream completes (success or a mid-stream failure), not when it merely opens, since a stream holds a real connection the whole time it's open.

  `tokensPerMinute` is enforced against a pre-flight estimate (a chars/4 heuristic over message content plus `max_tokens` by default, overridable via `estimateTokens`), then reconciled against real reported usage once the call completes, so a systematically over- or under-estimating heuristic self-corrects rather than compounding.

  A call that can't get capacity within `maxQueueMs` (default 30000, pass `0` to wait indefinitely) or finds the queue already at `maxQueueSize` (default `0`, unbounded) throws `LLMError` with `type: 'quota_exceeded'` and the new `code: 'local_rate_limit'`, reusing the existing type since a locally-stopped call before anything was sent is exactly what `quota_exceeded` already means. `shouldRetry` now excludes this code: the wait already happened, so retrying immediately would only requeue behind the same limit with nothing changed.

  Provider 429s are unaffected in shape, still `type: 'api'`, `status: 429`, but now also carry the new `code: 'provider_rate_limited'` for callers that want to distinguish a real provider rate limit from a local one without checking `status` directly.

  Queued waiters are served strictly FIFO, so a large call can't be starved indefinitely by a stream of smaller ones queued behind it, and a waiter whose `signal` aborts while queued is removed and rejects with `type: 'aborted'` immediately rather than continuing to hold a queue slot.

  `onEvent` gains a `'rate_limited'` event, reported whenever an attempt actually had to wait for capacity, carrying `waitedMs` and which bucket (`'concurrency' | 'rpm' | 'tpm'`) was blocking it.

  New exports: `RateLimiter`, `RateLimitOptions`, `RateLimitReason`, `RateLimitAcquireResult`, `WireRequest`, and `defaultEstimateTokens`.

  `LLMErrorCode` gains `'local_rate_limit'` and `'provider_rate_limited'`, and `VernLLMEvent` gains the `'rate_limited'` kind, both additive to fields that were also newly introduced in this same release cycle, so nothing published to date is affected. Note for anyone consuming this as a standalone follow-on to an already-released `onEvent`/`code`: TypeScript still treats adding a member to a previously-public union as a compile-time break for consumers who exhaustively `switch` over `LLMErrorCode` or `VernLLMEvent['kind']` with a `default: never` guard (the same tradeoff already accepted for `code` itself and for `VernLLMEvent`, deliberately not extended to `LLMErrorType`, which stays closed for this reason).

- 62541be: Added cross-provider fallback, declared inline on the constructor.

  `VernLLMOptions.fallback` takes an ordered `FallbackTarget | FallbackTarget[]`, each with its own `client`/`model` and, optionally, its own `maxRetries`, `timeoutMs`, `chunkIdleTimeoutMs`, `baseDelayMs`, `defaultMaxTokens`, `defaultTemperature`, `nonRetryableStatus`, `circuitBreaker`, and `rateLimit` (per-target overrides fall back to the parent instance's own option when omitted; `circuitBreaker`/`rateLimit` are never inherited, each target's is independent of every other target's). Order is the policy: `VernLLM` never reorders, scores, or health-checks targets, it only walks the list as given, after the primary and after each earlier fallback target is exhausted or abandoned.

  ```ts
  const llm = new VernLLM({
    client: openai,
    model: 'gpt-4o',
    fallback: [
      { client: anthropic, model: 'claude-sonnet-5', name: 'anthropic' },
      { client: gemini, model: 'gemini-2.5-flash', name: 'gemini' },
    ],
  });
  ```

  `VernLLMOptions.fallbackOn` decides what happens once a target's own retries are exhausted or abandoned early: `'next'` moves on to the following target, `'stop'` gives up immediately. `'retry'` isn't a valid return here, retrying already happened inside the target. Defaults to the new exported `defaultFallbackOn`, which stops on `parse`/`validation`/`aborted`/`quota_exceeded` errors and on tool-contract failures (`code: 'unknown_tool'`/`'duplicate_tool_call_id'`, the model ignoring the request rather than the provider being unhealthy) since none of those are fixed by trying a different provider, and moves on for everything else, including a rate-limited or open-circuit target. Exported so a caller can wrap rather than replace it.

  Every target keeps its own retry state, circuit breaker, and rate limiter, so tripping one target's breaker never affects another's. A `circuitBreaker`-open primary now falls over to the next target instead of hard-failing the call, since an open breaker is just another target failure as far as `fallbackOn` is concerned.

  `CallParams.meta`, an optional `{ current?: CallMeta }` out-parameter, is written with `{ provider, model, fallbackIndex, usedFallback, attempts }` once `call()` resolves, so a caller who wants provider identity on the same line as the result doesn't need to read it back out of `onUsage`. Ignored for `stream: true`, since `call()` returns before the outcome (and so the target that answered) is known; `TokenUsage.provider`/`usedFallback` from `onUsage` cover that case instead. `TokenUsage` gains `usedFallback?: boolean` alongside the existing `provider?: string`.

  `onEvent` gains a `'fallback'` event, reported when the chain moves to the next target, carrying `from`/`to` provider names, `fromIndex`/`toIndex` (`-1` for the primary), the normalized error that caused the move, and `elapsedMs` spent on the abandoned target.

  When every target fails, `call()` throws the new `FallbackExhaustedError` (extends `LLMError`, so `isLLMError`/`instanceof LLMError` still passes, inheriting the last failure's `type`), carrying `attempts: FallbackAttempt[]`, every target's own normalized error in order, so a cross-provider outage stays debuggable without reproducing it. A lone target (no `fallback` configured) throws exactly what it throws today, unchanged: the single-iteration path is identical to pre-fallback behavior.

  Fallback applies to stream-open failures only. Once a chunk has been emitted, `VernLLM` does not fall over mid-stream, since splicing a second model's output into a response the consumer has already partially rendered would corrupt it; a stream-open failure (before the first chunk) falls over exactly like a non-streaming failure does.

  `cachedCall` composes with fallback automatically, since fallback lives inside `call()`: the whole chain caches under one key and the successful result, however far down the chain it came from, is what gets stored, with in-flight coalescing covering the full chain too.

  As a small additive circuit-breaker improvement, `VernLLM.getCircuitStates(model?)` now exposes the current circuit state for the primary and all fallback targets in declaration order. The existing `VernLLM.getCircuitState(model?)` continues to expose the primary circuit state. `circuitBreaker.onStateChange` and the `circuit_state` `onEvent` event can be used to observe transitions, including those belonging to fallback targets.

  `LLMErrorCode` gains `'fallback_exhausted'`, additive.

  New exports: `FallbackTarget`, `FallbackOn`, `FallbackAttempt`, `CallMeta`, `FallbackExhaustedError`, `defaultFallbackOn`.

  Tests added covering: primary success leaving every fallback target untouched, falling over on primary exhaustion with a byte-identical wire request (including `tools`) reaching the next target, `parse`/`validation`/`quota_exceeded`/tool-contract errors stopping the chain instead of falling over, a rate-limited or circuit-open target falling over, per-target breaker independence, `FallbackExhaustedError.attempts` carrying every failure in order, the no-fallback-configured case throwing identically to pre-fallback behavior, the stream-open-only limitation, `cachedCall` storing the fallback-produced result, `TokenUsage` identity matching whichever target answered, the default and a custom `fallbackOn` policy, the `'fallback'` event, and the additive circuit state API. Also added real-SDK integration tests driving actual `openai`, `@anthropic-ai/sdk`, `@google/genai`, and `@aws-sdk/client-bedrock-runtime` clients, each as a distinct fallback target against its own local mock server, exercising a full four-provider fallback chain, a real streaming open-failure fallover, and `FallbackExhaustedError` collecting every real provider's parsed error.

- 6924a7f: Added opt-in support for combining `tools` with `jsonSchema` on Anthropic and Bedrock, on models that support native, schema-constrained output.

  Previously, `VernLLM` unconditionally rejected `tools` combined with `jsonSchema` or `schema` at the orchestration layer for every provider. The underlying provider-level collision that motivated that generic guard was specific to Anthropic/Bedrock, where `jsonSchema` was implemented internally as a forced single tool call sharing the same `tools`/`toolConfig` field as caller-supplied tools. Both providers have since added a schema-constrained output mechanism that lives in its own request field, independent of tool calling, Anthropic's `output_config.format` and Bedrock Converse's `outputConfig.textFormat`, so the combination is no longer categorically invalid there, only invalid on models that lack that mechanism. The removed guard therefore covered both `jsonSchema` and `schema`; `schema` itself remains client-side validation, but it was included in the old blanket mutual-exclusion check.

  `fromAnthropic` and `fromBedrock` now accept `nativeStructuredOutputModels` as part of their second `options` argument, either a static list of model IDs or a predicate function. On a covered model, `jsonSchema` composes with real `tools` in the same request. There is no built-in default list: which models support this is each provider's call to make, not this package's, and it changes over time, so hardcoding a guess would risk silently routing a request onto a field a given model doesn't actually support, trading a clear validation error for a confusing one from the provider. Left unset (the default), every model keeps using the forced-single-tool-call emulation, and `tools` + `jsonSchema` together is still rejected on Anthropic/Bedrock, exactly the pre-existing behavior. On Gemini and OpenAI-compatible clients, the underlying provider APIs can represent structured output and tools independently, but before this PR the shared `VernLLM` guard prevented the combination from reaching those adapters; this PR removes that unnecessary orchestration-level restriction. `schema` remains client-side validation and is no longer part of the generic `tools` exclusion.

  Each provider's native mechanism has a narrower field set than the legacy forced-tool-call path, matched exactly to what each provider's real API accepts, verified against the real `@anthropic-ai/sdk` and `@aws-sdk/client-bedrock-runtime` clients rather than just asserted internally. Anthropic's `output_config.format` sends only `type` and `schema`, no `name`/`description`/`strict`. Bedrock's `outputConfig.textFormat` nests the schema one level deeper than every other schema shape these adapters build, under `structure.jsonSchema`, and requires `schema` there as a JSON-encoded _string_, not the parsed object used everywhere else in the adapter; `name`/`description` are accepted there, but not `strict`.

  The generic `VernLLM.call()`-level guard that used to reject `tools` + `jsonSchema`/`schema` unconditionally has been removed; the check is now left to each adapter, which has the model-specific capability information the orchestration layer doesn't. As a side effect, this also fixes Gemini: its `responseSchema` and `tools` are independent fields, so the adapter can now send both, and OpenAI-compatible clients already pass both fields through independently. The actual compatibility change is therefore that the shared orchestration layer no longer blocks combinations that individual adapters/providers can support, while Anthropic/Bedrock retain validation on models without native structured-output support.

  Also fixed a bug, on Anthropic and Bedrock, where `tools` was silently dropped from the request whenever `response_format: 'json_object'` was also set, reachable via `jsonMode: true` or `schema` (without `jsonSchema`) alongside `tools`. The JSON-instruction branch and the tool-building branch were structured as a single `if`/`else if` chain, so setting both meant only the JSON instruction was applied and `tools` never reached the wire request, even though nothing about a `json_object` prompt instruction actually conflicts with `tools`/`toolConfig`. The two are now built independently.

  `AnthropicAdapterOptions`, `BedrockAdapterOptions`, and `ModelCapabilityOverride` are now exported from the package root (previously `BedrockAdapterOptions` was never exported either, a pre-existing gap this also closes), so `nativeStructuredOutputModels` and `toolUseSupportedModels` can be typed and referenced directly instead of relying on structural inference at the `fromAnthropic`/`fromBedrock` call site.

  Docs updated: `core/tool-calling.mdx` and `core/structured-output.mdx` no longer describe `tools`/`jsonSchema` as unconditionally mutually exclusive, and gained a "Combining with tools" section covering `nativeStructuredOutputModels` and each provider's exact native wire shape; `adapters/anthropic.mdx` and `adapters/bedrock.mdx` gained matching per-provider sections with usage examples and shape callouts; `API-reference/call-params.mdx` and `API-reference/notes.mdx` corrected to describe the new conditional (model-dependent) behavior instead of an absolute rule.

  Tests added covering: `jsonSchema` + `tools` together on a covered model (with and without real tools present), the exact native wire shape for both providers, the validation error naming the model on an uncovered model, the predicate form of `nativeStructuredOutputModels`, the legacy forced-tool-call path on an uncovered model (regression), `tools` alone on a covered model (regression), the `toolUseSupportedModels` preflight also firing on the native path when real `tools` are sent alongside `outputConfig` on Bedrock, and the `json_object` + `tools` bug fix on both adapters (regression). Also added real-SDK integration tests, driving an actual `@anthropic-ai/sdk` client and an actual `@aws-sdk/client-bedrock-runtime` client against a local mock server and asserting on the real wire body, for both providers' native path with real tools alongside it: these caught the wire-shape mismatches described above before release, which unit tests against hand-rolled fakes could not have caught on their own.

### Patch Changes

- 68c620f: Reorganized the package's internal file structure. No public API changes.

  `VernLLM` previously held request building, retry, the circuit breaker, the rate limiter, and cache orchestration all inline in one class. It now delegates to `CallExecutor` (request building, retry, breaker, limiter) and `CacheOrchestrator` (cache reads/writes and in-flight coalescing), leaving `VernLLM` itself as constructor wiring plus the public `call`/`cachedCall`/`deleteCache`/`getCircuitState` surface.

  `src/internal/` is now grouped by the subsystem that owns each file: `internal/execution/` for everything `CallExecutor` needs (`callExecutor.ts`, `requestBuilder.ts`, `streamAccumulator.ts`, `retry.utils.ts`, `errors.utils.ts`, `wire.utils.ts`, `parse.utils.ts`), `internal/cache/` for everything `CacheOrchestrator` needs (`cacheOrchestrator.ts`, `cache.utils.ts`, `replay.utils.ts`), and `internal/circuitBreaker.utils.ts`/`internal/usage.utils.ts` staying loose since `VernLLM` uses them directly. `sse.ts`, `imageFormat.ts`, and `nativeStructuredOutput.ts` moved under `src/adapters/internal/`, since the provider adapters are their primary consumers. `sse.ts` keeps its package-root exports, `parseSseStream` and `SSE_PING`, re-exported from `src/index.ts`.

  The streaming accumulator (chunk buffering, backlog eviction, live delivery to a waiting consumer) is now its own module, `streamAccumulator.ts`, taking `onStreamSuccess`/`onStreamFailure`/`finalize` callbacks instead of reaching back into `CallExecutor`'s breaker and usage reporting directly.

  Tests moved to mirror the new source layout, one test file's path following its source file's path. `tests/unit/vernLLM.utils.unit.test.ts` was split into `retry.utils.unit.test.ts`, `errors.utils.unit.test.ts`, and `usage.utils.unit.test.ts`, matching the source split. A new `streamAccumulator.unit.test.ts` exercises the accumulator directly against a hand-built chunk iterator, instead of only reaching it through a full `VernLLM` instance and a mock client.

## 2.0.0

### Major Changes

- c9c7414: Collapsed `cachedCall`/`cachedLLMCall` into a single public `cachedCall`.

  Previously `VernLLM` exposed two caching methods: a generic `cachedCall({ cacheKey, ttl, fn })` that cached whatever `fn` returned with no retry/timeout/circuit-breaker guarantees, and `cachedLLMCall({ cacheKey, ttl, call })` that composed `call()` (retry/timeout/circuit-breaker) with caching. This split didn't match vern-llm's "production-ready resilience for LLM calls" scope, and the generic form was really a general-purpose memoizer that happened to live on the LLM client.

  `cachedLLMCall` is renamed to `cachedCall`. The public `cachedCall()` now always composes `call()` internally, so cached results get the same retry/timeout/circuit-breaker behavior as any other LLM call. There is no longer a public way to cache an arbitrary non-LLM function through `VernLLM`. If you were using the old fn-based `cachedCall({ fn })` for general-purpose caching or coalescing unrelated to an LLM call, switch to a dedicated caching library (e.g. `async-cache-dedupe`) at the application level instead.

  Type renames to match:

  - `CachedLLMCallParams<T>` → `CachedCallParams<T>` (now the public type for `cachedCall()` without tools).
  - `CachedLLMToolCallParams<T>` → `CachedToolCallParams<T>` (public type for `cachedCall()` with tools).
  - The old generic `CachedCallParams<T>` (the `fn`-based shape) is no longer exported from the package.

  See the Migration Notes for details.

- 7cdfb6b: Added first-class tool calling support.

  `call()` now accepts `tools`, an array of `ToolDefinition`s the model may request, and an optional `toolChoice` to control whether and which tool is used. When `tools` is set, `call()` returns a `CallWithToolsResult<T>` discriminated union (`{ type: 'content', content }` or `{ type: 'tool_calls', toolCalls, content? }`) instead of `T` directly. VernLLM never executes tools itself, applications run them and continue the conversation by appending an assistant `toolCalls` turn and a matching `tool` turn to `history`.

  `fromAnthropic`, `fromBedrock`, `fromGemini`, and the OpenAI-compatible adapters all translate `tools`/`toolChoice`/`tool_calls` into that provider's native tool-calling mechanism. `fromFetch` supports tool calling too: `mapResponse` can return a `toolCalls` array alongside `content`. `cachedLLMCall()` supports tool-enabled calls the same way it supports plain ones.

  This is a major release because of two breaking type changes:

  - `ConversationTurn` is now a discriminated union instead of one flat `{ role, content }` shape, adding a `tool` case and making `content` optional on `assistant` turns. Constructing turns is unaffected; code that reads `turn.content` on an `assistant` turn assuming it's always a `string`, or that used an exhaustive `switch`/`assertNever` pattern over `role`, will need updating.
  - `LLMClient.messages` widened to include tool turns and `tool_calls` on assistant messages. This only affects hand-written `LLMClient` implementations that bypass the built-in adapters. Any such adapter that declares or processes the message type, not only ones with an exhaustive role switch, needs to update its types and handle tool messages and assistant `tool_calls` correctly.

  See the Tool Calling docs and Migration Notes for details.

### Minor Changes

- 94203cf: Improve provider SDK compatibility and adapter support across Anthropic, Gemini, OpenAI-compatible, and Bedrock providers. Adds stronger schema validation, streaming and cancellation handling, improved error handling, and expanded real-SDK integration coverage.
- 64839b2: Fixed several gaps in streaming (`stream: true`).

  Added a `chunkIdleTimeoutMs` option (default 30000ms, `0` disables it) that bounds the gap between chunks after the first. Previously only stream-open and the first chunk were bounded by `timeoutMs`, so a connection that streamed one chunk then hung would never fail. An idle-timeout failure now also trips the circuit breaker, unlike other mid-stream failures, since a provider that reliably streams one chunk then hangs would otherwise never trip it.

  Added `complete?: boolean` to `StreamChunk`/`WireStreamChunk`'s `tool_call_delta` variant. Gemini always delivers a `functionCall`'s arguments whole in one chunk, indistinguishable before now from a genuine fragment from other providers. Gemini's adapter and cache-replay chunks (`buildReplayChunks`) now set it.

  Chunk buffer eviction is now logged at debug level when a caller doesn't read `chunks` (or falls far behind), so missing chunks in a reconstructed stream can be traced back to eviction instead of looking like a transport bug.

  Added a `ping` variant to `WireStreamChunk` for provider keep-alive signals with no content. `fromFetch` (SSE comment-line pings, via a new exported `SSE_PING` sentinel) and `fromAnthropic` (Anthropic's documented `ping` events) both recognize these and reset the idle timer, instead of silently dropping them and risking a timeout on an actively alive long-running stream.

  This is purely additive. Existing callers, and adapters that don't emit `ping` or set `complete`, are unaffected.

- bc1fc46: Added `onUsageFailure`, an opt-in hook that reports token usage for calls that spent real tokens but then failed on VernLLM's own post-response handling, such as parse or schema validation errors, instead of silently dropping that spend.

  `onUsage` only fires on full success, so there was previously no way to know a failed call had still cost tokens. `onUsageFailure` fills that gap: it fires once per failed attempt when the provider response included usage data, receiving the same `TokenUsage` shape as `onUsage` plus the `LLMError` that caused the failure. It covers any error thrown after a response arrives, not just parse/validation, and is skipped for transport failures (timeout, network error, non-retryable status) and for calls that were aborted, since in both cases there is no usage to report or the error type would not match what `call()` ultimately throws.

  This is purely additive. `onUsage`'s existing contract is unchanged, and no action is needed for existing integrations.

  See the [Usage Tracking](https://vernllm.dev/docs/core/usage-tracking) docs for the full shape and firing semantics.

- 56aeab6: Added streaming support to the generic `fromFetch` adapter.

  Three new optional `FetchAdapterConfig` fields wire up streaming for any OpenAI-compatible-shaped HTTP endpoint: `requestStream` opens the streaming HTTP request (defaults to native `fetch`), `parseStreamFrames` splits the raw response bytes into individual event payloads (defaults to Server-Sent Events framing), and `mapStreamEvent` maps one parsed event into zero, one, or more `WireStreamChunk`s. `mapStreamEvent` is required for `stream: true` calls; a config that omits it now throws a clear `LLMError('validation')` instead of failing silently or confusingly mid-stream.

  Also fixed a related correctness bug: `fromOpenAICompatible` and its aliases previously sent `stream_options: { include_usage: true }` unconditionally on every streamed call. Not every OpenAI-compatible provider supports that field, so a provider that rejects unrecognized parameters could fail every streamed call outright, which is what Mistral used to do. `stream_options` is now gated behind a new `supportsStreamUsage` adapter option, defaulting to `true`. This default was verified directly against provider docs for Groq, DeepSeek, Mistral, Perplexity, and LM Studio, all of which support the field, so existing callers keep getting usage in their stream exactly as before. Pass `{ supportsStreamUsage: false }` only for a provider you've confirmed rejects it.

  This is purely additive. Existing `fromFetch` configs without the new streaming fields, and existing OpenAI-compatible aliases, are unaffected.

- c536167: Added a way to opt out of VernLLM's `temperature: 0.2` default and let the provider apply its own default instead.

  Pass `temperature: null` on a call, or `defaultTemperature: null` on the `VernLLM` instance, and `temperature` is omitted from the request entirely rather than sent as `0.2`. A per-call `temperature` still wins over the instance-level `defaultTemperature`, which still wins over the `0.2` fallback, same resolution order as `maxTokens`/`defaultMaxTokens`.

  This is purely additive for normal `call()` usage. Omitting `temperature` everywhere keeps sending `0.2` exactly as before, no behavior changes for existing callers.

  One narrow caveat: making this work required widening `LLMClient`'s wire-level `temperature: number` to `temperature?: number`. This only affects hand-written `LLMClient` implementations that assume `params.temperature` is always a `number` without checking whether it's `undefined`, every built-in adapter (`fromAnthropic`, `fromBedrock`, `fromGemini`, `fromFetch`, OpenAI-compatible) is unaffected. See Migration Notes for details.

- 9fc3ee6: Added tool calling support to the generic `fromFetch` adapter.

  `mapResponse` can now return an optional `toolCalls` array alongside `content`: `{ id, name, arguments }` per call, with `arguments` already JSON-encoded as a string, the same wire format every other adapter produces. `fromFetch` translates these into `WireToolCall`s so `call()` surfaces them through `CallWithToolsResult` exactly like the built-in provider adapters. `mapRequest` already received the full request (including `tools`/`toolChoice`) before this change, so only the response side needed a new seam.

  `content` is now optional on `mapResponse`'s return type too, since a pure tool-call turn may have no text. An empty `toolCalls` array is treated identically to an omitted one, no special-casing needed either way.

  This is purely additive. Existing `fromFetch` configs that never set `tools` and return only `{ content, usage? }` from `mapResponse` are unaffected.

  See the Custom Providers docs for a full example.

## 1.7.1

### Patch Changes

- 2eff4ac: Removed openai as a peer dependency

## 1.7.0

### Minor Changes

- 837d9d1: Added an opt-in preflight check for Bedrock tool use support.

  `fromBedrock` now accepts a second `options` argument with `toolUseSupportedModels`, either a static list of model IDs or a predicate function. When set, a `jsonSchema` call to a model not covered by it fails fast with `LLMError('validation')` before the request is sent.

  Left unset, the default, no preflight check runs and a `jsonSchema` call to an unsupported model still surfaces Bedrock's raw error unchanged. `fromBedrock` does not try to reclassify or guess at that error from its text, since AWS's error message for an unsupported model is not a documented, stable contract.

  Also refactored `VernLLM.ts` internally: inlined several small constructor only helper methods, tightened redundant logic, and expanded JSDoc coverage across the public API (constructor, `call`, `cachedCall`, `cachedLLMCall`, `deleteCache`, `getCircuitState`) with clearer parameter and return descriptions. No public behavior changed.

  Docs updated in `adapters/bedrock.mdx` with a new "Preflighting tool use support" section.

  Tests added covering the allowlist and predicate forms of `toolUseSupportedModels`, confirming `converse` is never called on a rejected preflight, and confirming non `jsonSchema` calls and the no option default skip the check entirely.

- 52d5f74: Added an extensible cache adapter framework that allows applications to customize and compose caching strategies.

  Added `resolveKey` support to `CacheAdapter` for canonicalizing cache keys before lookups and in-flight request coalescing.
  Cache adapters can now transform equivalent but differently formatted keys into a shared canonical key, allowing requests such as normalized, semantic, or fuzzy matches to reuse the same cached response and active generation.
  This enables advanced cache matching strategies without changing VernLLM's core caching flow, while keeping existing adapters fully compatible through the optional `resolveKey` method.

  Included built-in adapters:

  - `InMemoryCacheAdapter` for zero-dependency local caching with TTL support and bounded memory usage.
  - `NormalizedCacheAdapter` for normalizing cache keys to avoid duplicate entries caused by formatting differences.
  - `TieredCacheAdapter` for multi-level caching with fast local L1 caches and shared L2 caches, including promotion of L2 hits back into L1.

  This enables support for advanced caching architectures such as local + distributed caches, custom cache providers (Redis, Upstash, databases, etc.), and future semantic or fuzzy cache implementations without changing VernLLM's core execution flow.

  Docs has been update within guides to showcase these new adapters.
  Tests has been added on `cachedCall.unit.test.ts` and `index.exports.unit.test.ts`

### Patch Changes

- 426d48e: Internal refactor: extract `withReservedUsage` and `normalizeError` out of `VernLLM` into `internal/vernLLM.utils.ts` as standalone functions, with added unit test coverage. No public API or behavior changes.
- 02e8df9: Fix cache key normalization, tiered cache key resolution, and structured output adapter metadata forwarding.

  - **`NormalizedCacheAdapter`**: punctuation is now replaced with a space instead of being removed outright. Previously `"2+2"` and `"2 + 2"` normalized differently (`"22"` vs `"2 2"`) because removing punctuation collapsed adjacent characters. Both now normalize consistently to `"2 2"`.

  - **`TieredCacheAdapter`**: now implements `resolveKey`, forwarding to L1's implementation if present, otherwise L2's, otherwise returning the original key unchanged.

  - **`fromAnthropic`**: `jsonSchema` now forwards schema metadata into Anthropic tool use. The adapter passes `name`, `description`, `input_schema`, and `strict` into the generated tool definition and continues using forced tool calls for structured output.

  - **`fromBedrock`**: `jsonSchema` now forwards schema metadata into Bedrock Converse tool use. The adapter passes `name`, `description`, `inputSchema`, and `strict` into the generated tool spec and forces tool selection through `toolChoice`. Strict enforcement depends on the selected Bedrock model's tool support.

  - **`fromGemini`**: `jsonSchema` now forwards schema descriptions into Gemini's `generationConfig.responseSchema`. Structured output uses `responseMimeType: 'application/json'` with `responseSchema`; Gemini does not use a separate `strict` flag.

  - Removed references to the deprecated `@google/generative-ai` SDK from Gemini adapter docs and comments. The adapter uses structural typing and is not SDK-specific.

  Docs updated in:
  `core/caching.mdx`, `guides/caching-methods/normalized.mdx`, `guides/caching-methods/tiered.mdx`, `core/structured-output.mdx`, and `adapters/gemini.mdx`.

  Tests added covering punctuation normalization, `TieredCacheAdapter.resolveKey` forwarding, and structured output adapter behavior.

## 1.6.0

### Minor Changes

- 09b75c0: Improve usage metering, cancellation handling, and reliability across call paths.

  - Add abort signal support to cached call flows and usage metering hooks.
  - Expose `{ coalesced, signal }` to usage reservation and refund callbacks.
  - Ensure reservations are only refunded when successfully created, including cancelled requests.
  - Centralize usage reservation and refund handling across `call()`, `cachedCall()`, and `cachedLLMCall()`.
  - Fix circuit breaker accounting so validation, parsing, and caller cancellation failures do not count as provider failures.

- babe641: Improve usage metering lifecycle handling across request paths.

  - Add usage reservation and refund support to cached call flows without duplicating logic.
  - Add abort-aware usage hooks with `{ coalesced, signal }` context.
  - Refund successful reservations when requests are cancelled before execution begins.
  - Improve reservation and refund failure handling without changing call error semantics.
  - Prevent validation, parsing, and caller cancellation errors from being recorded as circuit breaker failures.

### Patch Changes

- bdee813: Fix `refundUsage` being called even when the corresponding `reserveUsage` call itself failed.

  Previously, if `reserveUsage` threw (e.g. quota already exhausted), `refundUsage` would still fire for that caller, incorrectly refunding a reservation that was never actually made. `refundUsage` is now only invoked if `reserveUsage` succeeded, for both the triggering caller and coalesced callers in `cachedCall`/`cachedLLMCall`.

## 1.5.0

### Minor Changes

- 20591dc: `LLMError` now preserves the original error thrown by the provider client, instead of discarding it once the status code has been extracted.

  **Changes:**

  - **`LLMError`**: added two new optional fields, `cause` and `retryAfterMs`. `cause` carries the raw
    value thrown by the underlying client (the actual SDK/HTTP error), so consumers can inspect the
    provider's real rejection reason (message, response body, etc) even though the top-level
    `LLMError` message stays a generic `'LLM request failed'`. `retryAfterMs` carries the parsed
    `Retry-After` value (if any) from the last failed attempt, using the same delta-seconds/HTTP-date
    parsing and cap already used internally for backoff.

  - **`normalizeError`**: now attaches both fields when building the final thrown `LLMError` for
    `'api'` and `'unknown'` error types. Existing consumers checking `.type`/`.status`/`.issues` are
    unaffected. This is purely additive.

  - **`debug` logging**: previously `logger.debug` only fired on a successful response. It now also
    fires on the failure path via a new `describeError()` helper, logging the provider's actual
    rejection reason (`.error` or `.message`) before the normalized `LLMError` is thrown. This makes
    `debug: true` useful for diagnosing failed calls, not just inspecting successful output.

  - **Tests**: added coverage in `vernLLM.call.unit.test.ts` for `.cause` being preserved on both
    `'api'` and `'unknown'` errors, and for `.retryAfterMs` being surfaced on the final thrown error.

  - **Docs**: updated `core/error-handling.mdx` (new `.cause`/`.retryAfterMs` fields, corrected the
    now-outdated callout claiming the raw error wasn't preserved, added a "Debugging a failed call"
    section) and `core/logging.mdx`/`API-reference/configuration.mdx` (`debug` now also covers the
    failure path; also fixed an unrelated pre-existing docs bug incorrectly stating `debug` defaults
    to `NODE_ENV !== 'production'` when the actual default is `false`).

### Patch Changes

- 8dbd711: Throw `LLMError('validation')` when `schema` is combined with `jsonMode: false` (without `jsonSchema`), instead of silently skipping validation and returning an unvalidated string cast to the schema's type.
- 4d0366f: update install section on readme

## 1.4.0

### Minor Changes

- 95b1a36: Coalesce concurrent `cachedCall` misses for the same `cacheKey` into a single `fn()` call.

  Previously, every concurrent request for the same `cacheKey` that missed the cache independently
  called `fn()`, causing a cache stampede: N simultaneous callers could trigger N calls to the
  underlying (possibly expensive) LLM call before any of them had a chance to populate the cache.

  Now only the first caller (the "trigger") calls `fn()`; every other concurrent caller for the same
  key waits on that same in-flight call and shares its result or failure.

  `reserveUsage`/`refundUsage` now receive a `{ coalesced: boolean }` argument, so applications can
  decide how coalesced callers are billed: full price, a reduced rate, or not billed at all. This is
  backward compatible -> existing `() => Promise<void>` implementations don't need to change.

  Docs updated in `core/caching.mdx` to describe the coalescing behavior and the new `coalesced` flag.

- 480e0c6: Honor a `Retry-After` header on retryable failures instead of always using exponential backoff.

  **Changes:**

  - **Core**: Added `extractRetryAfterMs()` in `internal/vernLLM.utils.ts`, which reads `.headers`
    (fetch-style) or `.response.headers` (axios-style) off a thrown error and parses `Retry-After` in
    either delta-seconds (`"30"`) or HTTP-date form. `getBackoffDelay`'s previously-inline `10_000`
    default is now the shared `DEFAULT_MAX_DELAY_MS` constant, also used to cap the honored
    `Retry-After` value so a misbehaving/adversarial header can't stall a caller indefinitely.

  - **`recoverDelay`**: now uses `extractRetryAfterMs(error) ?? getBackoffDelay(...)`, falling back to
    today's exponential-backoff-with-jitter exactly as before when no usable header is present. No
    adapter changes needed. Headers already flow through on thrown errors (fetch adapter via the
    prior `request`/headers PR, SDK-based adapters natively).

  - **Tests**: added `tests/unit/vernLLM.utils.unit.test.ts` for `extractRetryAfterMs` (delta-seconds,
    HTTP-date, axios vs Headers-like shapes, capping, past-date clamping, missing/unparseable header),
    plus end-to-end retry tests in `vernLLM.call.unit.test.ts` (honors Retry-After over a larger
    configured backoff, caps an oversized Retry-After, falls back to backoff when absent).

- eca6cf2: Improve the `fetch.ts` adapter: allow an injectable `request` function (defaults to native
  `fetch`) typed against a `ResponseLike` interface for interop with axios/node-fetch/etc, skip
  `body`/`Content-Type` for GET/HEAD requests, and attach `res.headers` to thrown errors so
  downstream retry logic can read `Retry-After`.

  Minor bump: fully additive, no changes to existing `fromFetch` call signatures or behavior for
  POST/PUT/PATCH.

- 06c5297: Add multimodal input support through `userContent`.

  `userContent` now accepts either a plain string or a `ContentBlock[]` array containing text and image
  blocks. Existing string-based calls continue to work unchanged.

  Image blocks are translated automatically by provider adapters:

  - OpenAI-compatible providers pass through native multimodal content.
  - Anthropic converts image blocks to image source blocks.
  - Gemini converts image blocks to inline data parts.
  - AWS Bedrock converts image blocks to Converse image content blocks.

  This enables sending images alongside text while keeping the existing text-only API backwards
  compatible.

### Patch Changes

- 1ed6246: Fix circuit breaker allowing multiple concurrent trial calls during half-open.

  `assertClosed()` transitioned the circuit to `half-open` once the cooldown elapsed, but every
  concurrent caller after that point was also let through unblocked, since the guard only checked
  for `state === 'open'`. This meant several "trial" calls could hit the provider at once right when
  the cooldown ended, instead of the intended single trial.

  Added a `trialInFlight` flag: only the first caller during half-open becomes the trial and reaches
  the provider; every other concurrent caller is rejected immediately with `circuit_open` until the
  trial's outcome is recorded via `recordSuccess`/`recordFailure`.

## 1.3.0

### Minor Changes

- f1c238f: Fix default behaviors that didn't match the library's intended resilience/logging guarantees.

  - **`nonRetryableStatus`**: default extended from `[400, 401, 403]` to `[400, 401, 403, 404, 422]`.
    404/422 can never succeed on retry, so retrying them was always wasted.
  - **Debug logging**: no longer defaults to on when `NODE_ENV !== 'production'`. Now defaults to
    `false`, since debug logging can output raw response content and many environments never set
    `NODE_ENV` explicitly. Opt in via `debug: true`.
    - **Unit tests**: added for the debug logger
  - Docs updated to match (`error-handling.mdx`, `logger.mdx`).

  Minor bump: changes default behavior for existing consumers, but explicit `debug`/
  `nonRetryableStatus` settings are unaffected.

## 1.2.0

### Minor Changes

- 690f7f3: Add named adapter aliases for additional OpenAI-compatible LLM providers.

  **Changes:**

  - **Source**: Added new provider aliases for additional OpenAI-compatible providers, all backed by `fromOpenAICompatible` with zero request/response transformation.
  - **Adapters**: Added support for providers including xAI, NVIDIA NIM, Vercel AI Gateway, Cloudflare Workers AI, GitHub Models, Nebius, SambaNova, Baseten, DashScope, Featherless, Friendli, SiliconFlow, LiteLLM Proxy, Parasail, StepFun, MiniMax, Lambda Labs, Snowflake Cortex, Anyscale, Lepton, kluster.ai, Inference.net, Infermatic, AtlasCloud, and 01.AI.
  - **Docs**: Expanded `openai-compatible` documentation with the full list of supported named adapters and clarified `fromOpenAICompatible()` as the generic fallback.
  - **Homepage**: Updated the provider list with the newly supported providers.
  - **Changeset**: Minor bump for `vern-llm`: purely additive, no breaking changes.

## 1.1.0

### Minor Changes

- b46d6f7: Added named adapter aliases for 9 more OpenAI-compatible LLM providers to `vern-llm`: OpenRouter, Perplexity, DeepInfra, Novita, Hyperbolic, Moonshot, Zhipu, LM Studio, and vLLM.

  **Changes:**

  - **Source**: `fromOpenRouter`, `fromPerplexity`, `fromDeepInfra`, `fromNovita`, `fromHyperbolic`, `fromMoonshot`, `fromZhipu`, `fromLMStudio`, `fromVLLM` added as aliases for `fromOpenAICompatible` in `packages/vern-llm/src/adapters/openaiCompatible.ts`, re-exported via `adapters/index.ts` and `src/index.ts`
  - **Tests**: added to the parameterized alias check in `openaiCompatible.unit.test.ts` (18/18 passing)
  - **Docs**: `adapters/index.mdx` and `adapters/openai-compatible.mdx` updated to list all providers as named wrappers
  - **Homepage**: `home.utils.ts` `providers` array expanded with icons + doc links for all new providers (fixed `Vllm` casing to match actual `@lobehub/icons` export)
  - **Changeset**: minor bump for `vern-llm`: purely additive, no breaking changes

  **Verified**: `tsc --noEmit` clean on both the package and docs app, `dist/` rebuilt via `tsdown` to include new exports, `changeset status` confirms minor bump.

## 1.0.0

### Major Changes

- 96a29f4: **Breaking: `CacheAdapter.get()` now returns `Promise<{ hit: boolean; value: T | null }>` instead of `Promise<T | null>`.**

  This lets `cachedCall`/`cachedLLMCall` correctly distinguish a cache miss from a legitimately cached `null` value, so a valid `null` result is now reused from cache instead of being treated as a miss and re-triggering an LLM call.

  `InMemoryCacheAdapter` (the built-in default) is updated automatically. No action needed if you're using it. If you've implemented a custom `CacheAdapter` (Redis, Upstash, or otherwise), you'll need to update its `get()` method. See the migration guide below.

  Also in this release:

  Make `CallParams.systemPrompt` optional and omit system messages when unset.
  Export `AnthropicClient`, `GeminiClient`, and `BedrockConverseClient` as public types.
  Add an `adapters` barrel export for provider adapters.
  Refactor internal types into focused modules.
  Add regression and integration test coverage for optional system prompts and adapter behavior.
  Add Anthropic adapter coverage to verify provider payloads omit `system` when `systemPrompt` is not provided.
  Add cache adapter test coverage for custom adapter support, cache size bounds, and cache failure handling.
  Add in-memory cache size limiting to prevent unbounded growth.
  Bump the major version to reflect the breaking `CacheAdapter.get()` change.

  ## Migration guide

  ### `CacheAdapter.get()`

  **Before:**

  ```ts
  class MyCacheAdapter implements CacheAdapter<MyValue> {
    async get(key: string): Promise<MyValue | null> {
      const raw = await redis.get(key);
      return raw ? JSON.parse(raw) : null;
    }
    // ...
  }
  ```

  **After:**

  ```ts
  class MyCacheAdapter implements CacheAdapter<MyValue> {
    async get(key: string): Promise<{ hit: boolean; value: MyValue | null }> {
      const raw = await redis.get(key);

      if (raw === null) {
        return { hit: false, value: null };
      }

      return { hit: true, value: JSON.parse(raw) };
    }
    // ...
  }
  ```

  The key change: `hit` should be `true` whenever the key existed in the underlying store (even if the stored value itself is `null`), and `false` only when nothing was found. Most adapters can derive this directly from whatever "does this key exist" signal their underlying store already gives them (e.g. Redis returning `null` vs. a real value, or an `EXISTS` check).

  If you don't want to implement the distinction and are fine with `null` results simply never being served from cache, you can also just return `{ hit: value !== null, value }` from your existing `get()` logic as a drop-in shim.

## 0.5.0

### Minor Changes

- 037e8ee: Add delete cache functionality to vernLLM

### Patch Changes

- e18b37e: add keywords to package

## 0.4.0

### Minor Changes

- 5e029b2: Add support for multi-turn conversation history via the `history` option in `CallParams`. Conversation history is now forwarded to all supported providers, including assistant messages, enabling native multi-turn interactions.

## 0.3.0

### Minor Changes

- 761d860: Make LLM throw LLMerror(timeout) when timeout aborts request

### Patch Changes

- afd54d9: Affirm directory on package

## 0.2.1

### Patch Changes

- ee5bb90: Connect repo with package

## 0.2.0

### Minor Changes

- dbce6e2: created a `tsconfig.base.json` which the `tsconfig.json` extends from
