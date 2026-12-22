---
'@adcp/sdk': minor
---

Add `parseMCPWebhookPayload` to `@adcp/sdk/webhooks` for already-authenticated MCP webhook bodies (#3846). `MCPWebhookPayloadSchema` validates `result` against an untagged union of every task's async results, so a failed `create_media_buy` result also parses as a `get_products` response. The new helper validates the selected release's envelope schema, including its rejected `get_products` rule, and checks a `completed` or `failed` result against the response schema of the envelope's `task_type`. Interim results are accepted as the envelope schema accepts them. It returns `{ ok: true, taskType, resultSchema, envelope, result }` or a `webhook_envelope_invalid`, `webhook_unknown_task_type` or `webhook_result_invalid` error with readable paths. `MCPWebhookPayloadSchema` and `AdCPAsyncResponseDataSchema` are unchanged; their JSDoc now says the union is structural and points to the helper.
