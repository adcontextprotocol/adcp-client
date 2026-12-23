# Reporting Source Executor

`@adcp/sdk/reporting/source` is the seller-side adapter boundary for Reliable Reporting Core. A publisher, seller adapter, or SSP implements one executor without taking dependencies on a particular scheduler, database, or provider SDK.

The existing buyer-side `reconcileReporting` API is unchanged.

For the common bounded, non-paginated provider API, prefer
`createReliableReportingService` from `@adcp/sdk/reporting/service`. Its
`ReliableReportingAdapterV1` adds trusted account/source/currency routing, the
existing ledger lifecycle, server handlers, scheduler, and truthful Core
capabilities.

The adapter takes exactly one of two runtime shapes, and the choice does not
decide whether you get the service:

- `fetchSlice` — the narrow inline boundary described below. The service builds
  and owns the executor, including bounded staging and replay. Opt into a
  bounded replay window with `inlineReplayRetention`.
- `executor` — any `ReportingSourceWithReaderV1` you build with the raw
  interfaces in this guide, including a paginated, asynchronous, or externally
  staged one. The service routes to it unchanged, so those sources get the
  ledger lifecycle and scheduler too; `inlineReplayRetention` does not apply
  and is ignored.

Use the raw interfaces here directly, without the service, only when you also
want to own the ledger lifecycle and scheduling.

## Day 1: register an executor

Implement `ReportingSourceExecutorV1` and `ReportingSourceStagedObjectReaderV1`. Keep `sourceScope` opaque: the caller defines and freezes it, while the executor echoes it and uses it to scope immutable staged-object reads.

Never place credentials, tokens, personal data, or raw source payloads in `sourceScope`. It is copied into durable manifest evidence. Store only stable non-secret routing identifiers and re-derive credentials per request, following the same boundary described in [ctx_metadata Safety](./CTX-METADATA-SAFETY.md).

```ts
import type {
  ReportingSourceExecutorV1,
  ReportingSourceStagedObjectReaderV1,
} from '@adcp/sdk/reporting/source';

export const source: ReportingSourceExecutorV1 & ReportingSourceStagedObjectReaderV1 = {
  capabilities,
  async execute(request, { signal, heartbeat }) {
    // Read exactly request.period.start <= event time < request.period.end.
    // Return PARTIAL_RESULT instead of completing a requested full-coverage slice.
    return executeBoundedSourceRead(request, { signal, heartbeat });
  },
  async read(object) {
    // Authorize every identity and enforce object.maxBytes while streaming.
    return readGenerationPinnedObject(object);
  },
};
```

Treat `sourceExecutionKey` as an idempotency key. Replays return the identical manifest bytes and generation-pinned objects. On abort, cancel owned source work and await its settlement before `execute` returns.

`logicalSliceFingerprint` is caller-owned planning lineage, not an adapter-computed checksum. The adapter treats it as opaque; conformance verifies that responses, manifests, replays, and revision lineage echo the frozen value.

### Adapt an existing delivery handler

`createInlineReportingSourceExecutor(fetch, offering)` is the shortest migration path for an existing synchronous or promise-returning `get_media_buy_delivery`-shaped fetch. It returns one object implementing both the executor and staged-object reader interfaces and emits a `basic` manifest.

```ts
import { createInlineReportingSourceExecutor } from '@adcp/sdk/reporting/source';

const source = createInlineReportingSourceExecutor(getMediaBuyDelivery, offering);
```

The date fetch continues to receive `start_date` and `end_date` as `YYYY-MM-DD`
strings. A sub-day offering needs an explicit instant-window fetch; without one,
the inline executor refuses sub-day requests. Supply the resulting executor to
`createReliableReportingService` through its adapter's `executor` field.

```ts
const source = createInlineReportingSourceExecutor(getMediaBuyDelivery, offering, {
  windowDeliveryFetch: getDeliveryForWindow,
});
```

`windowDeliveryFetch` receives `start_time` and `end_time` as RFC 3339 instants.

