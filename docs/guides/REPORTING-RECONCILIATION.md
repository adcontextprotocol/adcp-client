# Reporting reconciliation

Import buyer reconciliation, inspection, PostgreSQL persistence, and the
worker from `@adcp/sdk/reporting/consumer`.

## Core-only health reconciliation

Use `reconcileReportingCoreV1` when the seller advertises the required Core
tier without managed delivery or reconciled billing. It is a synchronous pure
function: pass the obligations and revisions returned by
`get_reporting_status`, the response's scope closure facts, and the recovery
window recorded from reporting capabilities. It derives `waiting`, `healthy`,
`delayed`, `action_required`, or `complete` without a destination, manifest,
canonicalization contract, resource reader, materialization, or receipt.

```ts
import {
  reconcileReportingCoreV1,
  type CoreReportingObligationV1,
  type CoreReportingRevisionV1,
} from '@adcp/sdk/reporting/consumer';

const obligations: CoreReportingObligationV1[] = [];
const revisions: CoreReportingRevisionV1[] = [];
const seenCursors = new Set<string>();
let cursor: string | undefined;
let status;
let snapshotId: string | undefined;
let ledgerAsOf: string | undefined;
let pageCount = 0;
do {
  if (++pageCount > 1_000) throw new Error('Seller reporting history exceeds the buyer page budget');
  status = await seller.getReportingStatus({
    account: { account_id: 'account-1' },
    view: 'periods',
    ...(cursor ? { pagination: { cursor } } : {}),
  });
  if (!status.ledger_snapshot_id || !status.ledger_as_of) {
    throw new Error('Seller omitted reporting snapshot identity');
  }
  if (
    (snapshotId && status.ledger_snapshot_id !== snapshotId) ||
    (ledgerAsOf && status.ledger_as_of !== ledgerAsOf)
  ) {
    throw new Error('Seller reporting snapshot changed during pagination');
  }
  snapshotId ??= status.ledger_snapshot_id;
  ledgerAsOf ??= status.ledger_as_of;
  obligations.push(...(status.periods ?? []));
  revisions.push(...(status.revisions ?? []));
  if (obligations.length + revisions.length > 100_000) {
    throw new Error('Seller reporting history exceeds the buyer record budget');
  }
  if (!status.pagination) throw new Error('Seller omitted reporting pagination');
  if (status.pagination.has_more && !status.pagination.cursor) {
    throw new Error('Seller reporting cursor did not advance');
  }
  cursor = status.pagination.has_more ? status.pagination.cursor : undefined;
  if (cursor && seenCursors.has(cursor)) throw new Error('Seller reporting cursor repeated');
  if (cursor) seenCursors.add(cursor);
} while (cursor);

const reportingDelivery = capabilities.media_buy?.reporting_delivery;
if (
  !status?.scope ||
  !ledgerAsOf ||
  !reportingDelivery ||
  typeof reportingDelivery.automated_recovery_window_seconds !== 'number'
) {
  throw new Error('Seller omitted required reporting Core facts');
}

const result = reconcileReportingCoreV1({
  obligations,
  revisions,
  scope: {
    closed: status.scope.scope_closed,
    coverageComplete: status.scope.coverage_complete,
    recordsComplete: true,
  },
  clocks: {
    ledgerAsOf,
    automatedRecoveryWindowSeconds:
      reportingDelivery.automated_recovery_window_seconds,
  },
});
```

Core revisions join to obligations by their protocol logical-slice identity:
account, report definition, reporting profile, media-buy denominator, and
period. A qualifying revision with `row_count: 0` satisfies its obligation;
zero rows is explicit reporting, while no revision is a missing report.

At PT5M cadence, one feed has 288 obligations per day. With three revisions
per obligation, it reaches the buyer's default `maxRecords` budget of 100,000
records in about 85 days. Drain the seller's `changes_after` feed from a durable
checkpoint instead of repeatedly loading that whole history.

`scope.coverage_complete` proves retention coverage, not that the seller emitted
every obligation the buyer independently expected. Buyers that derive an
expected-period denominator from an accepted schedule must compare that set to
`obligations` separately; seller scope coverage cannot prove an omitted period.

## Managed-delivery and receipt reconciliation

`reconcileReporting` turns the reporting ledger into a buyer-verifiable result. It reads one stable ledger snapshot, checks the expected period set, inspects each current destination materialization, independently verifies post-official adjustment digests and semantics, submits any required revision or adjustment receipts, and then reads the seller's ledger back before returning.

