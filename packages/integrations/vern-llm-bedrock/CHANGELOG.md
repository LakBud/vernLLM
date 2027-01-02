# vern-llm-bedrock

## 0.3.0

### Minor Changes

- a9557fa: `toolChoice: 'none'` now works. Converse has no such choice, so no tools are sent.

  ```ts
  // Before: threw LLMError('invalid_params'). Now: answers in words
  await llm.call({ userContent: 'Summarize what you found', history, tools, toolChoice: 'none' });
  ```

  A call without `tools` on a history with tool calls also works now. Bedrock rejected it before. In both cases the earlier tool calls and results are sent as plain text, without their reasoning blocks.

  A fallback chain that relied on the old error now gets its answer from Bedrock.

  Two streamed cases with a `jsonSchema` sent as a forced tool now return what a plain call returns. An answer of `{}` used to fail with "Empty LLM response", and a reply with two structured output blocks failed with "Invalid JSON response". Now `{}` is returned, and the first of the two blocks. A refused or cut off answer can still give a different error code on a stream.

  A forced tool with no input, or an input of `{}`, is `{}` only when the model stopped with `tool_use`, `end_turn` or `stop_sequence`. A plain call used to return `{}` after a refusal or a guardrail stop too. It now fails as `model_refused`, and other stop reasons fail as an empty response. `max_tokens`, `model_context_window_exceeded` and `schema_enforcement_failed` keep their own errors.

  With a forced tool, a stream no longer hits `chunkIdleTimeoutMs` while only dropped text or extra tool input is arriving.

  Existing code keeps compiling.

### Patch Changes

- 6bba9d6: With `jsonSchema` as native structured output, an answer that filled the context window now fails with a `parse` error, even if its JSON is complete. With no output at all, plain text calls included, it fails as `response_truncated` instead of an empty response. Responses with tool calls are not affected.

  Existing code keeps compiling.

- 6ac1cab: - Claude Sonnet 5.5 and later and Mythos 5.1 and later reject a forced `tool_choice`. `jsonSchema` now uses native structured output on them instead of failing, and `toolChoice: 'required'` or `{ name }` throws `unsupported_capability` before dispatch.
  - A `jsonSchema` call that used a forced tool could resolve with a partial object when cut off, without streaming or with a `parseJson` that repairs JSON. A partial answer now fails, with the retryable `response_truncated` for `max_tokens`, and with a `parse` error that is not retried for `model_context_window_exceeded`.
  - A cut off answer where the forced tool never started now fails as `response_truncated` with type `api`, not a missing tool error. It is retried, falls back and never counts toward the breaker.
  - The `schema_enforcement_failed` stop reason fails the call with that code.
