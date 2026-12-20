---
'@adcp/sdk': patch
---

Retry a timed-out reporting changes check once from the last confirmed checkpoint so a temporary failure does not restart the full ledger read or acknowledge an unverified notification.
