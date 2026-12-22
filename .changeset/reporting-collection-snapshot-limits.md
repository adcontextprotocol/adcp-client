---
'@adcp/reporting-storage': patch
---

Keep reporting snapshot revision, adjustment, and consumer status collections bounded at 10,000 entries, with specific errors when a collection exceeds its limit.
