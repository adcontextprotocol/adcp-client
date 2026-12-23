---
'@adcp/sdk': minor
---

Framework tools now reject a request that fails its AdCP JSON Schema with `adcp_error.code: 'INVALID_REQUEST'` instead of `VALIDATION_ERROR` (#3674). The spec defines `INVALID_REQUEST` for a request that is malformed, misses a required field or violates a schema constraint, and reserves `VALIDATION_ERROR` for failures beyond schema validation. Custom tools, `tasks_get` and `comply_test_controller` already answered `INVALID_REQUEST` (#3670), so a server now gives one code for one mistake. See [Request-schema errors use `INVALID_REQUEST`](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/migration-16-to-17.md#request-schema-errors-use-invalid_request) in the 16 → 17 migration guide.

- **Wire change (breaking for buyers that match `VALIDATION_ERROR`).** With `validation.requests: 'strict'` (the default outside production), these now answer `INVALID_REQUEST`:
  - spec tools such as `create_media_buy`, including a missing `idempotency_key` and the identity 3.3 request overlays
  - `get_task_status` and `list_tasks`, including a malformed `account`
  - `get_adcp_capabilities`
  - `sync_accounts` per-account rows for a notification event type the schema does not allow
  - the reporting ledger handlers' `pagination` checks, which mirror the schema so a request gets the same code with or without framework validation

  The rest of the envelope is unchanged: `recovery: 'correctable'`, `field`, `issues`, `details.issues` (`side: 'request'`), `context` and `adcp_version`. **Buyers that match `VALIDATION_ERROR` to detect a schema rejection must also match `INVALID_REQUEST`.** The SDK's buyer retry policy already treats both as `mutate-and-retry`.

- **Unchanged.** A handler response that fails its schema stays `VALIDATION_ERROR`, as do `refine_proposals` request checks (the SDK's refinement validator mixes shape checks with business rules), errors handlers raise, and the `sync_accounts` row that refuses `delete_missing` while event types are invalid.
- **Storyboards.** The compliance steps for a missing `idempotency_key`, error compliance and notification event scope already accept either code. `reporting_core`'s `exact_nonempty_reject_mixed_selector` pins `VALIDATION_ERROR` for a `get_media_buy_delivery` request its schema rejects, so under strict request validation that step now sees `INVALID_REQUEST`, the code the `get_media_buy_delivery` reference gives for a filter that violates its schema constraints.
