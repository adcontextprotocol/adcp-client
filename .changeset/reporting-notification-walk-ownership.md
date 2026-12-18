---
"@adcp/sdk": patch
---

When a startup or scheduled poll joins a reporting notification, wait for the notification's bounded retries before reporting a ledger deadline. This prevents a temporary deadline from blocking the next saved page.