The helper only returns `definitive: true` when all of these conditions hold:

- the buyer supplies its own complete `expectedPeriods` denominator;
- the seller closes the requested scope and declares its coverage complete;
- every expected report definition, feed, reporting profile, campaign set, and period has an obligation;
- every obligation's history counts match the returned immutable records;
- the current revision has the required finality;
- a verified, unexpired materialization matches the obligation;
- every consumer-receipt obligation has an accepted receipt for the same revision, materialization, row count, control totals, and required verification evidence;
- every post-official adjustment on that revision has an accepted adjustment receipt whose observed digest and control-total values were independently validated. Digest, target-revision, timing, and control-total disagreements produce a rejected receipt and keep the result nondefinitive.

An integrity-valid adjustment is **deferred by default**. Configure
`evaluateAdjustment({ adjustment, revision, signal })` to return `accept`,
`reject`, or `defer` after applying the buyer's financial policy. `reject`
submits a receipt with `ADJUSTMENT_POLICY_REJECTED`; `defer` sends no receipt
and keeps billing nondefinitive. Set `adjustmentPolicyTimeoutMs` if the default
five-second policy deadline is unsuitable. Route large or unusual corrections
to human review; a matching digest proves the seller's record is unchanged,
not that the buyer agrees with its commercial effect. Direct callers of
`buildReportingAdjustmentReceipt` must apply the same policy before submitting
an integrity-valid accepted receipt.

An omitted expected-period denominator can still diagnose delivery, but can never prove completeness. Pass `[]` only when the buyer independently knows that no periods are expected in the requested scope.

An expected period with no matching obligation counts as missing only when it intersects the horizon the seller echoed (`scope.period_start` to `scope.period_end`), because a seller lists every obligation whose period intersects that horizon. A period wholly outside it was never asked about, so the period is left out of `missingExpectedPeriods`, keeps the result nondefinitive, and its planned `obligation_missing` is withheld as `suppressed: 'outside_answered_scope'`.

A unique official revision takes precedence over a retained snapshot even without an explicit supersession link. The logical-slice join includes owned revisions whose destination materialization is still pending. In that case the result names the official revision, remains nondefinitive with `MISSING_VERIFIED_MATERIALIZATION`, and does not inspect or receipt the older snapshot. Forks, cycles, multiple official revisions, incomplete history, and mismatched ownership still prevent definitive reconciliation; the seller's retained records are preserved.

```ts
import {
  createHttpsReportingResourceReader,
  reconcileReporting,
} from '@adcp/sdk/reporting/consumer';

const result = await reconcileReporting({
  client: seller,
  request: {
    account: { account_id: 'account-1' },
    period: {
      start: '2026-08-01T00:00:00Z',
      end: '2026-09-01T00:00:00Z',
    },
  },
  expectedPeriods: [{
    deliveryConfigId: 'billing-feed',
    deliveryConfigVersion: 3,
    reportDefinitionId: 'billing-v1',
    feedPurpose: 'billing',
    reportingProfile: 'billing-v1',
    mediaBuyIds: ['buy-1', 'buy-2'],
    destinationRef: 'destination-billing-v3',
    deliveryMethod: 'file_transfer',
    requiredFinality: 'official',
    reconciliationMode: 'consumer_receipt',
    coverageRequirement: 'full',
    coverage: {
      status: 'full',
      media_buy_ids: ['buy-1', 'buy-2'],
      fully_covered_media_buy_ids: ['buy-1', 'buy-2'],
      partially_covered_media_buy_ids: [],
      unsupported_media_buy_ids: [],
      unknown_media_buy_ids: [],
      package_ids: ['package-1', 'package-2'],
      covered_package_ids: ['package-1', 'package-2'],
      unsupported_package_ids: [],
      unknown_package_ids: [],
    },
    reportDefinitionUri: 'https://schemas.seller.example/report-definitions/billing-v1.json',
    reportDefinitionSha256: savedBillingDefinitionSha256,
    schemaVersion: '1',
    schemaUri: 'https://schemas.seller.example/reporting/billing-v1.json',
    schemaSha256: savedBillingSchemaSha256,
    schemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    schemaRefPolicy: 'local_fragment_only',
    officialFinality: {
      policyId: 'billing-close-v1',
      basis: 'contractual_cutoff',
    },
    verificationProfile: 'canonical_digest',
    canonicalization: {
      id: 'billing-rows-v1',
      uri: 'https://schemas.seller.example/canonicalization/billing-rows-v1.json',
      sha256: savedCanonicalizationSha256,
      primaryKeys: ['media_buy_id', 'date'],
    },
    periodStart: '2026-08-01T00:00:00Z',
    periodEnd: '2026-09-01T00:00:00Z',
  }],
  resourceReader: createHttpsReportingResourceReader(),
  credentialProvider: {
    async getCredentials({ obligation }) {
      const destination = await loadSavedDestination(obligation.destination_ref);
      return {
        headers: {
          authorization: `Bearer ${await destinationToken(obligation.destination_ref)}`,
        },
        allowedOrigins: [destination.readerOrigin],
      };
    },
  },
  manifestInspectorOptions: {
    referenceAllowedOrigins: ['https://schemas.seller.example'],
    consumerCommitRef: 'buyer-reporting-ledger:2026-08',
    maxInspectionMs: 60_000,
  },
});

if (!result.definitive) {
  throw new Error('Reporting is not ready for billing');
}
```

