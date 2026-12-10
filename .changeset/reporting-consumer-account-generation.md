---
'@adcp/sdk': patch
---

Reliable Reporting consumer accounts can provide a non-secret `accountGenerationToken`. Result and error callbacks echo the token from the account configuration used by the run, even when `replaceAccounts` updates the roster while that run is active. This lets a buyer retain correct result attribution without stopping active revision reads.
