---
'@adcp/reporting-storage': minor
'@adcp/sdk': patch
---

Store reporting status snapshots gzip-compressed again, so large accounts can read them repeatedly. `reporting-storage` 0.3.6 and 0.3.7 compressed snapshots; 0.4.0 and later did not.

- The 128 MiB per-account cap on active snapshots now counts stored (compressed) bytes.
- One snapshot may expand to 256 MiB, up from 128 MiB. The limit is enforced while a stored row is decompressed. A larger snapshot returns `REPORTING_LEDGER_CAPACITY_EXCEEDED` with a message that asks for a shorter period or a narrower scope.
- Snapshots that fit one 8 MiB row use the `0.3.7` stored format, so `0.3.7` and this release read each other's rows. Larger ones use gzip-compressed shards, and older releases answer `NOT_FOUND` so the reader starts again.
- A process holds recently paged snapshots in memory (at most 192 MiB, for 60 idle seconds), so later pages no longer re-read and expand the stored snapshot.

Migration note: values that repeat across a snapshot's records are now held once, so records returned by `createSnapshot` and `readSnapshotPage` are read-only. Arrays on the snapshot and page are still copies you can change. To change a record, copy it first with `structuredClone`. No database migration is needed.
