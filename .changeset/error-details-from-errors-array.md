---
'@adcp/sdk': patch
---

Keep `details`, `field`, `suggestion`, `issues` and `retry_after` on `TaskResult.adcpError` when the seller returns the error in the response body's `errors[]` array. `extractAdcpErrorInfo` now projects the first `errors[]` entry exactly like the `adcp_error` envelope, so the same error gives the same `AdcpErrorInfo` in both forms. A message-less `errors[]` entry now gets its `code` as `message`, as the envelope already did.
