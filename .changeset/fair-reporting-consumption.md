---
'@adcp/sdk': patch
---

Drain Reliable Reporting revisions with no current consumer leaf before
revalidating acknowledged revisions, ordered by earliest deadline and period.
This lets bounded reconciliation runs make deterministic progress through an
overdue backlog even when callers provide periods newest first.
