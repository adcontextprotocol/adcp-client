---
'@adcp/sdk': minor
---

Framework tools now reject a request that fails its AdCP JSON Schema with `adcp_error.code: 'INVALID_REQUEST'` instead of `VALIDATION_ERROR` (#3674). The spec defines `INVALID_REQUEST` for a request that is malformed, misses a required field or violates a schema constraint, and reserves `VALIDATION_ERROR` for failures beyond schema validation. Custom tools, `tasks_get` and `comply_test_controller` already answer `INVALID_REQUEST` (#3670), so a server now gives one code for one mistake.

**Wire change.** Sellers send a different code for the same rejection. Both codes are in the spec's error enum and both are `recovery: 'correctable'`.

These now answer `INVALID_REQUEST`:

- `sync_reporting_status` envelope rejections, **in every validation mode, production included**: the framework always validates this envelope strictly, whatever `validation.requests` says.
- With `validation.requests: 'strict'`, which is the default when `NODE_ENV` is not `production`:
  - spec tools such as `create_media_buy` and `get_products`, including a missing `idempotency_key` and the identity 3.3 request overlays
  - `get_task_status` and `list_tasks`
  - `get_adcp_capabilities`
  - `sync_accounts` per-account rows (`accounts[].errors[].code`) for a notification event type the schema does not allow
- In every mode:
  - the `get_task_status` / `list_tasks` `account` check
  - the `pagination` checks of the reporting ledger handlers (`createReportingDeliveryHandler`, `createReportingStatusHandler`). They mirror the schema, so a request gets the same code with or without framework validation.

The rest of the envelope is unchanged: `recovery: 'correctable'`, `field`, `issues`, `details.issues` (`side: 'request'`), `context` and `adcp_version`.

These keep `VALIDATION_ERROR`:

- a handler response that fails its schema (`details.side: 'response'`), which is a seller defect, not a buyer error
- `refine_proposals` request checks, which run the SDK's refinement validator (it mixes shape checks with business rules), including a missing `idempotency_key` under strict validation
- errors your handlers raise, and the `sync_accounts` row that refuses `delete_missing` while event types are invalid

**Migration.**

- **Buyers:** if you match `VALIDATION_ERROR` to detect a schema rejection, also match `INVALID_REQUEST`, and read `adcp_error.issues` the same way for both. The SDK's buyer retry policy already treats both as `mutate-and-retry`.
- **Sellers:** tests that assert `VALIDATION_ERROR` for a malformed request need `INVALID_REQUEST`.
- **Storyboards:** the compliance steps for a missing `idempotency_key`, error compliance and notification event scope already accept either code.
