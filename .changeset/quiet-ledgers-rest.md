---
'@adcp/reporting-storage': patch
---

Skip `reporting.ledger_changed` delivery for empty first snapshot revisions while preserving notifications for later or non-empty revisions, backed by durable logical-slice commit history.
