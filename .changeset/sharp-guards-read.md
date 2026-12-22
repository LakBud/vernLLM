---
'vern-llm-guard': minor
---

Checks now see more of a call, so some calls that passed before are blocked.

- JSON text is read with its escapes decoded, so a secret or email after `\n` or `\t` in tool arguments, tool results, history or streamed answers is found. Only the value found is rewritten and the JSON stays valid. A redaction that runs across JSON syntax blocks the call.
- Property names in answers are checked and restored. Names that would become the same are numbered. The guard runs after a `schema`, and the result is not validated again, so a masked property name may no longer fit it.
- Class instances, `Map`s and `Set`s returned by a `schema` are checked and restored in a copy. The copy has no private fields.
- An output check that fails closed refuses an answer holding something it can't read: bytes, a `RegExp`, a boxed primitive, a `Promise`, a `WeakMap` or `WeakSet`, a `Date` with properties, a getter of the object's own, text under a symbol, or an object with no property of its own whose class has methods or getters. A `URL`, an `Error` and an answer that refers back to itself are checked, and refused only when they would have to be rewritten. A `Map` or `Set` that changes while it is checked is refused too.
- A card number with other digits before or after it, such as an order number or an expiry date, is found when it is written as one run or in the usual card groups (4 4 4 4 with 3 more at times, 4 6 5 or 4 6 4). More text that is not a card matches too: rows of four digit numbers look like cards and are matched noticeably more often than before.
