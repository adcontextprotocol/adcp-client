---
'@adcp/sdk': patch
---

Confirm seller-recorded pending reporting statuses when their status and period timestamps represent the same full-precision instants, including six-digit fractions and UTC offsets. Validate calendar dates in the shared reporting instant comparator, accept conformant bare and compact offsets, and retain retries when timestamps are invalid or differ at microsecond precision.