### Seller-chosen membership (`all_media_buys`)

The example above pins the buy set the buyer registered with `scope: { media_buy_ids }`: the obligation must carry exactly `mediaBuyIds`, and its coverage must equal `coverage`. That is the default, and `membership: { kind: 'media_buy_ids' }` says the same thing explicitly.

For a package-grain feed with a pinned buy set, the seller may resolve package membership at the period boundary. Set `membership: { kind: 'media_buy_ids', packageCoverage: 'seller_frozen' }` (typed as `ExpectedReportingSellerPackageMembership`) and provide only the buy fields in `coverage`: `status`, `media_buy_ids`, `fully_covered_media_buy_ids`, `partially_covered_media_buy_ids`, `unsupported_media_buy_ids`, and `unknown_media_buy_ids`. The obligation must still name exactly the pinned buys and match those coverage fields; buy ID arrays are compared as sets. The SDK compares the seller's period cutoff by instant, validates its package coverage partition, and requires the revision's coverage to equal the obligation's. Supplying package fields in the buyer expectation is an `INVALID_EXPECTED_MEMBERSHIP` error.

A configuration registered with `scope: { all_media_buys: true }` lets the seller freeze the set at `period.end`, so the buyer has nothing to pin. Omit `mediaBuyIds` and `coverage` and set the membership instead:

```ts
expectedPeriods: [{
  ...billingPins, // everything above except mediaBuyIds and coverage
  membership: { kind: 'all_media_buys', requiredMediaBuyIds: ['buy-1'] },
  coverageRequirement: 'full',
}],
```

Pinning `mediaBuyIds` or `coverage` next to `all_media_buys`, an unknown `kind`, or a `requiredMediaBuyIds` that is not an array of non-empty strings throws `INVALID_EXPECTED_MEMBERSHIP` before any seller read.

The period matches an obligation on its identity alone: configuration generation, report definition, feed, profile, destination, finality, reconciliation mode and period. An existing obligation is therefore never reported missing over its membership. To be definitive it must also carry valid coverage evidence whose partition equals its own `media_buy_ids`, have `scope_resolved_at` and `coverage.evaluated_at` at the same instant as `period.end` (compared by value, so `…00.000Z` equals `…00Z`), and meet `coverageRequirement` (`full` means `coverage.status` is `full`; partial, none and unknown are not). A failure is a blocking reason on the matched obligation: `SCOPE_CUTOFF_MISMATCH`, `COVERAGE_SCOPE_MISMATCH` or `COVERAGE_REQUIREMENT_NOT_MET`. The obligation is then not receipted, and the result is not definitive. An empty `media_buy_ids` with full coverage is an explicitly evaluated zero-buy period and matches.

Set `requiredMediaBuyIds` only to buys that unambiguously belong to the period: confirmed by the seller before `period.start`, with a flight covering the whole period. A required buy the seller omitted is a blocking per-buy issue on the obligation's `issues` (`REPORTING_SCOPE_MEMBER_MISSING`, `blocking: true`). The obligation still matches and is consumed for the buys it lists, since that is what the seller attested, but the result's `definitive` is false and the omitted buy must never be marked reported or fully covered for that period.

