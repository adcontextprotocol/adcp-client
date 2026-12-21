---
"@adcp/sdk": patch
---

Fix a failure when saving or resuming a reporting ledger walk with application callbacks attached to expected periods. The consumer now uses only declared reporting period fields to validate the saved walk, so local callbacks no longer cause a JSON canonicalization error.
