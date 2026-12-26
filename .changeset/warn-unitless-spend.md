---
'@adcp/sdk': patch
---

Warn once per offering at setup when a reporting offering declares `spend` without a currency unit. Its spend totals are published without a currency and buyers refuse those revisions. Confirm which currency the source reports in, then declare `unit: 'currency'` or the matching ISO 4217 code. Undeclared spend stays unitless, and published totals and digests are unchanged.
