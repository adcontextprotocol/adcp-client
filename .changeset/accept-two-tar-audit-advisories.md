---
'@adcp/sdk': patch
---

Extend the existing dev-only node-tar audit exception to GHSA-5qxq-cgm8-6j7r and GHSA-343g-5v7x-x325. This does not patch tar: both advisories require tar 8, which needs Node 22 while the SDK still supports Node 20. The exception remains limited to tar outside the production dependency tree and is removed when Node 20 support is dropped.
