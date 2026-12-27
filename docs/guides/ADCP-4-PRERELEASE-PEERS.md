# Talking to AdCP 4.0 prerelease agents

`@adcp/sdk` 18.x is generated from the signed AdCP 4.0.0-beta.1 bundle, and
speaks AdCP 3.3 unless you ask for 4.0. Two constants say so:

| Constant | Today | Meaning |
| --- | --- | --- |
| `ADCP_VERSION` | `4.0.0-beta.1` | The release the types and Zod schemas are generated from |
| `DEFAULT_ADCP_VERSION` | `3.3.7` | The release used when nothing names one. It moves to 4.0 when AdCP 4.0 is GA |

AdCP 4.0 also renames part of the 3.x vocabulary in a later prerelease. The SDK
bridges that by hand until its pin reaches that release.

## Opting in to 4.0.0-beta.1

A client speaks the prerelease when it names it, to a seller that lists it:

```ts
const client = new AdCPClient([agent], { adcpVersion: '4.0.0-beta.1' });
```

A server advertises and serves it when the host names it. This serves AdCP 3.0
to 3.3 and 4.0-beta.1:

```ts
createAdcpServer({ name, version, adcpVersion: '4.0.0-beta.1', ...handlers });
```

This serves exactly the listed releases. Use the release-precision form here,
`4.0-beta.1`:

```ts
createAdcpServer({
  name,
  version,
  capabilities: { supported_versions: ['3.2', '3.3', '4.0-beta.1'] },
  ...handlers,
});
```

Either way, a request that names no release is answered in 3.3. An `identity33`
server cannot opt in: its draft schemas are overlays on the AdCP 3.3 documents.
Serve AdCP 4 from a separate server.

## Without opting in

A client that sets no `adcpVersion` never speaks a prerelease, even to a seller
that lists one. A server that names no release does not advertise one and refuses
a 4.0-beta.1 request with `VERSION_UNSUPPORTED`. What goes on the wire to a 3.x
peer is what 18.0.0-beta.6 sent.

Your own code works with the shapes of the generated types, so an answer from a
3.x seller is read as AdCP 4.0 (`implementation_date` as `effective_at`, a
creative asset slot as an array, `verdict: 'pass'` as `'passed'`), and a server's
handlers receive requests the same way. Errors and webhook results are converted
too. Each conversion is reported: in `result.debug_logs`, through
`onVersionTranslation`, or in a webhook's `metadata.versionTranslations`. What a
digest or signature covers is passed on as the peer wrote it, so the digest still
verifies. Set `adcpVersion: '3.3'` to work with the 3.3 shapes instead.

## Types and Zod schemas for 3.x data

The generated types and Zod schemas are AdCP 4.0's, whatever `adcpVersion` a
client or server sets. With `adcpVersion: '3.3'` the data is AdCP 3.3: a listed
creative has `created_date`, while `ListCreativesResponse` says `created_at` and
`ListCreativesResponseSchema` refuses the creative.

`Adcp3<T>` is a generated type as 3.3 has it, at every depth:

```ts
import type { Adcp3, ListCreativesResponse } from '@adcp/sdk';

function newest(answer: Adcp3<ListCreativesResponse>): string | undefined {
  return answer.creatives.map(creative => creative.created_date).sort().at(-1);
}
```

It works for every request and response type. Use the wire types for products
and media buys: `LegacyProduct`, `LegacyGetProductsResponse` and
`LegacyCreateMediaBuyRequest`. The plain names are the SDK's canonical types,
which never have `format_ids`.

Each field that differs also has a type of its own and a Zod schema, named
`Adcp3X` and `Adcp3XSchema`. The schemas are in `@adcp/sdk/schemas` and in
`@adcp/sdk/schemas/browser`, and accept what the AdCP 3.3 JSON Schema accepts
for that field:

```ts
import { Adcp3CreativeAssetsSchema, Adcp3CreativeDatesSchema } from '@adcp/sdk/schemas';

const { created_date } = Adcp3CreativeDatesSchema.parse(creative);
const assets = Adcp3CreativeAssetsSchema.parse(creative.assets); // one asset or a list, per slot
```