Return `null` while the report is not ready, `[]` for a real observed zero-row period, and rows for success. A `get_media_buy_delivery` response must include its exact `reporting_period`, matching `currency`, and either `reporting_rows` or `media_buy_deliveries`. An unclassified throw becomes retryable `SOURCE_TRANSIENT`; throw `InlineReportingSourceError` to retain a specific typed classification. Partial-data flags, unavailable counts, response errors, and unproved full constituent coverage fail closed with `PARTIAL_RESULT`.

When availability differs by metric, add the versioned `availability_evidence` envelope to the existing response object. The callback request supplies the frozen `constituents` mapping; use its `constituent_id` values rather than deriving manifest identities from media-buy IDs. Cells cover the exact requested constituent/metric matrix once each. The adapter supplies semantic-contract IDs and checksums from the offering.

For package-grain reporting, the trusted host's `resolveCoverage` must return each `package_item` constituent and a `packageBindings` entry `{ constituentId, mediaBuyId }` for that constituent. The media buy must also be in the authorized denominator. The service freezes these bindings in the configuration and each obligation. The inline callback receives `{ constituent_id, media_buy_id }` for media-buy constituents and `{ constituent_id, media_buy_id, package_id }` for package constituents. Include `package_id` in the requested dimensions and return exact `availability_evidence` for every constituent-metric cell. A package response without evidence fails terminally. The inline adapter matches rows by the frozen `(media_buy_id, package_id)` pair, including when the same package ID appears under different media buys.

Every published row in a package-grain slice must carry `package_id` and match a frozen covered buy/package pair. Core revision rows, row count, control totals, and digest cover only `coverage.covered_package_ids`. A media buy without package constituents may remain in the denominator, but its rows cannot publish at this grain. Freeze its packages and bindings in a new configuration generation before publishing those rows. The inline adapter checks the requested dimension and pair; the Core producer checks staged rows from inline and custom executors before committing a revision or adjustment. A custom executor must also attest the constituent coverage it declares. Direct source conformance can accept a package-only request without `packageBindings`, but Core producer installation requires bindings for trusted package coverage.

The wire status names packages by `package_id` alone. If the same ID occurs under two buys and their coverage states disagree, the summary reports that ID in `unknown_package_ids`.

The denominator fingerprint identifies constituents, while the configuration and obligation fingerprints include the frozen package-to-buy bindings. Changing a binding requires a new configuration version.

```ts
const source = createInlineReportingSourceExecutor(async input => ({
  reporting_period: { start: input.start_date, end: input.end_date },
  currency: 'USD',
  reporting_rows: [
    { media_buy_id: input.constituents[0]!.media_buy_id, impressions: 10, clicks: 0 },
  ],
  availability_evidence: {
    version: '1.0',
    cells: [
      {
        constituent_id: input.constituents[0]!.constituent_id,
        metric: 'impressions',
        status: 'present',
        data_through: input.end_date,
      },
      {
        constituent_id: input.constituents[0]!.constituent_id,
        metric: 'clicks',
        status: 'explicit_zero',
        data_through: input.end_date,
      },
      {
        constituent_id: input.constituents[0]!.constituent_id,
        metric: 'viewability',
        status: 'delayed',
        reason: 'Provider processing is not closed',
      },
    ],
  },
}), offering);
```

`present` and `explicit_zero` require `data_through` and forbid a reason. `unsupported`, `delayed`, `partial`, `stale`, and `missing` require a bounded reason and may carry `data_through`. Reasons are retained in durable manifest evidence: use stable non-secret explanations, never credentials or raw provider payloads. A row must contain every metric marked `present`; when that constituent has rows, every row must also carry zero for a metric marked `explicit_zero`. A row proves every constituent that names its `media_buy_id`, so when several constituents share one media buy they are each held to their own cells against that same row. Rows cannot contain values for `unsupported`, `delayed`, or `missing` cells. Mixed cells roll up to existing manifest constituent and coverage states in the request's canonical constituent/metric order. A request for full coverage still returns `PARTIAL_RESULT` when the cell matrix proves only partial or no coverage, and an authoritative/final response cannot seal until every applicable cell is present or explicit-zero through period end.

