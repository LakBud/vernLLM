---
'vern-llm-guard': minor
---

`guardMiddleware` now has `redact()` and `restore()`, to redact and restore text or messages outside a call, around any SDK. `redact()` runs the checks and swaps what `redact` checks find for the same keyed tokens a call sends, and gives a `GuardResult`, a `RedactSession` and the redacted `text` or `messages`. `restore()` puts the session's values back in an answer. New types: `RedactInput`, `RedactOutput`, `RedactSession`, `RestoreOptions` and `RestoreOutput`.

How it differs from a call:

- **`redactFor` is never asked,** since there is no target outside a call. Every value a `redact` check finds is replaced.
- **Every check runs before `redact()` returns,** `parallel` checks included, so a slow one adds its time.
- **`restore()` runs no output checks.** Call `evaluate({ text, phase: 'output' })` on the restored text to check an answer. Unlike a call, that also flags what the user sent.

A session holds its values in memory only, works only with the guard that made it, and still restores after `update()`.

Fixed for calls too:

- **Overlapping `redact` findings become one token.** Before, a finding that overlapped an earlier one was dropped, and any part of it past the earlier one was sent raw.
- **A value that also appears inside a token no longer breaks it.** Before, turning raw echoes back into tokens could rewrite part of a token, so it was not restored.
- **An echo of a value found under two labels is masked when either check masks it.** Before, the echo followed whichever token the value got first.
- **A streamed JSON answer or tool call masks an escaped echo too.** Before, a `restore: false` value with a quote or a backslash, echoed inside a JSON string, came back raw.
- **When the output gate itself fails and the guard fails open, the answer is restored the same way.** Before, a raw echo of a `restore: false` value came back unmasked, a streamed tool call kept its tokens, the whole answer of a stream kept its tokens too, and its report counted no restored tokens.

`GuardMiddleware` has two new required methods. Code that calls the guard is unaffected. An object you build yourself and annotate as `GuardMiddleware`, such as a test double, must add `redact` and `restore`.