When `inspect` is omitted, `resourceReader` enables the built-in manifest path. It verifies the exact manifest bytes before parsing, manifest identity and completeness, every object size and SHA-256, declared compression and format, the pinned row schema and report definition, row count and control totals, and the pinned RFC 8785 canonical-content contract. The bundled decoders cover JSONL and CSV with `none` or `gzip` compression. Configure format/compression decoders for Parquet, Avro, ORC, Zstandard, or Snappy. The aggregate inspection deadline covers credential lookup, reads, reference resolution, custom adapters, validation, and canonicalization.

The HTTPS reader applies the SDK's DNS-pinned SSRF controls, refuses redirects and cross-origin `object_ref` values, and accepts short-lived headers only through the credential provider. `allowedOrigins` must come from the consumer's saved destination configuration; the reader refuses to send credentials to an origin named only by the seller's resource descriptor. For S3, GCS, or Azure, implement `ReportingResourceReader`; it receives the destination-bound context and opaque credentials without placing either in the ledger or receipt. When a manifest file entry carries `native_version_ref`, the object read request carries it unmodified as `nativeVersionRef`; a reader for a versioned store must read exactly that version, and the HTTPS reader refuses such a request because a GET cannot select one. Complex control totals can supply `controlTotalCalculator`; the default handles only report-definition metrics whose declared aggregation is `sum` and whose `source_expression` resolves to numeric row values.

Keep `inspect` as the advanced override for native snapshots. A BigQuery adapter can inspect a table version, while Snowflake or Databricks adapters can verify a shared relation. `ReportingInspectionError.retryable` distinguishes transport/readiness failures from permanent digest, schema, or integrity failures, so permanent failures are never retried. Store receipts in a durable `checkpointStore` so a process restart does not repeat destination work. Set `checkpointScope` to a stable, non-secret seller-and-authenticated-principal identifier; revision checkpoint keys include account, obligation, revision, materialization, and destination. Adjustment checkpoint keys include account, adjustment, target revision, and any rejected receipt being superseded. Both preserve the receipt-write idempotency key and exact receipt body across uncertain retries.

For a replicated production buyer, use the PostgreSQL persistence bundle instead of
process memory:

```ts
import { createPostgresReportingConsumerRuntimeV1 } from '@adcp/sdk/reporting/consumer';

const persistence = createPostgresReportingConsumerRuntimeV1({
  db: pool,
  namespace: 'billing-reporting-v1',
});

for (const migration of persistence.migrations.all) await pool.query(migration);
await persistence.probe();

const result = await reconcileReporting({
  // ...client, request, expectations, and inspector configuration...
  checkpointStore: persistence.checkpointStore,
  checkpointScope: 'seller-42:buyer-principal-7',
  pendingConsumerStatusStore: persistence.pendingConsumerStatusStore,
  pendingConsumerStatusScope: 'seller-42:buyer-principal-7',
});
```

The bundle also exposes a compare-and-set `changesCheckpointStore` for the
opaque `changes_after` recovery cursor and a database-clock, generation-fenced
`workLeases` store. Its `notifications` store records processed webhook
idempotency keys with immutable payload hashes, so transport retries remain
deduplicated after a restart and reusing a key for different content fails
closed. Claim one lease per seller/principal/account before running
reconciliation in multiple replicas. A stale generation cannot renew or
release its successor's lease. The scope is stored only as a SHA-256 digest;
never put credentials, bearer tokens, or connection strings in it.

Revision and adjustment receipt checkpoints are immutable first-writer-wins records. Replaying the
same checkpoint is accepted, while different bytes for the same reporting
revision and destination fail closed with
`ReportingConsumerPersistenceConflictError`. Pending consumer-status statements
remain replaceable until the seller confirms them, preserving the exact
`status_as_of` and request body across lost responses. The durable consumer
runtime passes its lease fence into pending writes and exact-value clears; the
PostgreSQL store verifies that fence with database time, so a stalled former
owner cannot erase its successor's retry statement. Custom stores should honor
the optional lease argument for the same cross-replica guarantee. Run
migrations during a controlled deployment before admitting traffic, and make
`probe()` part of readiness rather than liveness.

### Production consumer loop

For application writes inside delivery reads, see the opt-in
[coordinated consumer effects contract](REPORTING-COMMIT-COORDINATION.md). It
requires an authoritative durable adapter and does not upgrade legacy client
effects into fenced or settled work.

