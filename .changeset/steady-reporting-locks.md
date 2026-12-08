---
'@adcp/sdk': patch
'@adcp/reporting-storage': patch
---

Keep reporting publication queued for a bounded account-lock wait, project status snapshots without holding the publication lock, and retry contended configuration generations independently.
