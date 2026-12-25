---
'vern-llm-router': patch
---

Fixes for how the router spreads calls. No code change is needed.

- `least-busy` counts a stream as in flight until it ends or is cancelled, not only until its first content.
- `least-busy` breaks equal load by weight, or evenly without weights, instead of always picking the earlier target.
- A price of 0 is no longer treated as unknown. It ranks as one eighth of the cheapest price above 0, so failures on `effectiveCost` and other metrics still count against a free target.
- A warming target no longer hands its turn to a target with weight 0.
- With `isolateByModel` and a per call `model`, the primary's circuit is read for that model.
- A provider 429 now starts the cooldown when it comes from the last or only target, ends the call, or arrives mid stream. A local limiter rejection no longer starts one.
