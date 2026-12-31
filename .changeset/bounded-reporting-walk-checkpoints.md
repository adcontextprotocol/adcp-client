---
'@adcp/sdk': patch
---

Allow reporting consumers to complete large ledger walks when a later revision-read checkpoint exceeds the PostgreSQL state limit. The last stored page remains available for a retry, and notification acknowledgement still follows successful reconciliation.
