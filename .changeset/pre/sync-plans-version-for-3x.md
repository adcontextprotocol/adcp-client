---
'@adcp/sdk': patch
---

fix: send 3.x peers a valid `sync_plans` answer, and don't send them `webhook_url: null`

**`sync_plans` answers.** In AdCP 4.0 a plan with `status: 'error'` has `errors`, and no `version` if it never existed. Every 3.x release requires `version` on each plan, and 3.0 to 3.2 refuse `errors` there, so the answer a handler wrote to the 4.0 types was invalid for all of them. A 3.x caller now gets:

- `version: 0` on such a plan, meaning that it has no version yet. A `version` the handler gives is kept, and an `active` plan never gets one.
- the plan's `errors` in the answer's own `errors`, for callers on 3.0 to 3.2. Each has a `field` that names the plan, such as `plans[1]`. A 3.3 caller still gets them on the plan.

Both are reported through `onVersionTranslation`, the added field as `addedFields`. A client still reads a 3.x seller's `version: 0` as it was sent.

**Removing a list's webhook.** AdCP 4.0 removes it with `webhook_url: null` on `update_property_list` and `update_collection_list`. No 3.x schema accepts `null`, so the client now refuses the call before it sends anything, and says what to do instead.