`createReliableReportingConsumerV1` assembles those stores into a bounded,
replica-safe worker. Polling remains authoritative for clock-driven status
changes. `reporting.delivery_ready` and `reporting.ledger_changed` doorbells
first drain every `changes_after` page from the durable checkpoint, then run a
full reconciliation only when the delta contains records.

```ts
import {
  createPostgresReportingConsumerRuntimeV1,
  createReliableReportingConsumerV1,
} from '@adcp/sdk/reporting/consumer';

const persistence = createPostgresReportingConsumerRuntimeV1({
  db: pool,
  namespace: 'billing-reporting-v1',
});

const consumer = createReliableReportingConsumerV1({
  persistence,
  ownerToken: processInstanceId, // unique per process; never a credential
  pollIntervalMs: 60_000,
  leaseMilliseconds: 30_000,
  maxConcurrentAccounts: 8,
  accounts: [{
    consumerScope: 'seller-42:buyer-principal-7',
    accountId: 'account-1',
    reconciliation: {
      client: seller,
      request: { account: { account_id: 'account-1' } },
      expectedPeriods,
      resourceReader,
      credentialProvider,
      manifestInspectorOptions,
    },
  }],
  onResult: result => reportingMetrics.observe(result),
  onError: (error, accountId, context) => reportingAlerts.capture(error, context),
});

consumer.start();

// Refresh onboarding/offboarding atomically; in-flight work finishes on its
// original immutable account configuration.
consumer.replaceAccounts(nextAuthenticatedAccountRoster);

// Verify RFC 9421 with verifyWebhookSignature from @adcp/sdk/signing/server,
// then map the verified keyid/agent_url through your trusted seller registry.
const result = await consumer.handleAuthenticatedNotification(verifiedWebhookBody, {
  // Derived from the authenticated sender/signing key, never from the body.
  consumerScope: 'seller-42:buyer-principal-7',
});

// Stop accepting work and wait for in-flight reconciliation before closing DB/network clients.
await consumer.stop();
```

The HTTP route should acknowledge `reconciled`, `unchanged`, `duplicate`, and
`null` with 2xx. Return 503 with `Retry-After` for `busy`, `lease_lost`, or
`stopping` so the seller retries its durable notification. Map
`ReportingReconciliationError` code `INVALID_NOTIFICATION` to 400; reject an
unverified signature before calling the runtime. Other failures should be
logged and returned as retryable 5xx. This response mapping keeps a doorbell
from being lost when another replica owns the account lease. Polling remains
the authoritative repair path.

Webhook bodies are routing hints, never reporting evidence. The runtime accepts
them only through the deliberately named `handleAuthenticatedNotification`
entry point; signature verification belongs at the HTTP boundary. Unknown
accounts and unrelated notification types are ignored. Work for one account is
coalesced in-process and fenced across replicas. Lease loss aborts subsequent
protocol calls and prevents checkpoint advancement. A failed or expired change
cursor falls back to a complete snapshot and is observable through `onError`
and `cursorRecovered`.

Every result and error context includes `consumerScope`, `accountId`, and
`reason`. The partition is `(consumerScope, accountId)`; `reason` names the run
that produced the result, which may be an already active poll or manual run.
The optional
`onError` callback keeps its `(error, accountId)` arguments and adds context as
a third argument. Without `onError`, the worker emits a structured warning for
background failures. Warnings omit error messages and stacks because they may
contain credentials or seller response bodies.

Set `withLogContext` to bind host logging context around each consumer run and
its page reads and durable cursor writes. The callback receives
`{ consumerScope, accountId, reason, accountGenerationToken?, runId, phase,
cursorId? }` and must run the supplied async function inside the host's logging
scope. `runId` is a UUID for one account run. `phase` is `run` or `page`;
`cursorId`, when present, is the first 16 hexadecimal characters of the
cursor's HMAC-SHA-256 digest using a private random key generated for that run.
The key and raw cursor never enter the hook context. The same cursor has the
same ID within a run and a different ID across runs. A page context inherits
the same `runId` as its enclosing run. Hosts that omit the hook keep the
existing behavior and result shape.

