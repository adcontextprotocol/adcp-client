---
'@adcp/sdk': patch
---

fix(runner): accept an HTTP 401/403 with a JSON-RPC error body as an authorization denial

The `property_list_reference_resolution` storyboard checks that a credential issued for one property list can't read or change anything else. It read the body's `error` member only as an OAuth string, so a seller that refused correctly with HTTP 403 and a JSON-RPC error object failed with "authorization denial was not established".

A 401 or 403 now counts as a denial when its body is a well-formed JSON-RPC error, or when its `WWW-Authenticate` header says `invalid_token`, `insufficient_scope` or `invalid_client`. It still doesn't count when the body carries list data, one of JSON-RPC's own errors without such a header (method not found, for example), or an AdCP code for something else, such as `INVALID_REQUEST`.
