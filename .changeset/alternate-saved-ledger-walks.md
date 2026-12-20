---
'@adcp/sdk': patch
---

When account slots are full, the reporting consumer alternates saved ledger walks with ordinary work. Accounts using `continueLedgerWithinLease` get a turn after saving progress at a deadline without raising the concurrency limit.
