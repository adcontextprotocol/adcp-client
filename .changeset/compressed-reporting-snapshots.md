---
'@adcp/reporting-storage': minor
'@adcp/sdk': patch
---

Store reporting status snapshots gzip-compressed again, so large accounts can read them repeatedly. `reporting-storage` 0.3.6 and 0.3.7 compressed snapshots; 0.4.0 and later did not.

- The 128 MiB per-account cap on active snapshots now counts stored (compressed) bytes.
- One snapshot may expand to 256 MiB, up from 128 MiB, and hold 16,777,216 JSON values. Both limits are checked before a stored row is parsed, and the writer refuses what a reader would refuse. A larger snapshot returns `REPORTING_LEDGER_CAPACITY_EXCEEDED` with a message that asks for a shorter period or a narrower scope.
- Snapshots that fit one 8 MiB row use the `0.3.7` stored format, so `0.3.7` and this release read each other's rows. Larger ones use gzip-compressed shards, and older releases answer `NOT_FOUND` so the reader starts again.
- A process holds recently paged snapshots in memory (at most 192 MiB, or one larger snapshot on its own, for 60 idle seconds), so later pages no longer re-read and expand the stored snapshot.
- A process builds or loads one snapshot at a time, to bound concurrent snapshot work; the host must still reserve memory for snapshots alongside its other work. `setReportingSnapshotConcurrency(n)` allows more. Another request waits up to 10 seconds and then gets `SERVICE_UNAVAILABLE` with `recovery: transient` and `retry_after: 5`, and a request whose `signal` aborts leaves the queue at once. Upgrade `@adcp/sdk` with this release for that answer and for the signal.

Migration note: values that repeat across a snapshot's records are now held once, so records returned by `createSnapshot` and `readSnapshotPage` are read-only. Arrays on the snapshot and page are still copies you can change. To change a record, copy it first with `structuredClone`. No database migration is needed.
