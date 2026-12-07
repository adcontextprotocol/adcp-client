---
'@adcp/sdk': minor
---

Export `canonicalParamDefault(kind, key)` from `@adcp/sdk/v2/projection`. It returns the value an omitted canonical-format parameter compares as: the parameter's schema `default`, or the default every canonical that declares the parameter agrees on (so `asset_source` on `display_tag` resolves to `buyer_uploaded`). It returns `{ value }`, or `undefined` when no agreed default exists. This is the rule the SDK's own `v1_format_ref` narrowing check uses (#3863), so a downstream readiness check can stop flagging a seller whose format option omits a defaulted parameter. Each call now returns a fresh copy, so a caller cannot mutate the memoized default.