**Conditional metrics.** A metric that some constituents cannot measure at all (clicks on audio inventory, completed views on display) is declared on the offering with `support: 'partial'` and a stable `reason`. A configuration and a slice request may name it beside the `exact` metrics; an `unavailable` metric, or a `partial` declaration without a reason, is refused. Report the constituents it does not apply to with an `unsupported` cell and a reason, and leave the metric off those constituents' rows. That cell is inapplicable, not missing: beside available cells the constituent stays `present`, takes its watermark from its measured cells, and the slice can satisfy full coverage and an authoritative close. Every cell keeps its own evidence, so the manifest still records which constituent did not measure which metric and why.

Only `unsupported` has that meaning, and only for a conditional metric. A `delayed`, `missing`, or `stale` cell of a conditional metric is a measurement that has not arrived, so it demotes the constituent to `partial` and a full-coverage request returns `PARTIAL_RESULT`. An `exact` metric promises it applies everywhere, so its `unsupported` cell also demotes the constituent, as before. A constituent whose every cell is `unsupported` measured nothing: it is `unsupported`, never `present`, and cannot satisfy full coverage. Source conformance refuses a custom executor's manifest that lists an `unsupported` cell of a non-conditional metric under a `present` constituent.

Consumers see an inapplicable cell as an absence, never as a zero. The constituent's rows carry no value for the metric, so the revision publishes no control total for it (a control total exists only when every row carries the metric), and a row value for an `unsupported` cell is `INTEGRITY_FAILED`. The revision wire format has no per-metric availability, so a buyer that pins the metric in `committedMetrics` sees it as present while any row carries it; if no constituent in the slice measures it, the revision has no such metric and the buyer's reconciliation reports `metric_missing`. Default subscription configurations request only `exact` metrics; request a conditional metric explicitly through `subscriptions.configure`.

Malformed versions or cells, duplicates, missing cells, unrequested constituent/metric keys, invalid watermarks, and row/evidence contradictions fail with `INTEGRITY_FAILED` before objects are staged. Every semantic verdict -- row scope, requested-cell completeness, duplicate-claim reconciliation, evidence reconciliation across both row collections, temporal evidence, and the coverage and finality roll-ups -- is settled before the response is projected at all, so an incomplete, contradictory or out-of-scope response returns the verdict it earns rather than exhausting the staging budget on rows that were never going to be kept. Evidence with no rows may prove either that every cell is explicit-zero or that cells are unavailable; it cannot combine available and unavailable claims without rows. A row that repeats one metric both directly and under `totals` must repeat the same quantity; a contradictory second claim is `INTEGRITY_FAILED` rather than a silently preferred direct value. The two claims are compared as exact decimals, so a number printed in exponent notation matches the equivalent plain decimal (`1e-7` and `"0.0000001"` are one quantity), while a decimal string is read digit for digit and is never rounded onto a nearby number. The evidence envelope and each of its cells must carry only their own declared fields as plain own data properties, each within a bounded length that is checked before the value reaches validation -- a validator runs every one of its checks even once one has failed, so an unbounded value would otherwise be walked in full before being refused. The key set is checked against that allowlist before any descriptor is read, and an accessor-backed or inherited cell field is refused rather than invoked, so a cell cannot compute or inherit the `status` that proves it. Omitting `availability_evidence` retains the prior all-cells-derived behavior for row arrays and existing response objects, but the envelope must be supplied as a plain own data property: an accessor-backed or inherited `availability_evidence` slot is `INTEGRITY_FAILED` and is never read, because reading it is unsafe and ignoring it would silently downgrade the response to derived availability. That classification comes from one bounded descriptor observation, and the value captured by that same observation is what gets parsed, so a slot that presents itself differently each time it is examined cannot reach the downgrade either. A prototype chain that cannot be walked to an end -- cyclic, or regenerated on every hop -- is likewise `INTEGRITY_FAILED`.

