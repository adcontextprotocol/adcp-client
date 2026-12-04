---
'@adcp/sdk': patch
---

The Zod code generator accepts a bounded `targeting_kvs` list. Its trusted-match post-processor required the generated `TargetingKvsSchema` to end in `.passthrough())`, so a `maxItems` bound on `trusted-match/{context-match-response,provider-context-match-response}.json#/definitions/targeting_kvs`, which generates a trailing `.max(N)`, failed generation. That is why AdCP 3.3.0 deferred the two list bounds. The post-processor now keeps any trailing `.min(N)`/`.max(N)`/`.length(N)` while it still sets the item's unknown-key policy from source, so AdCP can apply the bounds in a later 3.3.x patch. Generated output for the 3.3.0 bundle is unchanged: it has no list bound, and `key`/`value` keep their 255-character limit.
