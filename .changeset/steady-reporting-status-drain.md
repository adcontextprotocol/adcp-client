---
'@adcp/sdk': patch
---

Clear durable pending consumer statuses when the seller ledger confirms the same stable statement ID and exact content. Require recorded and unchanged acknowledgements to echo the submitted content and a valid recording time. Report content conflicts while retaining the pending retry.
