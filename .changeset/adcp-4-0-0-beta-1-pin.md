---
'@adcp/sdk': major
---

feat: generate the SDK from the signed AdCP 4.0.0-beta.1 bundle

`ADCP_VERSION` is `4.0.0-beta.1` and `ADCP_MAJOR_VERSION` is 4. AdCP 3.3 becomes a maintained side bundle at 3.3.7, beside 3.0.25, 3.1.31 and 3.2.8.

A client that sets no `adcpVersion` still speaks 3.x to a seller that lists a 3.x release or gives no evidence of its release. The new `LATEST_STABLE_ADCP_VERSION` (`3.3.7`) names the release used in that case. It is also the default for unversioned requests to `createAdcpServer`, for the storyboard runner and for the conformance tools, until AdCP 4.0 is GA.

The generated types follow 4.0.0-beta.1, which removes deprecated 3.x fields. No exported name is removed. These fields are gone from the types: `valid_actions`, `implementation_date` (now `effective_at`), `format_ids`, `aggregated_totals`, `currency` and `plan_id` on the delivery and media buy types, `purchase_continuation`, `canonical_parameters`, `input_format_ids`, `output_format_ids`, `created_date` / `updated_date` (now `created_at` / `updated_at`), and `max_results` on `get_signals`. Requests and responses to a 3.x peer are converted.
