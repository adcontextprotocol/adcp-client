---
'@adcp/sdk': patch
---

fix(schemas): validate `MCPWebhookPayloadSchema.result` against the envelope's `task_type`

`MCPWebhookPayloadSchema` used the untagged `AdCPAsyncResponseDataSchema` union for `result`. A Zod union keeps the first arm that parses, so a failed `create_media_buy` result was read as a `get_products` response, and a result that is invalid for its task was accepted when any other task's arm matched it. The schema is now a discriminated union on the required `task_type`: each task validates `result` against its own async result schemas only, derived at generation time from the bundled manifest. Task types without async result schemas (for example `sync_accounts`) still accept any arm of the union, as before. `AdCPAsyncResponseDataSchema` itself is unchanged and now documents that it does not dispatch.
