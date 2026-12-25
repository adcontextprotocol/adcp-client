---
'@adcp/sdk': patch
---

Keep `details`, `field`, `suggestion`, `issues` and `retry_after` on `TaskResult.adcpError` when the seller returns the error in the response body's `errors[]` array. `extractAdcpErrorInfo` now projects the first `errors[]` entry exactly like the `adcp_error` envelope, so the same error gives the same `AdcpErrorInfo` in both forms. As a result, an `errors[]` `ACTION_NOT_ALLOWED` with valid `details` now gets an `ActionNotAllowedError` on `errorInstance`, and `getRetryDelay` honours the seller's `errors[0].retry_after` instead of the default delay.

In both forms, `retry_after` is kept when it is a finite, non-negative number or a numeric string such as `"30"` (converted to a number); other values such as `"soon"` or `-5` are dropped instead of giving a NaN or negative delay. A message-less `errors[]` entry now gets its `code` as `message`, as the envelope already did; the typed errors (`IdempotencyConflictError`, `IdempotencyExpiredError`, the account errors and `ActionNotAllowedError`) then keep the SDK's own guidance message rather than the bare code.

Behaviour change on `adcp_error`: a non-string `message`, `field` or `suggestion`, and `details` that are not a non-array object, are no longer copied onto `adcpError`. They remain in `result.data`.
