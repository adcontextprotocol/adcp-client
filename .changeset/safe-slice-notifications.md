---
'@adcp/sdk': patch
'@adcp/reporting-storage': minor
---

Determine first empty reporting notifications from live revisions and retirement tombstones, so rolling writers cannot lose notifications and fresh installs need no slice-history backfill.

Migration: version 0013 is a no-op marker. Existing slice-history tables may remain; no trigger, backfill, worker stop, or manual cleanup is needed for this change.
