---
'@adcp/sdk': patch
---

Confirm seller-recorded pending reporting statuses when their status and period timestamps represent the same full-precision instants, including six-digit fractions and UTC offsets. Retain retries when the timestamps differ at microsecond precision.
