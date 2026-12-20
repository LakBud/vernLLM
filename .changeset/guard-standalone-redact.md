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

- **Overlapping findings are replaced as one.** Before, a finding that overlapped an earlier one was dropped, and any part of it past the earlier one was left raw: in the request, in a masked answer, in a stream and in `redactText`.
- **A value that also appears inside a token no longer breaks it.** Before, turning raw echoes back into tokens could rewrite part of a token, so it was not restored.
- **Masking wins for a value, whatever its label.** Once a check masks a value, every token for it restores as the mask, and inside a longer value it is masked too, in an echo or in that value's token. Before, an echo or another token could give it back.
- **A streamed JSON answer or tool call masks an escaped echo too, however it is escaped.** Before, a `restore: false` value with a quote or a backslash, or spelled with other escapes, came back raw.
- **A stream holds text that may still become a value it knows, in either release mode.** This covers a value that overlaps another one still arriving, and a token is always sent whole. Before, the start of a value split across chunks could be sent raw, and once its token replaced it the stream could send broken text or stop early.
- **When the output gate itself fails and the guard fails open, the answer is restored the same way.** Before, a raw echo of a `restore: false` value came back unmasked, a streamed tool call kept its tokens, the whole answer of a stream kept its tokens too, and its report counted no restored tokens.

`GuardMiddleware` has two new required methods. Code that calls the guard is unaffected. An object you build yourself and annotate as `GuardMiddleware`, such as a test double, must add `redact` and `restore`.
