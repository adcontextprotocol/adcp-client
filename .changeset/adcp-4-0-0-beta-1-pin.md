---
'@adcp/sdk': minor
---

feat: generate the SDK from the signed AdCP 4.0.0-beta.1 bundle

**Breaks code on the 18.x line that talks AdCP 3.x.** The wire does not change, but your code may:

- TypeScript that names a field AdCP 4.0 removed no longer compiles. The table below lists every one.
- A client that sets no `adcpVersion` now returns results in the 4.0 shapes, also from a 3.x seller: `implementation_date` arrives as `effective_at`, `created_date` as `created_at`, a creative asset slot as an array.
- Handlers of a server that sets no `adcpVersion` now receive requests in the 4.0 shapes: `status_filter: 'active'` arrives as `['active']`, and an asset slot of a `creative_manifest` is always an array. A creative in `sync_creatives` or a package keeps the form the buyer sent. A handler may still answer with the 3.x field names.
- The generated Zod schemas are AdCP 4.0's. They refuse a lone `status_filter` and a lone asset in a creative manifest.

Set `adcpVersion: '3.3'` on the client or server to keep the 3.3 shapes at runtime. The types are 4.0's either way.

**The default release is still AdCP 3.3.** `ADCP_VERSION` is now `4.0.0-beta.1`, the release the types are generated from. The new `DEFAULT_ADCP_VERSION` (`3.3.7`) is what the SDK speaks when nothing names a release: clients, `createAdcpServer`, the storyboard and conformance graders, and helpers that take an optional version. It moves to 4.0 when AdCP 4.0 is GA. `getAdcpVersion()` on a client or server that sets no version returns it.

- A client that sets no `adcpVersion` never speaks a prerelease, even to a seller that lists one. To speak it, set `adcpVersion: '4.0.0-beta.1'`.
- A client on AdCP 4 now reaches a seller that lists only 4.x releases, whether it sets `adcpVersion`, or `wireAdcpVersion` on the client or on one call. `adcpVersion: '4.0.0-beta.1'` still negotiates down to 3.x with a seller that lists only 3.x. A client that shares no release with a seller is refused with a `VersionUnsupportedError` that names the releases the seller lists, in the message and in `supportedVersions`, and says how to opt in.
- A server that names no release advertises and serves AdCP 3 only. To serve the prerelease too, set `adcpVersion: '4.0.0-beta.1'`, or list `'4.0-beta.1'` in `capabilities.supported_versions`. A request that names no release is still answered in 3.3.
- `identity33` servers serve AdCP 3.3 and older. Combining `identity33` with a 4.x `adcpVersion` throws `ConfigurationError`, because its draft schemas are overlays on the 3.3 documents.

**Removed fields and values.** Where a 3.x peer still needs one, intersect the type with the exported helper, for example `Product & Adcp3FormatIds`.

| Removed from the types                                                                                                                                                    | Use instead                                                                                                                  | Helper for 3.x peers        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `format_ids` on products, placements, packages, `create_media_buy` packages, creative and product filters, `list_creative_formats` requests, `acquire_rights` `campaign`  | `format_options`; `format_option_refs`, or `format_kind` with `params`, on a package; `format_kinds` in a filter             | `Adcp3FormatIds`            |
| `valid_actions` on `create_media_buy`, `update_media_buy` and `get_media_buys` responses                                                                                  | `available_actions`                                                                                                          | `Adcp3ValidActions`         |
| `implementation_date` on `update_media_buy`, `control_media_buy` and `update_rights` responses                                                                            | `effective_at`                                                                                                               |                             |
| `created_date`, `updated_date` on listed creatives, `assigned_date` on their package assignments, and the same names as `list_creatives` `fields` and `sort.field` values | `created_at`, `updated_at`, `assigned_at`                                                                                    |                             |
| `currency` on the `get_media_buy_delivery` response and the delivery webhook result                                                                                       | `media_buy_deliveries[].currency`. Callers on 3.0 and 3.1 still require it, so a server that answers them keeps returning it | `Adcp3DeliveryTotals`       |
| `aggregated_totals` on the `get_media_buy_delivery` response                                                                                                              | Sum the rows that share a currency                                                                                           | `Adcp3DeliveryTotals`       |
| `pagination.total` on `get_creative_delivery`                                                                                                                             | `pagination.total_count`                                                                                                     |                             |
| `occurred_at` on out-of-home `postings[]`                                                                                                                                 | `occurred_date`                                                                                                              |                             |
| `plan_id` on `create_media_buy`                                                                                                                                           | `governance_context`                                                                                                         |                             |
| `terms_ref` on `available_actions[]`                                                                                                                                      | `change_term_id`                                                                                                             |                             |
| `purchase_continuation` and `outcome: 'products_available'` on `RequestProposalsResponse`                                                                                 | A proposal, or `list_products` and `buy_products`                                                                            | `Adcp3PurchaseContinuation` |
| `max_results` on `get_signals`                                                                                                                                            | `pagination.max_results`                                                                                                     | `Adcp3MaxResults`           |
| `input_format_ids`, `output_format_ids`, `pricing_options` on `Format`; `include_pricing` on `list_creative_formats`                                                      | `list_transformers`                                                                                                          |                             |
| `canonical_parameters` on `Format`                                                                                                                                        | `v1_format_ref` on the product's format option                                                                               |                             |
| `adcp.major_versions` on capabilities                                                                                                                                     | `adcp.supported_versions`                                                                                                    | `Adcp3MajorVersions`        |
| `supported_majors` on `VERSION_UNSUPPORTED` details                                                                                                                       | `supported_versions`                                                                                                         |                             |
| `signature` in the property-list webhook body                                                                                                                             | The RFC 9421 signature headers                                                                                               |                             |
| `tmpx` on the Identity Match response                                                                                                                                     | `tmpx_providers`                                                                                                             |                             |
| `connection_type: 'publisher_identity'`                                                                                                                                   | `'advertiser_identity'`                                                                                                      |                             |
| `RATE_LIMITED` scope `'global'`, content verdict `'pass'`, signal match key `'name'`                                                                                      | `'all'`, `'passed'`, `'full_name'`                                                                                           |                             |

**Fields that take fewer forms.**

| Field                                                                 | Before                | Now                             |
| --------------------------------------------------------------------- | --------------------- | ------------------------------- |
| Creative asset slots in manifests, listed creatives and localizations | One asset or an array | Array                           |
| `status_filter` on `get_media_buys` and `get_media_buy_delivery`      | One value or an array | Array                           |
| `get_brand_identity` `colors` roles                                   | String or array       | Array                           |
| `demographics` in `TargetingOverlaySupport`                           | `true` or an object   | Object, such as `{ age: true }` |
| `REQUOTE_REQUIRED` `envelope_field`                                   | String or array       | Array                           |

`Product.format_options` and `adcp.supported_versions` are required in AdCP 4.0 and stay optional in the types, because the same types describe answers from 3.x sellers. Validation at 4.0 requires both.

`@adcp/sdk/schemas` no longer exports `MediaBuyTermsReferenceSchema`, `NamedFormatProductSchema` or `CanonicalFormatProductSchema`. It adds schemas for the documents 4.0 introduced, such as `TimestampSchema` and `ProductCardSchema`. `CompatibilityPurchaseCoordinatorInput` stays: AdCP 4.0 removed it, but the purchase coordinator still takes it for 3.0 and 3.1 sellers.

AdCP 3.3 is now a maintained side bundle at 3.3.7, beside 3.0.25, 3.1.31 and 3.2.8.
