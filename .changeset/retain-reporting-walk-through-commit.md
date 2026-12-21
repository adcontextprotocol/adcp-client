---
"@adcp/sdk": patch
---

Keep the last resumable reporting ledger page until the consumer confirms its changes cursor. A worker interrupted during revision processing can retry the final page under a new lease when the request, coverage and prior cursor still match.
