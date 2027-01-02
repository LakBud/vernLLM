# vern-llm-logger

## 0.3.0

### Minor Changes

- c017bd5: `dispose()` now returns a promise that waits for pending async sink writes and `onSummary` calls, so the last entries are not lost on exit. It waits at most `timeoutMs` (default 5000) and never rejects.

  ```ts
  // Before: async writes still pending were lost
  logger.dispose();
  process.exit(0);

  // After, letting Node end by itself so console output is written too
  await logger.dispose({ timeoutMs: 2000 });
  process.exitCode = 0;
  ```

  Code that does not await it keeps compiling and writes the pending error groups at once, as before. A sink that never answers can now keep the process running for up to `timeoutMs` after `dispose()`. A hand written stand in typed as `LoggerMiddleware` must return a promise from `dispose`.

### Patch Changes

- 6bba9d6: An answer cut off before any output, now reported as `response_truncated`, still counts as a quality failure.
- eafd54e: Error grouping no longer drops the record that shows a circuit breaker change. A change that arrives after its call was recorded was lost, and is now written as its own `breaker` entry. `level` still applies, so at `warn` or `error` a successful fallback call that opened the breaker is still filtered out.

  A sink, `onSummary`, enricher or dimension that keeps failing is now logged once each, instead of on every call. No code changes are needed.

- c017bd5: A very long `window.durationMs` or `summary.everyMs` no longer turns the logger's timer into one that fires every millisecond. No code changes are needed.
- 80f524b: An async `summary.onSummary` that rejects no longer crashes the process. The failure is logged once as `[VernLLM] logger: onSummary failed`, like a failing sink.
- Updated dependencies: vern-llm@3.3.0

## 0.2.0

### Minor Changes

- fd4d9d4: `logger.record()` logs a call made outside VernLLM, through the same rolling stats, slow call detection, error grouping, sampling and sink as a VernLLM call. It takes a `FinishedCall` and writes the record a VernLLM call with the same facts would write.

  ```ts
  const logger = loggerMiddleware({ sink: jsonSink() });

  logger.record({ provider: 'openai', model: 'gpt-4o', durationMs: 840, usage });
  logger.record({ provider: 'openai', model: 'gpt-4o', durationMs: 120, error });
  ```

  Errors are classified like a VernLLM call's, and only `type`, `code` and `status` are kept. A call with an invalid field is dropped and reported through the `logger` option, and `record()` never throws. `logger.stats` then fits the router's `stats` option for calls made with any SDK.

  Existing code keeps compiling and behaves the same. `FinishedCall` is a new exported type.

### Patch Changes

- Updated dependencies: vern-llm@3.2.0

## 0.1.0

### Minor Changes

- d7f3a2c: Introducing `vern-llm-logger`: structured call logs and rolling latency percentiles for vern-llm, built only on its public middleware system. It writes one record per call with the attempt path, outcome (`ok`, `error`, `aborted`, `rejected`), timings, token counts and cache hits, and never prompt text, output or error messages. A call refused for its content with `content_blocked` is logged as `rejected`, not as an error. Calls that run more than one chain with `next.again()` take their path, latency and usage from the kept chain only, so a cancelled chain never skews the latency series. Custom events in the `usage.*`, `policy.*`, `router.*`, `guard.*` and `hedge.*` namespaces are kept by default.

  ```ts
  import { VernLLM } from 'vern-llm';
  import { jsonSink, loggerMiddleware } from 'vern-llm-logger';

  const logger = loggerMiddleware({ sink: jsonSink(), slowCall: { aboveLivePercentile: 0.99 } });
  const llm = new VernLLM({ client, model: 'gpt-4o', middleware: [logger] });

  logger.stats.quantile({ provider: 'openai' }, 0.99); // rolling p99 in ms
  ```

  A new package, so existing code keeps compiling and behaving the same at runtime. It reads `CallResult.cache` from vern-llm, so it needs a vern-llm release that has it.

### Patch Changes

- Updated dependencies: vern-llm@3.1.0
