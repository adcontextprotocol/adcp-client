---
'@adcp/reporting-storage': minor
---

Add an inactive configuration transaction scope on the concrete PostgreSQL ledger store. It enlists fixed-family reads and immutable configuration insert/replay on one client, seals and drains callback operations, validates complete effects, and distinguishes acknowledged commits, cleanup failures and unknown commit outcomes. Existing standalone APIs and schema remain unchanged. The scope does not provide host adoption, lifecycle operations or automatic uncertain-outcome recovery.