```ts
import { AsyncLocalStorage } from 'node:async_hooks';

const logContext = new AsyncLocalStorage<{
  runId?: string;
  cursorId?: string;
}>();

const consumer = createReliableReportingConsumerV1({
  ...consumerOptions,
  withLogContext: (context, work) =>
    logContext.run({ ...logContext.getStore(), ...context }, work),
});
```

See the [existing-app buyer worker](../../examples/reliable-reporting-buyer/README.md)
for migration, PostgreSQL readiness, signature verification, metrics, and
shutdown wiring using the public buyer import.

The authenticated `consumerScope` is required on every webhook path, including
when an account ID is currently unique. Derive it from the verified sender or
signing key; the notification body is never an authority for tenant routing.
Completed notifications are durably deduplicated
for at least 30 days. Call `persistence.notifications.pruneProcessed()` from
bounded maintenance after choosing your retention horizon.

Run `reporting.status_changed` through a full read: health can cross a deadline
without committing a new immutable record. Periodic polling is required for the
same reason even when every webhook arrives. Persist a checkpoint only after
the entire snapshot or delta has been consumed; the runtime enforces this and
uses compare-and-set advancement to fail closed on unexpected concurrency.

Totals are returned once per canonical reporting revision. Each entry includes its coverage status and covered/package denominators, so partial evidence cannot be mistaken for full billing totals. Delivering the same revision to a buyer, governance agent, and archive destination does not multiply its rows or financial control totals. Each consumer still authenticates independently and submits its own receipt; one consumer's acceptance never implies another's.

## Consumer status and posting deadlines

`reconcileReporting` also plans the rc.3 **consumer-status** loop: the statements the buyer owes the
seller about what it did and did not receive. Every plan lands on
`ReportingReconciliationResult.consumerStatuses`; the subset actually written appears on
`postedConsumerStatuses`, item-local rejections on `failedConsumerStatuses`.

The deadline — `expected_at` plus the seller's `automated_recovery_window_seconds` — is the latest a
current status may be posted, not the earliest a revision may be read. When posts happen:

| Status | Posted |
|---|---|
| `received`, `content_mismatch` | As soon as the read succeeds. A revision the seller lists is read on the first reconcile that sees it, before the deadline, and so is each later revision for the period. |
| `unreadable` | At the deadline. A read that fails earlier is retried on every reconcile; the plan carries the failure with `overdue: false`. |
| `revision_missing`, `obligation_missing` | At the deadline. Before it the seller may still publish. |

Pass `revisionReadTiming: 'at_deadline'` to read and post nothing for a period until its deadline,
as before. Because a status can now post while `overdue` is `false`, read `postedConsumerStatuses`
for what went out.

Every status needs a deadline. **If no deadline can be derived the SDK posts nothing — by design.**
That is the single most common surprise here, so the resolution order is worth knowing:

| # | Source | Notes |
|---|---|---|
| 1 | `obligation.expected_at` | The seller's own commitment. Normalized, never echoed verbatim. |
| 1a | — *(present but unreadable)* | **Nothing is derived and rows 2–3 are not consulted.** A present `expected_at` is the seller's real deadline; a locally derived one would disagree with it and the statement would be refused on every run. Only the seller can fix the value. |
| 2 | `ExpectedReportingPeriod.deliverySlaSeconds` | Added to the period end for every finality. `reporting-schedule.json` defines `expected_at` only as period end plus `delivery_sla`; an SDK-local source-finality cutoff never replaces this protocol clock. |
| 3 | `obligation.schedule.delivery_sla` | Last resort, only when you pinned nothing above **and an obligation exists** — so it is never available for `obligation_missing`, which is what the pins are for. Deliberately last: it is as seller-controlled as `expected_at`, and preferring it would let a seller move its own deadline. |

The deadline is then that instant plus `ExpectedReportingPeriod.automatedRecoveryWindowSeconds`. That
window is advertised on the delivery **capabilities**, not on the obligation, so the ledger cannot
supply it — **without it nothing is ever overdue and nothing is ever posted.** Record it when you
accept the configuration generation.

`received` and `content_mismatch` additionally require `client.getMediaBuyDelivery`, because both
must carry a digest the buyer recomputed from rows it actually read.

Each read also receives `options.reportingObligation` — `{ reportingObligationId, deliveryConfigId,
deliveryConfigVersion }` — naming the obligation whose current revision is being read. A revision does
not name its obligation, so a client that serves several obligations uses it to route or log the read.
It is local context: never put it on the wire, where `reporting_revision_id` is the whole selector.

