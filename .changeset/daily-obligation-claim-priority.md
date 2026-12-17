---
'@adcp/reporting-storage': patch
---

Claim due daily and Official reporting obligations ahead of recent intraday retries while preserving a turn for older retries.

The effective-time order sorts each account's eligible due backlog for each claim. Large backlogs can increase claim CPU; this patch does not require a schema migration.
