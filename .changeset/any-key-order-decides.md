---
'vern-llm-policy': patch
---

A rule now decides the same way whatever order the keys of its patterns are written in. A part that throws, or asks for unknown labels, no longer blocks a call when another part already settles the pattern.

```ts
// Never applies to tenant "other", even with unknown labels
{ id: 'acme-pii', forbid: { zdr: false }, when: { labels: 'pii', context: { tenant: 'acme' } } }
```

This also holds for `any`: one matching member is enough. Errors that no longer matter are not listed in the decision. So an exception can now apply where a throwing part used to stop it, and a rule with `onError: 'open'` can now deny where a throwing part used to skip it.
