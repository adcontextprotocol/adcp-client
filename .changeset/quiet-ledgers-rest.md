---
'@adcp/sdk': minor
'@adcp/reporting-storage': minor
---

Skip `reporting.ledger_changed` delivery for empty first snapshot revisions while preserving notifications for later or non-empty revisions, backed by durable logical-slice commit history. Publish the SDK port input for authoritative slice firstness and the storage migration that retains it.
