---
'@adcp/reporting-storage': patch
---

Apply the PostgreSQL reporting snapshot limit of 10,000 items separately to each collection. Status reads can now page through more than 10,000 combined items while retaining the existing snapshot byte limits.
