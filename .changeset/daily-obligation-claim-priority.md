---
'@adcp/reporting-storage': patch
---

Claim due daily and Official reporting obligations first while reserving every fifth ordinary claim for intraday retries.

The priority order sorts all eligible due obligations for global claims and one account's due obligations for account-scoped claims. A staging sort took 73 ms at 1,385 due rows. A default producer pass can perform up to 25 such sorts, so larger backlogs increase claim CPU. This patch does not require a schema migration.
