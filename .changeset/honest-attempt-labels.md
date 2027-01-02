---
'vern-llm': patch
---

In the `usage failure` log line, a stream failure before any content is now numbered like a plain call's (`attempt 1/3`) instead of called terminal. That holds even when no retry follows in the end, as with a 400, a refusal or an empty retry budget. A check that fails a finished stream now says it is terminal instead of numbering the attempt.
