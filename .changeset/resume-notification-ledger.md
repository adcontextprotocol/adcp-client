---
'@adcp/sdk': patch
---

Resume a notification's saved reporting ledger after a load deadline before returning it to the queue. Each of up to two continuations takes a fresh lease and reads from the saved page without repeating the change probe. Hard limits and failures without progress still stop the walk.