```ts
const client = {
  // ...
  getMediaBuyDelivery: (params, options) => {
    log.info('reading revision', params.reporting_revision_id, 'for', options?.reportingObligation);
    return readExactRevision(params, options?.signal); // your get_media_buy_delivery call
  },
};
```

### Read order

A run bounded by `ledgerLimits.maxLoadMs` may not reach every revision. Reads alternate between two
sides, so a fresh report is not stuck behind a backlog and each kind of older work keeps a turn.

- **Newest side.** Revisions waiting for a first read, latest period end first. If a waiting revision is
  newer than the last one this side read, it starts at the newest; otherwise it continues just below
  that one; if that one is no longer waiting, it starts at the newest again.
- **Older side.** Six turns in a fixed order: backlog, backlog, unreadable retry, backlog, overdue
  backlog, integrity re-check. A turn with nothing to read is skipped.
  - _Backlog:_ revisions waiting for a first read. Daily reports open it. Then overdue revisions come
    before ones not yet due, in deadline order, from the resume position, with sub-daily pacing feeds
    taking turns with the others and never-posted pacing intervals first among them.
  - _Overdue backlog:_ the same revisions in plain resume order, with neither daily reports nor
    never-posted pacing intervals put first, so neither can take every backlog turn.
  - _Unreadable retry:_ revisions last reported `unreadable`.
  - _Integrity re-check:_ revisions already consumed.

  Unreadable retries and integrity re-checks each rotate on their own, latest period end first, from
  where each last stopped, so newly arrived reports do not jump ahead of older ones.

The resume position moves only when the revision read is the next one in plain resume order, so a read
taken ahead of that order skips nothing. A replaced revision still sorts after revisions that have never
been posted, so while those arrive as fast as a run can read them, a replacement can wait.

While every kind of work is waiting, each gets a turn within 12 reads: within 12 runs when a run has
time for one read, and within 2 runs at six reads a run. No revision is read twice in a run. The
overdue backlog turn moves past a revision whose read fails or is backing off, although a daily report
or never-posted pacing interval that keeps failing can go on taking plain backlog turns. If the two
newest revisions both keep failing, the newest side alternates between them and the older side still
reaches the rest. A retry of an interrupted read takes no turn.

A turn is taken when its first exact read starts. `reconcileReporting` returns `revisionReadAfter`,
`revisionReadNewest` and `revisionReadRotation`; pass all three into the next call and treat their
contents as opaque. `createReliableReportingConsumerV1` saves them in the revision read state.

**A custom `revisionReadStateStore` must save and return the whole state object.** A store that keeps
only the fields it knows drops the newest position and the next turn. Every run then starts on the first
backlog turn, so a run with time for only one read never reaches the newest revision, an unreadable
retry or a re-check. An older SDK version sharing the store drops the same two fields when it writes, and
the next run on this version starts on the first backlog turn, so the limits above apply only once every
worker runs a version that keeps them.

### Snapshot and official obligations for one period

A seller can owe two obligations for the same account, report, media buys and period that differ only in
`required_finality` — a provisional pacing feed beside an official billing feed. Both obligations
share one logical slice, and AdCP revisions are joined to obligations by that slice
(`core/reporting-revision.json`: one canonical revision may fan out to many obligations).

