---
"@adcp/sdk": patch
---

When a startup or scheduled poll joins a reporting notification, wait for the notification's bounded retries before reporting a ledger deadline. This prevents a temporary deadline from blocking the next saved page.

Set `continueLedgerWithinLease: true` on a consumer account to keep its execution slot and renewing lease through up to two additional ledger loads with saved progress. This applies to notifications and manual reads that resume a saved walk. Other accounts retain the existing scheduling behavior.
