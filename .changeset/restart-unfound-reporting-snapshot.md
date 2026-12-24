---
'@adcp/sdk': patch
---

The reporting reader restarts its ledger walk when a later page reports that the saved snapshot is not found, as it can while instances on two versions serve one account. It previously kept the cursor until the snapshot expired and every server refused it.