| In 3.x | Type and schema |
| --- | --- |
| `created_date`, `updated_date` on a listed creative | `Adcp3CreativeDates` |
| `assigned_date` on its package assignments | `Adcp3AssignedDate` |
| `created_date`, `updated_date` in `list_creatives` `fields` and `sort.field` | `Adcp3CreativeField`, `Adcp3CreativeSortField` |
| `implementation_date` | `Adcp3ImplementationDate` |
| `occurred_at` on an out-of-home posting | `Adcp3PostingDate` |
| A creative slot with one asset | `Adcp3CreativeAssets`, `Adcp3LocalizedAssets` |
| `demographics: true` in overlay support and requirements | `Adcp3OverlayDemographics` |
| One `status_filter`, audience value, brand color or `envelope_field` | `Adcp3StatusFilter`, `Adcp3AudienceValue`, `Adcp3BrandColors`, `Adcp3EnvelopeField` |
| Verdict `pass`, match key `name`, `publisher_identity`, rate-limit scope `global` | `Adcp3BinaryVerdict`, `Adcp3OnboarderMatchKey`, `Adcp3ConnectionType`, `Adcp3RateLimitScope` |
| `format_ids` | `Adcp3FormatIds`; `Adcp3RestrictedFormatIds` in an acceptance policy |
| The `Format` fields 4.0 moved, and `include_pricing` | `Adcp3FormatFields`, `Adcp3IncludePricing` |
| `valid_actions`, `terms_ref`, `plan_id` | `Adcp3ValidActions`, `Adcp3TermsRef`, `Adcp3PlanId` |
| `currency`, `aggregated_totals` on a delivery answer | `Adcp3DeliveryTotals`, `Adcp3AggregatedTotals` |
| `products_available`, `purchase_continuation` | `Adcp3ProposalOutcome`, `Adcp3PurchaseContinuation` |
| `major_versions`, `supported_majors` | `Adcp3MajorVersions`, `Adcp3SupportedMajors` |
| `max_results`, `pagination.total` | `Adcp3MaxResults`, `Adcp3PaginationTotal` |
| `version` on every `sync_plans` plan | `Adcp3SyncedPlan` |
| `credentials` of a service account, `tmpx`, the property-list webhook's `signature` | `Adcp3ServiceAccountCredentials`, `Adcp3Tmpx`, `Adcp3WebhookSignature` |

To add a removed field to a generated type yourself, intersect the two:
`LegacyProduct & Adcp3FormatIds`.

## The renames the bridge covers

