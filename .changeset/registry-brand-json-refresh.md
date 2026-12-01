---
'@adcp/sdk': patch
---

Refresh the registry OpenAPI snapshot and generated types for the published on-demand brand.json refresh endpoint (adcontextprotocol/adcp#9285): `POST /api/brands/{domain}/refresh`, operation `refreshBrandJson`. It re-reads a domain's live `/.well-known/brand.json` through the same validation and persistence path as the scheduled crawler, and returns the stored record before and after, with `status` (`refreshed` / `not_applicable` / `origin_unavailable` / `origin_invalid`), `changed`, and the evicted cache count. Any authenticated caller may use it; it is rate limited to 5 minutes per domain and 30 requests per user per hour.

The change is purely additive — one new path and one new operation, with no change to any existing path, operation or schema. It adds no public API surface: `paths`, `operations` and `components` are not re-exported from the package root or from the `./registry` subpath, and `RegistryClient` gains no method. Callers who want to drive the endpoint today must still call it directly.
