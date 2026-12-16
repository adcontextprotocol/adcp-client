---
'@adcp/sdk': patch
---

Reliable Reporting consumers now save the last validated ledger page when the status read reaches its deadline. The next run resumes at the interrupted page without repeating completed pages or acknowledging an incomplete snapshot.
