---
'vern-llm-guard': patch
---

`patterns()` finds more values, so a call that passed before may now be labeled, redacted or blocked.

- Email addresses with Latin, Greek or Cyrillic letters, such as `josé@example.com` or `user@müller.de`. Such a letter written right against an address is now read as part of it. In `+47 22 33 53 52.josé@x.com` the address takes `52.` from the number, and the rest of the number is no longer found.
- IBANs written all in lowercase, at the exact length of their country. Mixed case is still not found.
- A phone number beside a date, such as `2026-12-22 415-555-2671`. This also adds matches that are not phone numbers: in `2026-12-22 404 1532 8080` the digits after the date are now read as one.
- More phone numbers right after another find, such as an IBAN, are now found, but not all of them.
