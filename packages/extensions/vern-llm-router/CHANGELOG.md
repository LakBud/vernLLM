# vern-llm-router

## 0.1.1

### Patch Changes

- e5e433a: `router.preview()` now says it needs a `HealthSource` when `health` returns nothing, instead of asking for a `VernLLM` instance. Any object with `getCircuitStates()` works, so `preview()` runs with no `VernLLM` at all.

  ```ts
  const router = routerMiddleware({
    health: () => ({ getCircuitStates: () => [{ provider: 'main', index: 0 }] }),
    routes,
  });

  router.preview({ request });
  ```

  Existing code keeps compiling and behaves the same. Only the error message changed, so update any test that matched the old text.

- Updated dependencies: vern-llm@3.2.0

## 0.1.0

### Minor Changes

- ba5d612: First release of `vern-llm-router`, a middleware that picks the target order for each call from routes you write. Routes match on `context`, tools, JSON output or input size, and order targets by tiers, weights, least busy, or a ranking on latency, cost and quality. Targets with an open breaker or a rate limit go behind healthy ones, and `holdBack` does the same for a target named in a custom event, such as `data.target`, for `holdMs` (default 10 seconds, at most 60). Every call emits a `router.decision` event, and `apply: false` runs it in shadow mode.

  ```ts
  import { VernLLM } from 'vern-llm';
  import { routerMiddleware } from 'vern-llm-router';

  const router = routerMiddleware({
    health: () => llm,
    holdBack: [{ event: 'my.slow', holdMs: 5_000 }],
    routes: [
      { name: 'tools', when: { hasTools: true }, exclude: ['small'] },
      { name: 'default', strategy: 'balanced', targets: [['main'], '*'] },
    ],
  });

  const llm = new VernLLM({
    client,
    model: 'main',
    fallback: [{ client: smallClient, model: 'mini', name: 'small' }],
    middleware: [router],
  });
  ```

  A new package, so existing code keeps compiling and behaving the same at runtime. It never adds a target, and a failure while deciding runs the call as it would be without a router.

### Patch Changes

- Updated dependencies: vern-llm@3.1.0
