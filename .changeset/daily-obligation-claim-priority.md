---
'@adcp/reporting-storage': patch
---

Claim due daily and Official reporting obligations first while reserving every fifth ordinary claim for intraday retries.

The effective-time order sorts each account's eligible due backlog for each claim. Large backlogs can increase claim CPU; this patch does not require a schema migration.
