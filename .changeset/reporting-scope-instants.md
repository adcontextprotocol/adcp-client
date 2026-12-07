---
'@adcp/sdk': patch
---

Compare Reliable Reporting period boundaries and scope cutoffs as RFC 3339 instants during buyer reconciliation. Equivalent timestamp spellings such as `Z`, `.000Z`, and `+00:00` now match, while invalid timestamps and different instants remain mismatches.
