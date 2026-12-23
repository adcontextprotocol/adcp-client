---
'@adcp/sdk': patch
---

Sync the registry OpenAPI schema and generated types so callers can read the optional `compliance.not_graded_reason` (`needs_credentials`) that `refreshAgent` returns when a run could not grade the agent.