`reporting_rows` and `media_buy_deliveries` are read through the ordinary property channel, so a class instance, a prototype-inherited value, and an accessor-backed slot are all accepted as before; each is read once and the collection that is validated is the collection that is staged. Each row inside them is likewise observed once: its `media_buy_id`, `currency`, `status`, and the direct and `totals` claim for every requested metric and dimension are captured in a single pass, and budgeting, validation, projection and the staged bytes all read that capture. A `totals` that aliases its own row addresses the same slot twice and is read once. Without `availability_evidence` a valid direct value settles its metric, and where every requested metric is settled that way the `totals` slot is not observed at all -- not the property, and not the object behind it. It is observed once, for the whole row, the first time a fallback or a reconciliation actually needs it. With evidence both claims are always read, because a duplicate claim must be reconciled rather than silently preferred. A requested metric or dimension named after one of the adapter's own row fields -- `media_buy_id`, `currency`, `status`, `partial_data`, `totals` -- resolves to that same single observation rather than taking a second one. A row's own `status` is settled before any other field of that row is observed -- `partial_data` included -- so a row its status already settles costs nothing beyond that one read. The same holds for the response envelope itself: `status` is read once and every verdict it decides -- reported failure, unavailable data, and the not-ready states -- is settled before anything else is touched at all, so a response that reports one of them beside a field or collection that throws on access keeps its retryable verdict. Each remaining response field is read at most once and only when a check actually needs it, so a field no check reaches is never observed: `notification_type` goes unread when `is_final` already proves finality. A `status` that is present but is not a string is an unreadable response rather than an absent status. `is_final`, `notification_type`, `partial_data`, `unavailable_count`, `errors`, `pagination`, `reporting_period`, `currency`, `data_through` and `observed_at` are then each read once, each period boundary included, so a period cannot be proven from one object and a currency from another. A control field that is present but malformed -- `unavailable_count: '5'`, `errors: 'boom'`, a non-string watermark -- is treated as the partial or invalid evidence it is, never narrowed into an absent one. Row collections are copied by index against the length they declare, never by spreading, and that length is observed once: a collection whose iterator or second answer disagrees with it cannot materialize more rows than the cap admits, nor have rows it delivered dropped from the staged object. A row whose fields answer differently when read again cannot be priced as one shape and processed as another -- the first answer is the only answer. Only `availability_evidence` is restricted to a plain own data property, because an evidence slot that reads as omitted changes which availability rules apply, whereas a row collection that reads as omitted is simply a failure.

The inline adapter narrows the supplied offering to `basic`, non-paginated media-buy and bound package-item execution. Every nonzero row must identify an admitted `media_buy_id` and contain each requested dimension; a package row must identify its bound `package_id`. `media_buy_id` may also be requested as a metric, and the row identity proves it. Without `availability_evidence`, each row must also contain every requested metric (directly or under `totals`); extra or unidentified rows are rejected. Only availability verification reads the auxiliary collection's claims, so without evidence its rows are observed for their `media_buy_id` alone -- enough to scope-check them -- and their metric and dimension fields are neither read nor billed. The auxiliary collection is never projected or staged either way: it is validated from its captured claims, so its size does not spend the staging budget the source rows need. Only the identifier and requested evidence fields are retained. `[]` is the only implicit proof of an all-zero period for media-buy-only requests. For package requests, return an object with `reporting_rows: []` and `availability_evidence` cells marked `explicit_zero`. A response that omits both row collections is a failure, and unfinished pagination is partial. Authoritative publication additionally requires `is_final: true` or a `final`/`adjusted` notification. The fetch context carries the frozen source settings and semantic contract; group reads are rejected because this compatibility adapter cannot prove them. Each inline executor instance admits at most 100 retained executions and 32 MiB per caller scope, 1,000 executions and 256 MiB total, 16 concurrent fetches, 64 MiB per object, and 5,000,000 validation work units per response. One unit is one requested metric or one requested dimension checked against one row for one constituent, so the budget prices metric breadth, dimension breadth and constituent fanout together -- a row is checked against every constituent naming its `media_buy_id` or bound `(media_buy_id, package_id)` pair. A second budget caps the characters validation may scan while measuring and canonicalizing claims at one staged object's worth (64 MiB), counted per occurrence and per pass, so a long value reused across rows or restated under `totals` cannot buy an unbounded number of scans; a claim is scanned for its byte width, for the zero test and for the canonical decimal form behind a duplicate comparison, and each pass is charged and computed at most once. A number is charged the width it canonicalizes to, not one character, because exponent notation expands when the decimal point is shifted into plain form. A third bound holds the captured claims themselves to the per-object staging ceiling (64 MiB). Claims live in one value array and one flag array shared by every row, so what is held stays proportionate to what is written: with rows capped at 100,000 and the work budget capped at 5,000,000 units the widest admissible request holds about 48 MB, which makes this ceiling an assertion of that arithmetic rather than a limit adopters meet. It is deliberately not the per-scope limit, because the estimate is an upper bound on held bytes while that limit governs written bytes -- held against it, reports the staging cap admits were refused. All three are settled from counts before the work is attempted, so an over-budget request is refused rather than performed. Row status and row currency are decided in their own streaming passes ahead of that capture, so a response whose first row already settles the outcome does not pay to read the rest, and a status too long to be one the adapter recognizes is never case-folded. Capacity exhaustion is terminal for that instance; replace it with a durable executor when those bounded compatibility limits are too small.

