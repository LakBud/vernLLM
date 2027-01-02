---
'vern-llm-router': patch
---

With `stickyBy`, a target that drops out now moves only its own users, spread over the rest by weight. Before, others could move too.

While every target is available, each user keeps the first target they had before. A call that lacks a target the route names, or that a target can't serve (tools, context size), can pick another first target for some users once on upgrade.

A target missing from the call keeps the other users in place only when the route names it in `targets`.
