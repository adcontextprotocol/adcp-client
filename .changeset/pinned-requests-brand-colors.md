---
'@adcp/sdk': patch
---

fix: clients pinned to an older release can send that release's requests again, and brand colors must be hex again

**Pinned clients.** A client that set `adcpVersion: '3.3'` (or 3.2, 3.1, 3.0) had its requests checked against the generated AdCP 4.0 schemas, so forms only the older release has were refused before they were sent: a single `status_filter` on `getMediaBuys()` and `getMediaBuyDelivery()`, `created_date` and `updated_date` in `listCreatives()`, `required_overlay_support.demographics: true` in `getProducts()`, and a few 3.0 and 3.1 values such as a lower-case currency code. A request the generated schemas refuse is now checked against the JSON Schema of the client's own release, and is sent as written when that release allows it. A request that release forbids is still refused, with `RequestValidationError.fields` naming only what that release objects to. A client that names no release already accepted both forms, and still does. Scalar `value` and `default` entries in a catalog's `feed_field_mappings`, which every release allows, now pass for every client.

A pinned client no longer refuses a request because of a field its release doesn't define. For example, a malformed 4.0-only field in a 3.3 request passes the client's check, as it passes the 3.3 schema.

**Restored constraints.** The exported Zod schemas lost constraints on properties whose name one schema uses in two places. `brand_kit_override.colors.primary` and `.secondary` accepted any string once AdCP 4.0 added `fonts.primary`; they require `#RRGGBB` again, as every release that has the field does. The same defect is fixed on 60 other property declarations, among them reporting counters (whole numbers, not negative), `period_duration` and `path_template` patterns, `identity.key_origins` signing URLs, `Format` render dimensions, and governance `amount.amount`. Every value newly refused was already forbidden by the published AdCP schema.
