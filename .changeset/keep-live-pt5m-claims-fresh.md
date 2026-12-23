---
'@adcp/reporting-storage': patch
---

Reserve alternating intraday producer turns for the newest due PT5M intervals while daily work, older retries, and history claims keep their bounded turns. No migration is required.