The object reader MUST authorize and confine every `objectRef` to the supplied `sourceScope`, account, delivery configuration, report definition, and obligation tuple. The harness supplies scope from the frozen request, never from the manifest. Its default pre-read budget is 512 MiB per object and 2 GiB per slice; pass `objectReadLimits` to conformance when a declared adapter format legitimately needs different bounds.

Call the optional host-supplied `heartbeat` after meaningful source progress while a leased worker owns the slice. It is a synchronous liveness signal, not reporting evidence.

## Pick offering defaults

Start with one atomic offering per publication class and semantic contract. Choose `basic` when the adapter can prove identity, object hashes, coverage, finality, and terminal completeness. Choose `evidenced` when it also retains every source page/request ID, async-job poll, retry attempt, and usage count.

Conservative first defaults are a single source-day window, scheduled polling with polling fallback, no async jobs unless the source requires them, and `basic` manifest support. Declare only metrics, dimensions, formats, and attribution settings the adapter can satisfy exactly. The one exception is a metric that applies to only some constituents: declare it `partial` with a reason and report the rest as `unsupported` cells (see conditional metrics above).

### Declare the currency of `spend`

Buyers refuse a revision whose spend total carries no currency, so a seller whose offering declares `spend` without a currency unit cannot move those buyers off polling. Confirm which currency the source reports in, then declare it on the metric:

```ts
{
  name: 'spend',
  unit: 'currency',
  support: 'exact',
  semanticContractId: 'delivery.spend',
  semanticContractVersion: '1',
  semanticContractSha256: spendContractSha256,
}
```

- `unit: 'currency'` publishes the obligation currency as the spend total's unit. Use it when the source reports in the currency that `resolveCurrency` returns for the account.
- An ISO 4217 code such as `'USD'` publishes that unit for obligations in that currency. An obligation in any other currency gets a unitless total.

The SDK never fills in the booking or obligation currency for an undeclared metric, because that could label a ZAR amount as USD. The total stays unitless, and `createReportingProducer` (which `createReliableReportingService` uses) warns once per offering at setup. Adding a unit affects revisions published afterwards; stored revisions and their digests replay unchanged.

### Products created per brief or buy

For a fixed catalogue, keep `applicability: { productIds: ['product-id'], constituentKinds: ['media_buy'] }`. Products outside that list are rejected.

If product IDs are created per brief or buy, declare host-attested eligibility:

```ts
applicability: {
  constituentKinds: ['media_buy'],
  productIds: [],
  products: { kind: 'host_attested' },
}
```

