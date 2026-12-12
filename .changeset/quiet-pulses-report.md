---
'@adcp/sdk': minor
---

Support source-local sub-day reliable-reporting periods, including opt-in inline instant-window fetches, change-only provisional re-reads and crash-safe publication replay. A scheduled restatement read now uses `trigger.kind: 'scheduled_poll'`; `retry` remains for another attempt at the same scheduled read.
