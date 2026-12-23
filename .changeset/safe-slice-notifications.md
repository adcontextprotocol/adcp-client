---
'@adcp/sdk': patch
'@adcp/reporting-storage': minor
---

Decide whether a first empty snapshot needs a notification from the persisted revisions and retirement tombstones, so rolling writers cannot lose notifications and fresh installs need no slice-history table or backfill. The retired-obligation lookup examines at most 100 candidates and notifies when there are more.

Migration: run `npx adcp-reporting-storage migrate` before starting the new workers. No worker has to stop.

- `0013` is now a version marker only.
- `0016` adds a trigger where `adcp_reporting_revision_slice_history` already exists, so 0.4.0 to 0.5.3 workers keep notifying. The trigger protects revisions written after it is installed, and does not repair history from an earlier unsupported overlap.
- `0017` concurrently indexes retirement tombstones by account and period.
- Running 0.4.0 to 0.5.3 against a database that has only the `0013` marker, including as a rollback, is not supported. 0.3.7 is unaffected.
- The old table and trigger can be dropped once no 0.4.0 to 0.5.3 worker can run again.
