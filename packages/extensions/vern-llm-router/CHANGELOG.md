# vern-llm-router

## 0.2.0

### Minor Changes

- dfd0e1c: `router.preview()` now prices and scores each fallback target with its own model, as reported by `health`, instead of using `request.model` for all of them. The primary still uses `request.model`, so set it to what the call would send.

  A `HealthSource` may report `model` on each entry. Without it, as with an older `vern-llm`, `preview()` uses `request.model` as before.

  ```ts
  health: () => ({
    getCircuitStates: () => [
      { provider: 'main', index: 0, model: 'gpt-4o' },
      { provider: 'small', index: 1, model: 'gpt-4o-mini' },
    ],
  });
  ```

### Patch Changes

- ddfbadd: `capabilities: { jsonSchema: false }` now goes by the format each target would really be sent. Before, the primary's format decided for every target, so a call with only `schema` could reach a fallback that can't take a JSON schema, or skip one that would have used its JSON mode.
- fe33940: Fixes for how the router spreads calls. No code change is needed.

  - `least-busy` counts a stream as in flight until it ends or is cancelled, not only until its first content.
  - `least-busy` breaks equal load by weight, or evenly without weights, instead of always picking the earlier target.
  - A price of 0 is no longer treated as unknown. It ranks as one eighth of the cheapest price above 0, so failures on `effectiveCost` and other metrics still count against a free target.
  - A warming target no longer hands its turn to a target with weight 0.
  - With `isolateByModel` and a per call `model`, the primary's circuit is read for that model.
  - A provider 429 now starts the cooldown when it comes from the last or only target, ends the call, or arrives mid stream. A local limiter rejection no longer starts one.

- dfd0e1c: With `stickyBy`, a target that drops out now moves only its own users, spread over the rest by weight. Before, others could move too.

  While every target is available, each user keeps the first target they had before. A call that lacks a target the route names, or that a target can't serve (tools, context size), can pick another first target for some users once on upgrade.

  A target missing from the call keeps the other users in place only when the route names it in `targets`.

- Updated dependencies: vern-llm@3.3.0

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