- 4899981: A Bedrock stream that ends before its `messageStop` event now fails with `LLMError('network')` and code `stream_incomplete`. Before, the partial text or tool call was returned as the full answer and could be cached. It is retried and falls back when no content had reached you. Test streams must end with a `messageStop` event.

  Entries cached by an older version can still hold a partial answer, so change the `cacheKey` of cached streamed calls. See [Migration Notes](https://vernllm.dev/docs/migration-notes#330-cut-streams-fail).

  Exceptions that the AWS SDK throws during a stream now keep their type and status, so throttling is reported as a 429. A `ValidationException` during a stream, thrown or sent as an event, is now `LLMError('api')` with status 400 rather than type `validation`. Like a plain call's 400, it is not retried and the next fallback target is tried.

  `reasoningEffort` and `budgetTokens` now send adaptive thinking to every Claude 4.7 and later model, Haiku 5.5 included. These models reject a manual budget.

  A Claude only reasoning limit (a budget below 1024 or not below `maxTokens`, or thinking with a forced tool) no longer stops a fallback chain. The error now has the code `unsupported_capability`, so the next target is tried.

  Bedrock now receives every system message. Only the first was sent before, so one added by a middleware was lost.

  Tool call ids in your history that Claude would reject are rewritten, so a fallback to Bedrock in a tool conversation now works. An id that `fromBedrock` makes is unique across turns and at most 40 characters.

  Existing code keeps compiling.

- Updated dependencies: vern-llm@3.3.0

## 0.2.0

### Minor Changes

- c8ad06e: `bedrockGuardrail` can check images and judge grounding. `images: true` sends each PNG or JPEG image as its own request (`unsupportedImages`, `imageConcurrency`), and `aws.grounding()` judges an answer against the call's tool results with the guardrail's contextual grounding check.
- 6a68511: `vern-llm-bedrock/guardrail` adds `bedrockGuardrail()`, a detector that runs text through an Amazon Bedrock guardrail with `ApplyGuardrail`.

  A detector is a function from text segments to findings. A finding is labeled `pii.<type>`, `regex.<name>`, `word.<type>`, `topic.<name>` or `content.<type>`. Matches from sensitive information, regexes and word lists are located in the text and become spans. Topics and content filters return no match, so they cover the whole text. Bedrock's own action is ignored, so the caller decides what a finding means, and a guardrail in detect mode works too.

  ```ts
  import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
  import { bedrockGuardrail } from 'vern-llm-bedrock/guardrail';

  const aws = bedrockGuardrail({
    client: new BedrockRuntimeClient({ region: 'eu-west-1' }),
    guardrailIdentifier: 'gr-abc123',
    guardrailVersion: '3',
  });

  const signal = AbortSignal.timeout(5000);
  await aws([{ text: 'Mail jane@acme.com', source: 'user' }], signal);
  // [{ segment: 0, label: 'pii.EMAIL', start: 5, end: 18 }]

  aws.only('pii', 'topic'); // a detector for some kinds, over the same requests and cache
  ```

  Views and calls share the requests in flight and the cached results, so a text is not sent again while its result is cached. A cache miss makes one request per chunk of a long text, and requests in flight are limited by `concurrency`. The cache keeps labels and offsets, never text. A `DRAFT` version warns once and is never cached, since it can change. Any error, or a response without assessments, is thrown as it is.

  Nothing changes for existing code: it is a new entry point, so `fromBedrock` and the size of the root bundle stay as they were.

### Patch Changes

- d245f72: `fromBedrock` leaves `temperature` out of `inferenceConfig` for Claude 4.7 and later, which reject it, so a default config call works. `temperatureUnsupportedModels` replaces that list with your own list or predicate.
- 224632a: `fromBedrock` reports a `stopReason` of `guardrail_intervened`, `content_filtered` or `refusal` as a provider refusal, so a response with no content fails once as `model_refused` instead of retrying and falling back.

  Streams do the same on `messageStop`. A guardrail's canned message, which arrives as content, is still returned as an answer. The fix needs `vern-llm` 3.1.0 or later, since older cores ignore the new `refusal` field and keep failing as `empty_response`.

- c41037c: The adapter reports every `stopReason` as a finish reason, not only `max_tokens`: `end_turn` and `stop_sequence` as `stop`, `tool_use` as `tool_calls`, `guardrail_intervened` as `guardrail`, `content_filtered` as `content_filter`, and `refusal` as `refusal`. On a stream it also yields a `finish` chunk. With `vern-llm` setting `CallMeta.finishReason`, a guardrail that stops an answer after text came back is visible to the caller.
- Updated dependencies: vern-llm@3.1.0

## 0.1.0

### Minor Changes

- 5ec7a11: `promptTokens` now includes cache reads and writes, and the cache split is reported on `TokenUsage`.

  `fromBedrock` adds `cacheReadInputTokens` and `cacheWriteInputTokens` to Converse's `inputTokens`, which excludes them. Before, `promptTokens` plus `completionTokens` fell short of Bedrock's `totalTokens` whenever prompt caching was on. Now they agree, and `totalTokens` is still what Bedrock reports. `TokenUsage` gains `cacheReadTokens`, `cacheWriteTokens` and `cacheWriteTokensByTtl`, the last read from `cacheDetails` and keyed by its TTL label.

  ```ts
  // Before: inputTokens alone
  usage.promptTokens; // 10

  // After: inputTokens plus cache reads and writes
  usage.promptTokens; // 10010
  usage.cacheReadTokens; // 8000
  usage.cacheWriteTokens; // 2000
  ```

  Existing code keeps compiling. At runtime, `promptTokens` is higher on calls that use the prompt cache, in `onUsage`, the `'usage'` event and OpenTelemetry's `gen_ai.usage.input_tokens`. The token rate limiter is unchanged, since Bedrock's total already included cache tokens. See [Migration Notes](/docs/migration-notes#300-prompttokens-includes-cache-reads-and-writes).

- df1d501: Add `vern-llm-bedrock`, the AWS Bedrock Converse adapter for `vern-llm`, built on the AWS SDK's `BedrockRuntimeClient`. `@aws-sdk/client-bedrock-runtime` and `vern-llm` 3.0.0 are peer dependencies.

  ```ts
  import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
  import { VernLLM } from 'vern-llm';
  import { fromBedrock } from 'vern-llm-bedrock';

  const llm = new VernLLM({
    client: fromBedrock(new BedrockRuntimeClient({ region: 'us-east-1', maxAttempts: 1 })),
    model: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
  });
  ```

  `fromBedrock` takes a `BedrockRuntimeClient` and sends `ConverseCommand` and `ConverseStreamCommand` through its `send`. Requests and responses are typed with the SDK's own types, and stream events the adapter doesn't model, including the SDK's generated `$unknown` member, are skipped.

  It carries everything `fromBedrock` did in `vern-llm` 2.x: native structured output, forced tool calls for `jsonSchema` elsewhere, the `forcedToolChoiceUnsupportedModels` rule for newer Claude models, Claude reasoning kept in history for tool loops, keep-alive pings while reasoning streams, and a local error for `toolChoice: 'none'` with tools. The adapter names itself `bedrock` with provider `aws.bedrock` on `LLMClient.adapter`.

### Patch Changes

- 5a5ff4b: Warn when the AWS SDK retries on its own.

  `fromBedrock` logs a `warn` at `VernLLM` construction, once per process, when the client's resolved `maxAttempts` is above 1, since those retries are hidden from VernLLM's retries, circuit breaker, rate limiter, and events. The client is never modified. Pass `maxAttempts: 1` to the `BedrockRuntimeClient` to silence it. An explicit `retryStrategy` overrides `maxAttempts`, so remove it or configure it for one attempt. The warning reads the attempt count of the SDK's own `StandardRetryStrategy` and `AdaptiveRetryStrategy`, including one you pass in. A fully custom strategy exposes no count, so it can't be checked and gets no warning even if it still retries.

- Updated dependencies: vern-llm@3.0.0
