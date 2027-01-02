# vern-llm-policy

## 0.1.1

### Patch Changes

- dfd0e1c: A rule now decides the same way whatever order the keys of its patterns are written in. A part that throws, or asks for unknown labels, no longer blocks a call when another part already settles the pattern.

  ```ts
  // Never applies to tenant "other", even with unknown labels
  { id: 'acme-pii', forbid: { zdr: false }, when: { labels: 'pii', context: { tenant: 'acme' } } }
  ```

  This also holds for `any`: one matching member is enough. Errors that no longer matter are not listed in the decision. So an exception can now apply where a throwing part used to stop it, and a rule with `onError: 'open'` can now deny where a throwing part used to skip it.

- 145ee4d: A streamed `cachedCall` join now gets its `policy.cross_join` event and warning when it joins before the shared stream opens, or joins a plain `cachedCall`. No code changes are needed.
- fe8cfc7: A streamed `cachedCall` join is now checked for `policy.cross_join` when its stream ends, so the event names the target that answered. Before, a fallback after the stream opened could miss a forbidden target, or report one that never answered.

  A shared stream that fails no longer reports a join, since no answer was handed over.

  No code changes are needed.

- Updated dependencies: vern-llm@3.3.0

## 0.1.0

### Minor Changes

- b52dd9c: First release of `vern-llm-policy`, a middleware that decides which providers and models a call may use, and whether it may run at all. Rules allow or forbid targets by facts such as `name`, `model`, `provider` and attributes you declare, optionally `when` the call matches, and a forbid always wins. A call left with no target fails with `policy_denied` before any provider is contacted. `mode: 'audit'` reports what a rule would remove without enforcing it, and `policy.evaluate()` returns a decision from plain data for tests.

  ```ts
  import { VernLLM } from 'vern-llm';
  import { policyMiddleware } from 'vern-llm-policy';

  const policy = policyMiddleware({
    targets: {
      'openai-us': { region: 'us', zdr: false },
      'openai-eu': { region: 'eu', zdr: true },
    },
    rules: [
      { id: 'suspended', forbid: 'all', when: { context: { tenantStatus: 'suspended' } } },
      {
        id: 'eu-residency',
        forbid: { not: { region: 'eu' } },
        when: { context: { region: 'eu' } },
      },
    ],
  });

  const llm = new VernLLM({ client, model, fallback, middleware: [policy] });
  ```

  A new package, so existing code keeps compiling and behaving the same at runtime. A failure of the policy itself denies the call, since `onError` is `closed` by default.

### Patch Changes

- Updated dependencies: vern-llm@3.1.0
