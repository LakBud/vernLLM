---
'vern-llm': minor
---

`getCircuitStates()` and `readCircuitStates()` now report each target's configured `model`.

```ts
llm.getCircuitStates();
// [{ provider: 'openai', index: 0, model: 'gpt-4o', isFallback: false, ... }]
```

Existing code keeps behaving the same. Code that builds a `TargetCircuitState` by hand, such as a test double, needs the new field to compile.
