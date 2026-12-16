---
'@adcp/sdk': patch
---

Reliable Reporting consumers reuse MCP discovery across status pages in a single account's ledger walk. This leaves more of the load deadline for reading pages. Each walk starts a fresh connection scope.
