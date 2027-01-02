# vern-llm-otel

## 0.3.1

### Patch Changes

- f6385d2: The captured output message now carries the call's real finish reason, streams included. Before, a cut off or filtered answer was recorded as `stop`.

  `tool_calls` is written as `tool_call` for a tool call result, and as `stop` for a plain structured answer. `guardrail` is written as `content_filter`. No code changes are needed, but a dashboard that reads this field will start to see other values.

- 145ee4d: With `captureContent` and `vern-llm-guard`, captured output showed the real values the guard had redacted. It now shows the guard's tokens, and so does captured input, including for a target where `redactFor` returned `false`. Upgrade `vern-llm-guard` too. A `redact: (text) => guard.redactText(text)` added for this keeps working. Also, a cache hit or join returned after a rerun inside this middleware is no longer recorded as that attempt's output.
- Updated dependencies: vern-llm@3.3.0

## 0.3.0

### Minor Changes

- dec26dc: Calls with more than one chain get one attempt span per chain.

  A middleware that reruns the rest of the pipeline with `next.again()` runs attempts side by side. Each chain now tracks its own current attempt, so a second chain no longer closes the first one's span as abandoned. The attempt that answers keeps its usage, outcome and status, the attempts that were cancelled end with `vernllm.attempt.outcome: "unknown"`, and the attempt duration metrics include the answering attempt. Events carry their chain, so retries, fallbacks, rate limit waits and usage land on the right span. Calls with a single chain are unchanged.

- 49826ec: Add `endAttributes` and `otelLogFields`.

  `endAttributes(ctx)` adds attributes to the call span when it ends, after `finalResult` settles for a stream, so values only known at the end, such as a cost, can go on it. It is guarded and sanitized like `attributes`, and applied before the package's own end attributes, so it can never replace a `vernllm.*` or `gen_ai.*` one.

  `otelLogFields(ctx)` returns the call span's `traceId` and `spanId`, or `{}` when there is no valid span, for a log record to carry. It works with either middleware registered first.

### Patch Changes

- Updated dependencies: vern-llm@3.1.0

## 0.2.0

### Minor Changes

- f3ab557: Cache token attributes and custom span events. Needs `vern-llm` 3.0.0.

  Attempt spans set `gen_ai.usage.cache_read.input_tokens` and `gen_ai.usage.cache_write.input_tokens` when the provider reports them. Both are subsets of `gen_ai.usage.input_tokens`, as the GenAI conventions define. The token usage metric still records input and output only.

  Each event a middleware reports through `ctx.emit` becomes a span event on the call span, named after the event, with `vernllm.event.source`. The event's `data` is whatever the middleware passed, so it is left out unless you opt in, and no metric is recorded for custom events.

  ```ts
  otelMiddleware({ customEvents: { data: true, maxLength: 2048 } }); // default: on, no data
  otelMiddleware({ customEvents: false }); // record none
  ```

  Existing code keeps compiling. At runtime, spans gain the two cache attributes on calls that use the prompt cache, and a call whose middleware emits events gains span events. Set `customEvents: false` to keep spans as they were.

- 82ffcb4: Attempt spans now follow the provider request, and time to first chunk skips keep-alive pings. Needs `vern-llm` 3.0.0.

  An attempt span starts when the request is sent, after the rate limiter and every `transform`, and is the active span while it runs, so an HTTP client span nests under it. Its duration no longer includes rate limit waiting or later transforms. A call rejected before sending, by an open circuit, a full rate limit queue, a throwing `transform`, or a capability the model lacks, gets no attempt span, no duration point, and no count in `vernllm.total_attempts`.

  Time to first chunk runs from sending the request to the first content chunk. Pings, including those Claude sends while reasoning, no longer count, so reasoning models report a later, accurate value.

  `gen_ai.provider.name` uses the provider the adapter names before guessing from the model id. `providerNames` still wins.

  Input capture reads the request as sent, after every `transform`, so it is never skipped for ordering and `vernllm.content.skipped_reason` is gone. The default `priority` is `-1000` whether or not capture is on.

  Existing code keeps compiling. At runtime, dashboards see shorter attempt spans, fewer attempt spans, and later time to first chunk values for streams that ping first.

### Patch Changes

- 8846fbb: Telemetry fixes.

  `gen_ai.provider.name` no longer uses the target label. Unmapped targets are inferred from the model id (Claude with an `@version` suffix is `gcp.vertex_ai`), and `_OTHER` is used when that fails. Dashboards filtering on `primary` or `fallback[0]` need updating, or set `providerNames`.
  Input capture is skipped when any middleware sorts after it, so a later redactor can never be bypassed. The span gets `vernllm.content.skipped_reason` and a warning is logged once. Middleware without a `transform` counts too, so give `otelMiddleware` the highest priority when capturing.
  `maxLength` now caps the whole attribute, JSON and marker included. Older messages that don't fit are dropped whole, not left as marker only parts. An attribute whose structure alone doesn't fit is left out instead of exceeding the limit.
  The `normalizeModel` cache is bounded.
  `gen_ai.request.temperature` is omitted for Anthropic, and for Claude on Bedrock, when thinking is on, since it is never sent.
  An attempt whose closing signal was missed ends with `vernllm.attempt.outcome` set to `unknown` instead of an error, and records no duration.

- Updated dependencies: vern-llm@3.0.0

## 0.1.0

### Minor Changes

- b0926d9: Add `vern-llm-otel`, an optional OpenTelemetry integration for `vern-llm`. One middleware turns every call into traces and metrics that follow the GenAI semantic conventions, and it uses only the public middleware system, so nothing about `vern-llm` itself changes.

  Each call becomes a `vernllm.call` span with one `chat {model}` span per attempt underneath, so every retry and fallback is visible. Token usage, duration, and time to first chunk are recorded as the `gen_ai.client.*` metrics, and retries, fallbacks, rate limit waits, and circuit breaker transitions are recorded as `vernllm.*` counters and histograms. Prompts and responses are never recorded unless you turn on `captureContent`, which supports `redact`, `maxLength`, and a per call `when` gate.

  ```ts
  import { VernLLM } from 'vern-llm';
  import { otelMiddleware } from 'vern-llm-otel';

  const llm = new VernLLM({
    client,
    model: 'gpt-4o',
    middleware: [otelMiddleware({ providerNames: { primary: 'openai' } })],
  });
  ```

  `vern-llm` and `@opentelemetry/api` are peer dependencies, and the package registers nothing globally: it uses whichever SDK your app has started. Streams are observed without touching `chunks` or `finalResult`. The GenAI semantic conventions are in Development status, so attribute and metric names can change in a later release.

  New package, first release.

### Patch Changes

- Updated dependencies [b6b1400]
- Updated dependencies [2de140f]
- Updated dependencies [7277ee1]
- Updated dependencies [0187299]
- Updated dependencies [00b1c0f]
- Updated dependencies [abac0fb]
  - vern-llm@2.9.0
