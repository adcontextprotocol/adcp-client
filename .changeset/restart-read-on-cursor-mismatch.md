---
'@adcp/sdk': patch
---

Restart a paged reporting status read, within `maxSnapshotRestarts`, when the seller refuses a cursor from that read with `CURSOR_SNAPSHOT_MISMATCH` and sends no `status`, as a Python seller does during a rolling deploy. `client.reporting.reconcile()` now restarts too, with or without a `status`, and reports `SNAPSHOT_CHANGED` instead of `TASK_FAILED` as the account error code when the ledger never settles.