AdCP 4.0 (adcontextprotocol/adcp#9543) renames the "wholesale" vocabulary. The
rename is expected in 4.0.0-beta.2: 4.0.0-beta.1 was published and signed
without it, so a 4.0.0-beta.1 peer still speaks the 3.x names.

| AdCP 3.x | AdCP 4.0 |
| --- | --- |
| `buying_mode` / `discovery_mode`: `wholesale` | `listed` |
| `buying_modes` / `discovery_modes` items: `wholesale` | `listed` |
| `wholesale_feed_version`, `if_wholesale_feed_version`, `previous_wholesale_feed_version` | `listing_version`, `if_listing_version`, `previous_listing_version` |
| `wholesale_feed_versioning`, `wholesale_feed_webhooks` (capabilities) | `listing_versioning`, `listing_webhooks` |
| `wholesale_feed.bulk_change` (notification type) | `listing.bulk_change` |
| `incomplete[].scope`: `wholesale_feed` | `listing` |
| `recommendation`: `wholesale_resync` | `listing_resync` |

The table is data: `LISTING_RENAMES_4_0`, exported from `@adcp/sdk`. The new
mode name is pending a spec ruling and lives in one constant,
`LISTED_BUYING_MODE`.

Which names a 4.x release uses is decided in this order:

1. **The schemas the SDK has for the release**, packaged or registered with
   `registerExternalSchemaRoot` / `ADCP_SCHEMA_ROOT`: if its `get_signals` and
   `get_products` responses define `listing_version`, the 4.0 names; if they
   define `wholesale_feed_version`, the 3.x names. An unreleased build of the
   spec keeps the last release's version while its names change, so the version
   alone cannot tell.
2. **The version**, for a release the SDK has no schemas for: the 4.0 names from
   `LISTED_VOCABULARY_SINCE` (`4.0.0-beta.2`) on. That constant moves if the
   rename lands in a later release.

This holds for requests a client sends, for what `createAdcpServer` serves and
for the storyboard runner. A 3.x release always uses the 3.x names.

An external root wins over a packaged bundle of the same release, and a process
that registers none uses the packaged one. Code that has not registered a root
can name one directly:

```ts
listingVocabularyForRelease('4.0-beta.1', { schemaRoot: '/repo/dist/schemas/latest' });
```

Two other 4.0 wire changes are bridged for every 4.x peer, 4.0.0-beta.1
included:

- creative manifest asset slots are sent as arrays (`assets.image: [{ ... }]`),
  which 3.x already accepts;
- `adcp_major_version` is not sent. AdCP 4.0 removes the field and closes its
  request schemas.

## Writing either name

Every entry point accepts both names. `client.getProducts({ buying_mode: 'listed' })`
and `{ buying_mode: 'wholesale' }` are the same request, and `if_listing_version`
is the same as `if_wholesale_feed_version`. The widened types are
`ListingBuyingMode`, `ListingDiscoveryMode`, `GetProductsRequestWithListing` and
`GetSignalsRequestWithListing` (exported as `LegacyGetProductsRequest` and
`GetSignalsRequest` from the root). Use `isListedMode(mode)` to test for the
listed mode under either name.

A client whose own release uses the 3.x names (4.0.0-beta.1, unless it pins
`adcpVersion`) reads an answer from a release that uses the 4.0 names in the 3.x
ones: `listing_version` arrives as `result.data.wholesale_feed_version`, and
`buying_modes: ['listed']` as `capabilities.buyingModes` containing `'wholesale'`.
Schema validation runs on the payload the seller sent, not on that reading.

A client on a 4.0-named release likewise reads a seller's 3.3 answer in the 4.0
names, through the normal conversion between the two releases. No other answer
is renamed. A seller that writes `listing_version` in a 3.3
answer, or `wholesale_feed_version` in an answer at a release that defines
`listing_version`, is reported as it wrote it, so validation and storyboard
checks see the mistake.

## What goes on the wire

The names on the wire follow the AdCP release the request declares
(`adcp_version`):

| Declared release | Listing names, without schemas for it | Asset slots | `adcp_major_version` |
| --- | --- | --- | --- |
| 3.x | 3.x names, whatever the caller wrote | as the caller wrote them | sent |
| `4.0-beta.1` | 3.x names, whatever the caller wrote | arrays | not sent |
| `4.0-beta.2` and later, `4.0` (GA) and later | 4.0 names | arrays | not sent |

The declared release comes from the existing negotiation:

1. An explicit `wireAdcpVersion` (client config or per call) wins. Pin it to
   the exact 4.x release a seller lists to reach that seller in that release.
   Pinned to a 3.x release, a client whose shapes are 4.0 converts to and from
   that release, and checks answers against it.
2. A client that sets no `adcpVersion` speaks the newest AdCP 3 release a seller
   lists. A seller that lists both (`['3.3', '4.0-beta.2']`) is spoken to in 3.3.
   A client that sets `adcpVersion` to a prerelease speaks it to a seller that
   lists it exactly, and otherwise the newest older release the seller lists.
3. A seller that lists only releases on a newer major (`['4.0-beta.2']`) is
   refused with `VersionUnsupportedError`, as before, unless the client pins
   `wireAdcpVersion` to a release that seller lists:

   ```ts
   const client = new AdCPClient([agent], { wireAdcpVersion: '4.0-beta.2' });
   ```

4. A seller whose release is unknown (no discovery, synthetic capabilities)
   gets the 3.x names.

The payload is otherwise built in the 4.0.0-beta.1 shape. A 4.0 agent that
changed something the bridge does not cover will refuse it with its own
validation error.

## Servers built with `createAdcpServer`

A server answers in the caller's release. Its capabilities may be configured
in either vocabulary: `capabilities.overrides.listing_versioning` and
`listing_webhooks` are accepted alongside the `wholesale_feed_*` keys (set one
name per field), `media_buy.buying_modes` and `signals.discovery_modes` may
contain `'listed'`, and a `DecisioningPlatform` may declare
`capabilities.buyingModes: ['brief', 'listed']`.

A handler always sees a request in the names of the SDK's own types, 4.0.0-beta.1 today,
so `buying_mode: 'listed'` and `if_listing_version` reach it as `'wholesale'` and
`if_wholesale_feed_version` whatever release the caller speaks. Handlers may answer in either vocabulary (`listing_version` or `wholesale_feed_version`);
each caller receives the names of its release, and `tools/list` advertises the
conditional-read token under that name. Compare modes with
`isListedMode()` rather than a literal, so a handler keeps working when the SDK
is generated from a release that defines the new names and handlers start seeing
`'listed'`.

## Grading a 4.x agent with the storyboard runner

Pass the release and its schema directory; every check then reads the agent's
answers in that release's own names:

```ts
await runStoryboard(url, storyboard, {
  adcpVersion: '4.0.0-beta.1',
  schemaRoot: '/repo/dist/schemas/latest',
});
```

A `get_adcp_capabilities` answer is checked against the release the agent says it
served, when the answer lists that release in `supported_versions` and it is of
the graded release's major or an older one. A 4.x agent asked for 3.1 is checked
against 3.1.

## When the SDK's pin defines the listing names

The listing names flip by themselves once the SDK's pin defines them: the
SDK's own release then speaks them, and 3.x peers get the 3.x names. The
translation chain between two releases applies the renames wherever their
schemas disagree, so nothing has to be registered.
