---
'@adcp/sdk': patch
---

Give newly advertised daily reports priority over retries of revisions already reported as unreadable. Retry those revisions alongside integrity rechecks, and give a replacement revision its own first read.