The trusted host's `resolveCoverage(account, configuration)` must authorize the denominator for that resolved account and check that each product's `reporting_capabilities.reporting_delivery_offering_ids` includes the selected offering. The SDK does not own or query the seller's product catalogue. Raw ledger/source integrations must perform the same authorization before installing configurations or submitting source requests. Source conformance checks the declared applicability mode; it cannot independently verify a host's catalogue assertion.

Host attestation replaces only the offering's enumerated product check. Constituent kinds, exact coverage, account scope, product bindings, and frozen configuration generations still apply. Keep the real product ID in each media-buy or package constituent and its binding; several products in one media buy retain distinct constituent identities. Raw executors may also support `product` constituents, which have no media-buy/package binding by design: the trusted host must authorize those product identities directly. An injected executor may narrow a declared product list but cannot broaden it or replace it with host attestation.

New products can enter a new configuration generation without rewriting the offering; increment `delivery_config_version` when the denominator changes. Reinstalling the same version with different coverage fails the existing immutability check. Existing generations retain their frozen denominator. Keep an offering's applicability compatible with its active generations: changing back to a list that omits their products makes source conformance reject those requests. Use a distinct offering ID for incompatible changes.

This is an opt-in extension of the source v1 schema in SDK 16.5.0. Existing declarations, required `productIds: string[]` types, and capability hashes are unchanged. Host-attested declarations require an empty `productIds` array and the explicit `products` marker; a nonempty list with that marker is rejected. Hosts and readers of source offering declarations must upgrade before using host attestation; older strict v1 validators reject it. Published source capabilities retain the explicit `host_attested` declaration, which means per-product eligibility is attested by the host, rather than declaring universal applicability. `listedReportingSourceProductIdsV1(applicability)` returns the list for legacy declarations or `undefined` for host attestation.

`null` and missing data are not zero delivery. A complete zero-row source result uses `explicitZero: true`; an unavailable full-coverage result returns `PARTIAL_RESULT` or `NOT_READY`.

All reporting periods and `eventTimeRange` values use half-open `[start, end)` semantics. `eventTimeRange.end === period.end` means rows were observed up to the exclusive period boundary; it never admits an event at that instant.

## Day 2: run conformance

Use the redacted fixtures to bring up the harness, then substitute a deterministic sandbox request for the real adapter.

```ts
import {
  redactedReportingSourceCapabilitiesV1,
  redactedReportingSourceRequestV1,
  redactedReportingSourceResultV1,
  runReportingSourceReplayConformanceV1,
  validateReportingRevisionSequenceV1,
} from '@adcp/sdk/reporting/source';

const request = redactedReportingSourceRequestV1();
const fixture = redactedReportingSourceResultV1('basic', request);
const fixtureSource = {
  capabilities: redactedReportingSourceCapabilitiesV1,
  execute: async () => fixture.result,
};

const first = await runReportingSourceReplayConformanceV1({
  level: 'basic',
  executor: fixtureSource,
  request,
  objectReader: fixture.objectReader,
});

validateReportingRevisionSequenceV1([first]);
```

Run the harness once for every level an offering declares. It verifies capability binding, half-open windows, fail-closed coverage, canonical manifest bytes, SHA-256 object bindings, terminal pagination/jobs, deadline cancellation, replay, and non-regressing revision freshness.

Use `buildReportingSourceManifestV1()` to derive the publication ID, object-set hash, coverage hash, content hash, canonical bytes, and reference in the required order. This avoids hand-assembling digest-dependent fields.

Published schemas are available under `@adcp/sdk/reporting/source/schemas/*.json`. They describe the transport shape; cross-field refinements such as fingerprint equality, coverage truth, and temporal ordering are enforced by the conformance functions because JSON Schema cannot express them portably. The exported `canonicalJsonUtf8V1GoldenVectors` are the byte-for-byte TypeScript/Python/Go parity anchor.

Contract URIs receive a structural public-HTTPS check only. If an application dereferences them, it must also apply DNS resolution and redirect-aware SSRF controls.