When that happens, each obligation's current revision is chosen only among revisions at its own
`required_finality` (`core/reporting-obligation.json`: `complete` requires "a published revision at
required_finality"; a snapshot-required obligation "may therefore become complete from a snapshot
revision"). The snapshot obligation keeps reading and acknowledging its snapshot after the official
close publishes, and the official obligation reads the official revision. An official obligation
with no official revision yet is `revision_missing` — the sibling's snapshot is not its required
revision (`core/reporting-consumer-status.json`). A revision the seller materialized for an obligation
stays that obligation's candidate whatever its finality, and `revision_count` is accepted whether the
seller counts each obligation's own revisions or the whole slice.

A slice with only one obligation, or whose obligations all require the same finality, is unchanged:
every revision in the slice is a candidate, and a unique official revision still takes precedence.

### Why a plan was not posted

`plan.suppressed` says which, and `plan.reason` says what to do about it.

| `suppressed` | Meaning | Your move |
|---|---|---|
| `unchanged` | The current leaf already says exactly this. | Nothing. Re-posting would supersede a statement with its own duplicate. |
| `deadline_unknown` | No deadline could be derived: a pin is missing, the seller's `expected_at` is unreadable, or the deadline overflowed the representable range. | `reason` names which. Record the pin it names; for an unreadable `expected_at` only the seller can fix it; for an overflow, lower `automatedRecoveryWindowSeconds` or have the seller correct `expected_at`. |
| `consumption_unavailable` | No exact-revision reader is wired. | Supply `client.getMediaBuyDelivery`. |
| `posting_unavailable` | No poster is wired, so there is nothing to append to. | Supply `client.syncReportingStatus`. |
| `period_identity_unknown` | The seller's `period.source_timezone` is not a recognized IANA zone, and that value is part of the chain's logical key. | Record `ExpectedReportingPeriod.periodSourceTimezone`, or have the seller correct it. Substituting a zone would produce a statement it refuses on every run. |
| `local_budget_exhausted` | Your own `ledgerLimits` ran out mid-read, the revision exceeded the SDK's size ceiling, or a row was too *wide* for the SDK to walk. | Raise `maxRevisionRows`, `maxRevisionBytes`, `maxPages` or `maxLoadMs`. Never reported as a seller failure — a row nested deeper than the reader walks is `unreadable` / `reader_incompatible` instead, because no conformant tabular row has that shape. |
| `leaf_undisclosed` | Your chain has more than one unsuperseded leaf, or the seller named a current leaf it did not return. | A seller-side defect either way; the buyer declines to guess which leaf to supersede. |
| `chain_indeterminate` | The revision chain forked, or a head names a predecessor you never saw. | A seller-side defect. The buyer stays silent rather than blaming the seller for what it could not read. |
| `outside_answered_scope` | No obligation matches the period, and the period lies wholly outside the horizon the seller answered for. Its absence is not yet known to be missing. | Pass a `request.period` that spans it. Without one, a seller built on this SDK answers only the 24 hours ending at `ledger_as_of`, so a period owed after a recovery window of a day or more is never inside that answer. |

**Alert on any `suppressed` value other than `unchanged`.** `unchanged` is the healthy steady state — every posted period comes back `unchanged` on the next reconcile — but the others mean this period will never post until something changes.

Two more conditions deserve an alert, because neither sets `suppressed`:

- **`plan.deadlineBeyondPin` is set.** The seller's own `expected_at` is later than your pinned expectation by more than your recovery window. It is still honoured — the spec makes the seller's instant authoritative — but left unwatched it is indistinguishable from "not due yet", and a seller can use it to opt out of the loop entirely.
- **`overdue: true`, unsuppressed, and absent from `postedConsumerStatuses`.** Look in `failedConsumerStatuses`.

Some suppressions are the seller's doing and you cannot configure your way out of them — `leaf_undisclosed` and `chain_indeterminate` in particular. Those are worth escalating out of band rather than retrying.

### When your reader rejects a revision

Any error thrown by `client.getMediaBuyDelivery` is posted as `unreadable` / `transport_failed`. That
is right for a network failure or a timeout. It is wrong when the read succeeded and your own
validation rejected the content: the seller is told the transport failed and cannot see why.

To report a rejection, throw `ReportingRevisionContentRejectedError` from the read instead:

```ts
import { ReportingRevisionContentRejectedError } from '@adcp/sdk/reporting/consumer';

throw new ReportingRevisionContentRejectedError('integrity_mismatch', {
  reason: 'rows outside the revision coverage',
});
```

The SDK then posts `unreadable` with the code you chose:

| `failureCode` | Use when | Who must act |
|---|---|---|
| `integrity_mismatch` | The revision contradicts what the seller declared for it, for example rows outside its `coverage.covered_package_ids` or `media_buy_ids`. `reporting-revision.json` requires rows to cover only that coverage. | The seller |
| `reader_incompatible` | The content may be valid, but your reader cannot accept it. | You |

AdCP's `content_mismatch` codes are a closed list with no code for rows outside coverage
(`coverage_short` is the opposite direction), so a rejection is reported as `unreadable`.

Only the code goes to the seller: the consumer-status statement has no free-text field. `reason` is
kept in `plan.reason` for your own logs, cut to 256 characters with control characters removed. The
error's `message` and `cause` are never read. Every other thrown error, including one that only
looks like this class, is still `transport_failed`.
