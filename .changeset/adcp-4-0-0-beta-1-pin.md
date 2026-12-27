---
'@adcp/sdk': minor
---

feat: generate the SDK from the signed AdCP 4.0.0-beta.1 bundle

**Breaks code on the 18.x line that talks AdCP 3.x.** The wire does not change, but your code may:

- TypeScript that names a field AdCP 4.0 removed no longer compiles. The table below lists every one.
- A client that sets no `adcpVersion` now returns results in the 4.0 shapes, also from a 3.x seller: `implementation_date` arrives as `effective_at`, `created_date` as `created_at`, a creative asset slot as an array.
- Handlers of a server that sets no `adcpVersion` now receive requests in the 4.0 shapes: `status_filter: 'active'` arrives as `['active']`, and an asset slot of a `creative_manifest` is always an array. A creative in `sync_creatives` or a package keeps the form the buyer sent. A handler may still answer in the 3.3 names and forms: each caller gets its own release's.
- The generated Zod schemas are AdCP 4.0's. They refuse a lone `status_filter` and a lone asset on a listed creative. They still accept a lone asset in a creative manifest and a timestamp with a numeric offset, which the 4.0 JSON Schemas refuse. A client that sets no `adcpVersion` still takes requests written in those 3.3 forms, and sends them to a 3.x seller as written.
- `ADCP_VERSION` names a prerelease. **`adcpVersion: ADCP_VERSION` now opts into it.** Use `adcpVersion: DEFAULT_ADCP_VERSION`, or leave `adcpVersion` out.
- `ADCP_MAJOR_VERSION` is now `4`. Code that stamps it on a request, as `adcp_major_version`, sends 4 to 3.x peers. Clients stamp the right one themselves; elsewhere use `parseAdcpMajorVersion(DEFAULT_ADCP_VERSION)`.

Set `adcpVersion: '3.3'` on the client or server to keep the 3.3 shapes at runtime. The types are 4.0's either way.

**The default release is still AdCP 3.3.** `ADCP_VERSION` is now `4.0.0-beta.1`, the release the types are generated from. The new `DEFAULT_ADCP_VERSION` (`3.3.7`) is what the SDK speaks when nothing names a release: clients, `createAdcpServer`, the storyboard and conformance graders, and helpers that take an optional version. It moves to 4.0 when AdCP 4.0 is GA. `getAdcpVersion()` on a client or server that sets no version returns it.

- A client that sets no `adcpVersion` never speaks a prerelease, even to a seller that lists one. To speak it, set `adcpVersion: '4.0.0-beta.1'`.
- `wireAdcpVersion: '3.x'`, on a client or on one call, now also converts: requests to that release's names and forms, answers from them. Answers are checked against that release. Without it, a client whose shapes are 4.0 would send 4.0 names under a 3.x label. A field the pinned release doesn't define is still sent, and `result.debug_logs` names it in a `version_undeclared_fields_sent` entry. Check that entry for budget and bid fields: the seller may ignore a cap it doesn't know.
- A client on AdCP 4 now reaches a seller that lists only 4.x releases, whether it sets `adcpVersion`, or `wireAdcpVersion` on the client or on one call. `adcpVersion: '4.0.0-beta.1'` still negotiates down to 3.x with a seller that lists only 3.x. A client that shares no release with a seller is refused with a `VersionUnsupportedError` that names the releases the seller lists, in the message and in `supportedVersions`, and says how to opt in.
- A server that names no release advertises and serves AdCP 3 only. To serve the prerelease too, set `adcpVersion: '4.0.0-beta.1'`, or list `'4.0-beta.1'` in `capabilities.supported_versions`. A request that names no release is still answered in 3.3.
- `identity33` servers serve AdCP 3.3 and older. Combining `identity33` with a 4.x `adcpVersion` throws `ConfigurationError`, because its draft schemas are overlays on the 3.3 documents.

