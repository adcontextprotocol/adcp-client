---
'@adcp/sdk': patch
---

fix(server): send 3.x callers a valid `sync_plans` answer when a plan was never created

In AdCP 4.0 a plan with `status: 'error'` has `errors`, and no `version` if it never existed. Every 3.x release requires `version` on each plan, and 3.0 to 3.2 refuse `errors` there, so the answer a handler wrote to the 4.0 types was invalid for all of them.

A 3.x caller now gets `version: 0` on such a plan, meaning that it has no version yet, and no `errors`. Both are reported through `onVersionTranslation`, the added field as `addedFields`. A `version` the handler gives is kept, and an `active` plan never gets one. A client still reads a 3.x seller's `version: 0` as it was sent.
