---
'@adcp/reporting-storage': patch
---

Suppress `reporting.status_changed` when an empty first snapshot is the only health change. Other status changes still notify.