**Removed fields and values.** Where a 3.x peer still needs one, intersect the wire type with the exported helper, for example `LegacyProduct & Adcp3FormatIds`. `Adcp3<T>` is a whole generated type as 3.3 has it. [Types and Zod schemas for 3.x data](https://github.com/adcontextprotocol/adcp-client/blob/next/docs/guides/ADCP-4-PRERELEASE-PEERS.md#types-and-zod-schemas-for-3x-data) lists the type and Zod schema for every field that differs.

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
| `credentials` on an artifact's `asset_access` with `method: 'service_account'`                                                                                            | Workload identity, authorized out of band                                                                                    |                             |

**Fields that take fewer forms.**

| Field                                                                          | Before                  | Now                             |
| ------------------------------------------------------------------------------ | ----------------------- | ------------------------------- |
| Creative asset slots in manifests, listed creatives and localizations          | One asset or an array   | Array                           |
| `status_filter` on `get_media_buys` and `get_media_buy_delivery`               | One value or an array   | Array                           |
| `get_brand_identity` `colors` roles                                            | String or array         | Array                           |
| `demographics` in `TargetingOverlaySupport` and `TargetingOverlayRequirements` | `true` or an object     | Object, such as `{ age: true }` |
| `AudienceCharacteristic.value`, the audience of an evidence record             | One value or an array   | Array                           |
| Timestamps                                                                     | UTC or a numeric offset | UTC, ending in `Z`              |
| `REQUOTE_REQUIRED` `envelope_field`                                            | String or array         | Array                           |

**What the SDK converts.** While your code works in the 4.0 shapes and a peer speaks 3.x, everything in the two tables that has an equivalent is converted in both directions: client requests and results, handler requests and answers, errors, and webhook results, also for an operation another process started. Each conversion is reported, in `result.debug_logs` on a client, through `onVersionTranslation` on a server, and in `metadata.versionTranslations` for a webhook. `parseWebhook` still returns the payload as the seller sent it. So `verdict === 'passed'`, `match_keys.includes('full_name')` and `pagination.total_count` work whichever release the seller serves.

These have no equivalent, so a 3.x peer's value is passed through under its own name:

- `format_ids` and the `Format` fields: a named format doesn't say its format kind, and the transformer fields belong to another task.
- `valid_actions`: a flat name has no mode or terms.
- `aggregated_totals`: the total may span currencies.
- `plan_id`: `governance_context` is a signed token, not a plan ID.
- `terms_ref`: 3.x allows any string there, so it may not be a change term.
- `purchase_continuation` and `'products_available'`: the seller made no proposal.
- `major_versions` and `supported_majors`: a major doesn't name a release.
- `tmpx`: the token doesn't name its provider.
- `signature` and `credentials`: they are secrets or proofs, not data.

**What a digest or signature covers is passed on as written between AdCP 4.0 and 3.3.** The step between those two releases does not change it, so the digest still verifies on the other side. The steps to 3.2 and older are the ones 18.0.0-beta.6 has: they still remove fields the older release lacks, also from an object with a digest. Your code reads these parts in the peer's 3.x form, such as a timestamp with an offset:

- an object that holds its own digest or signature: a reporting adjustment, a rights constraint, an audience evidence record, an attestation, a delivery statement, a policy profile, a package format snapshot, a creative representation set and a signed brand answer
- an object whose digest is held elsewhere: `commercial_terms`, `reporting_rows` and `control_totals`, a manifest with a `representation_selection`, the evaluations and findings a governance agent binds, the plans in `sync_plans`, policies in content standards, and `payload` in `check_governance`
- the records in `get_reporting_status`, `sync_reporting_receipts` and `sync_reporting_status`
- a request with a `governance_context`, because that token signs a hash of the whole request. A handler receives it in the 3.3 form, so check a creative asset slot for both forms there. `onVersionTranslation` reports it as `governed_request_as_sent`

One conversion still applies: an audience evidence record with a lone `audience.value` is read with a list. To verify its `content_digest`, read it with a client on `adcpVersion: '3.3'`.

**Compliance.** `response_schema` checks grade an answer by its own release's JSON Schema. The generated Zod schemas now add to that only for AdCP 4.0.0-beta.1 answers, so a valid 3.x answer isn't failed for something 4.0 removed.

`Product.format_options` and `adcp.supported_versions` are required in AdCP 4.0 and stay optional in the types, because the same types describe answers from 3.x sellers. Validation at 4.0 requires both.

`@adcp/sdk/schemas` no longer exports `MediaBuyTermsReferenceSchema`, `NamedFormatProductSchema` or `CanonicalFormatProductSchema`. It adds schemas for the documents 4.0 introduced, such as `TimestampSchema` and `ProductCardSchema`. `CompatibilityPurchaseCoordinatorInput` stays: AdCP 4.0 removed it, but the purchase coordinator still takes it for 3.0 and 3.1 sellers.

AdCP 3.3 is now a maintained side bundle at 3.3.7, beside 3.0.25, 3.1.31 and 3.2.8.
