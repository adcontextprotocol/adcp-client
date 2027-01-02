---
'@adcp/sdk': patch
---

fix(server): return the AdCP 4.0 `governance_agent` object as its `url`

AdCP 4.0 carries one `governance_agent` object on accounts and `sync_governance` rows in place of the one-item `governance_agents[]` array. Server responses now return that object as `{ url }`, matching the 4.0 response schema and what the SDK already does for the array. This covers the response builders, `createAdcpServerFromPlatform` (which previously omitted the object), responses a handler formats itself, submitted envelopes, idempotent replays, and task results from polling and webhooks. `update_media_buy`, `list_creatives` and `sync_creatives` responses now treat an embedded account the same way for both forms.

Requests are unchanged: the handler still receives the whole governance agent the buyer sent.
