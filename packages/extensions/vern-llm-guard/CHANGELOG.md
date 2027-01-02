# vern-llm-guard

## 0.3.0

### Minor Changes

- 7301640: Checks now see more of a call, so some calls that passed before are blocked.

  - JSON text is read with its escapes decoded, so a secret or email after `\n` or `\t` in tool arguments, tool results, history or streamed answers is found. Only the value found is rewritten and the JSON stays valid. A redaction that runs across JSON syntax blocks the call.
  - Property names in answers are checked and restored. Names that would become the same are numbered. The guard runs after a `schema`, and the result is not validated again, so a masked property name may no longer fit it.
  - Class instances, `Map`s and `Set`s returned by a `schema` are checked and restored in a copy. The copy has no private fields.
  - An output check that fails closed refuses an answer holding something it can't read: bytes, a `RegExp`, a boxed primitive, a `Promise`, a `WeakMap` or `WeakSet`, a `Date` with properties, a getter of the object's own, text under a symbol, or an object with no property of its own whose class has methods or getters. A `URL`, an `Error` and an answer that refers back to itself are checked, and refused only when they would have to be rewritten. A `Map` or `Set` that changes while it is checked is refused too.
  - A card number with other digits before or after it, such as an order number or an expiry date, is found when it is written as one run or in the usual card groups (4 4 4 4 with 3 more at times, 4 6 5 or 4 6 4). More text that is not a card matches too: rows of four digit numbers look like cards and are matched noticeably more often than before.

### Patch Changes

- 145ee4d: Middleware that records content, such as `vern-llm-otel`, now gets the guard's tokens for the values it redacted, even after the answer has had them put back. The answer you get is unchanged. Upgrade both to get this in traces. No code changes are needed.
- 9eead43: With `redactFor` returning `false`, `cachedCall` could store an answer holding one caller's real values and serve it to another. Such an answer is no longer cached, so each of those calls is paid for unless it joins a running request, which callers share only when they sent the same values. The same goes when the guard, or an enforced input `redact` or `block` check that is not `parallel`, fails open. Upgrade `vern-llm` too.

  A check's `when` is now asked once per call. It was asked again for each attempt, so one that changed its mind could send and cache a value the guard had already found.

  Raw answers already stored stay until they expire, so clear that cache after upgrading. With an input `redact` or `block` check whose detector has `callView: true`, callers share a running request only when all the guard reads in theirs is equal. Without that or `redactFor`, and with the guard and its checks failing closed, cache keys, hits, sharing and stored answers are as before.

- a3e3825: `patterns()` finds more values, so a call that passed before may now be labeled, redacted or blocked.

  - Email addresses with Latin, Greek or Cyrillic letters, such as `josé@example.com` or `user@müller.de`. Such a letter written right against an address is now read as part of it. In `+47 22 33 53 52.josé@x.com` the address takes `52.` from the number, and the rest of the number is no longer found.
  - IBANs written all in lowercase, at the exact length of their country. Mixed case is still not found.
  - A phone number beside a date, such as `2026-12-22 415-555-2671`. This also adds matches that are not phone numbers: in `2026-12-22 404 1532 8080` the digits after the date are now read as one.
  - More phone numbers right after another find, such as an IBAN, are now found, but not all of them.

- Updated dependencies: vern-llm@3.3.0

## 0.2.0

### Minor Changes

- e60da78: `guardMiddleware` now has `redact()` and `restore()`, to redact and restore text or messages outside a call, around any SDK. `redact()` runs the checks and swaps what `redact` checks find for the same keyed tokens a call sends, and gives a `GuardResult`, a `RedactSession` and the redacted `text` or `messages`. `restore()` puts the session's values back in an answer. New types: `RedactInput`, `RedactOutput`, `RedactSession`, `RestoreOptions` and `RestoreOutput`.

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

### Patch Changes

- Updated dependencies: vern-llm@3.2.0

## 0.1.0

### Minor Changes

- 44e33cc: First release of `vern-llm-guard`, a middleware that checks what goes into a call and what comes out, and can label it, redact values, or block it. Built in detectors cover emails, phone numbers, cards, IBANs, IPs, secrets and keywords. `openaiModeration()` checks for harmful content with OpenAI's free Moderation API, including images. `llmClassifier()` judges rules only you can describe with a model you give it, and can return a level per category and the exact text behind each finding. Answers are checked too, including streams and tool call arguments.

  ```ts
  import { VernLLM } from 'vern-llm';
  import {
    guardMiddleware,
    keywords,
    llmClassifier,
    openaiModeration,
    patterns,
  } from 'vern-llm-guard';

  const classifier = llmClassifier({
    llm: classifierLlm, // a VernLLM of its own, not the one this guard protects
    categories: { competitor: 'Names or compares against a competitor' },
    quotes: true,
  });

  const guard = guardMiddleware({
    version: '2026-10-31.1',
    checks: [
      { id: 'pii', detect: patterns(['email', 'card']), action: 'redact' },
      { id: 'banned', detect: keywords(['project-x']), action: 'block' },
      { id: 'harm', detect: openaiModeration({ client: openai, images: true }), action: 'block' },
      { id: 'rivals', detect: classifier.only('competitor'), action: 'redact', on: 'output' },
    ],
  });

  const llm = new VernLLM({ client, model, middleware: [guard] });
  ```

  A new package, so existing code keeps compiling and behaving the same at runtime. A call a check blocks fails with `content_blocked`.

### Patch Changes

- Updated dependencies: vern-llm@3.1.0
