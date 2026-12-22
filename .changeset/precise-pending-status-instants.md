---
'@adcp/sdk': patch
---

Confirm seller-recorded pending reporting statuses when their status timestamps represent the same full-precision instant, including six-digit fractions and UTC offsets. Retain retries when the timestamps differ at microsecond precision.
