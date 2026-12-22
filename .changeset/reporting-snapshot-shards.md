---
'@adcp/reporting-storage': patch
---

Store large Reliable Reporting ledger snapshots in bounded, immutable shards so status reads can include more than 10,000 pending or overdue obligations and issues under one stable cursor and observation boundary.
