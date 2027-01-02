# @adcp/reporting-storage

## 0.8.1-beta.0

### Patch Changes

- Include everything released from `main` since 17.6.0: `@adcp/sdk` 17.7.0 to 17.8.3 and `@adcp/reporting-storage` 0.8.0. Each change is listed under its own release in the changelogs. `@adcp/reporting-storage` now builds against the SDK 18 beta that has these changes.
- Updated dependencies [64643b9]
- Updated dependencies
- Updated dependencies [bf67c55]
- Updated dependencies [3a4bad5]
- Updated dependencies [3034572]
  - @adcp/sdk@18.0.0-beta.9

## 0.7.1-beta.0

### Patch Changes

- Include everything released from `main` since 17.5.0: `@adcp/sdk` 17.5.1 to 17.6.0 and `@adcp/reporting-storage` 0.4.4 to 0.7.0. Each change is listed under its own release in the changelogs. `@adcp/reporting-storage` now builds against the SDK 18 beta that has these changes.
- Updated dependencies [efe7f05]
- Updated dependencies [a39d80d]
- Updated dependencies [9a4c1d3]
- Updated dependencies
- Updated dependencies [2ba0ab0]
  - @adcp/sdk@18.0.0-beta.8

## 0.8.0

### Minor Changes

- 3bf80ec: Release the trusted exclusive planning end and caller-owned atomic local projection seams together as SDK 17.7 and reporting-storage 0.8. The release plan raises the storage peer range to SDK 17.7 when it versions the paired packages. The storage release requires every pending migration in order through 0019 before callers use planning lifecycle operations; storage 0.3.7 does not support the capabilities and cannot be upgraded by applying 0018 or 0019 alone.

### Patch Changes

- Updated dependencies [f8f9668]
- Updated dependencies [3bf80ec]
  - @adcp/sdk@17.7.0

## 0.7.0

### Minor Changes

- 2cd7d3f: Add an inactive configuration transaction scope on the concrete PostgreSQL ledger store. It enlists fixed-family reads and immutable configuration insert/replay on one client, seals and drains callback operations, validates complete effects, and distinguishes acknowledged commits, cleanup failures and unknown commit outcomes. Existing standalone APIs and schema remain unchanged. The scope does not provide host adoption, lifecycle operations or automatic uncertain-outcome recovery.

## 0.6.0

### Minor Changes

- 122695f: Store reporting status snapshots gzip-compressed again, so large accounts can read them repeatedly. `reporting-storage` 0.3.6 and 0.3.7 compressed snapshots; 0.4.0 and later did not.
  - The 128 MiB per-account cap on active snapshots now counts stored (compressed) bytes.
  - One snapshot may expand to 256 MiB, up from 128 MiB, and hold 16,777,216 JSON values. Both limits are checked before a stored row is parsed, and the writer refuses what a reader would refuse. A larger snapshot returns `REPORTING_LEDGER_CAPACITY_EXCEEDED` with a message that asks for a shorter period or a narrower scope.
  - Snapshots that fit one 8 MiB row use the `0.3.7` stored format, so `0.3.7` and this release read each other's rows. Larger ones use gzip-compressed shards, and older releases answer `NOT_FOUND` so the reader starts again.
  - A process holds recently paged snapshots in memory (at most 192 MiB, or one larger snapshot on its own, for 60 idle seconds), so later pages no longer re-read and expand the stored snapshot.
  - A process builds or loads one snapshot at a time, to bound concurrent snapshot work; the host must still reserve memory for snapshots alongside its other work. `setReportingSnapshotConcurrency(n)` allows more. Another request waits up to 10 seconds and then gets `SERVICE_UNAVAILABLE` with `recovery: transient` and `retry_after: 5`, and a request whose `signal` aborts leaves the queue at once. Upgrade `@adcp/sdk` with this release for that answer and for the signal.

  Migration note: values that repeat across a snapshot's records are now held once, so records returned by `createSnapshot` and `readSnapshotPage` are read-only. Arrays on the snapshot and page are still copies you can change. To change a record, copy it first with `structuredClone`. No database migration is needed.

- 3f500ff: Read reporting revisions, adjustments, and consumer statuses in bounded snapshot batches, build the consumer status index concurrently with invalid-index recovery, and shard their persisted evidence beyond 10,000 entries while retaining the expanded snapshot byte ceiling. Classify snapshot capacity failures across storage, seller responses, and SDK reconciliation, and support fresh scoped verification reads.
- 8a3bfd3: Decide whether a first empty snapshot needs a notification from the persisted revisions and retirement tombstones, so rolling writers cannot lose notifications and fresh installs need no slice-history table or backfill. The lookup matches at most 101 live and 101 retired candidates, notifies when more than 100 live obligations of the account, counting the current one, start at the same instant or more than 100 retired ones share the period, and does not run without a notification port.

  The production service's `setup.migrations` and `applyMigrations` list now includes the snapshot shard table (`0014`), without which a ledger status read larger than 8 MiB failed on a schema built from that list.

  Migration: run `npx adcp-reporting-storage migrate` before starting the new workers. No worker has to stop.
  - `0013` is now a version marker only.
  - `0016` adds a trigger where `adcp_reporting_revision_slice_history` already exists, so 0.4.0 to 0.5.3 workers keep notifying. The trigger protects revisions written after it is installed, and does not repair history from an earlier unsupported overlap.
  - `0017` concurrently indexes retirement tombstones by account and period.
  - Running 0.4.0 to 0.5.3 against a database that has only the `0013` marker, including as a rollback, is not supported. 0.3.7 is unaffected.
  - The old table and trigger can be dropped once no 0.4.0 to 0.5.3 worker can run again.

### Patch Changes

- 81bfd89: Reserve alternating intraday producer turns for the newest due PT5M intervals while daily work, older retries, and history claims keep their bounded turns. No migration is required.
- 8acbb6a: Keep reporting snapshot revision, adjustment, and consumer status collections bounded at 10,000 entries, with specific errors when a collection exceeds its limit.
- 7a21461: Store large Reliable Reporting ledger snapshots in bounded, immutable shards so status reads can include more than 10,000 pending or overdue obligations and issues under one stable cursor and observation boundary.
- 861554f: Expose snapshot stalls in change feed pages and emit a rate limited warning and metric when an open transaction holds committed changes back.
- Updated dependencies [4015580]
- Updated dependencies [122695f]
- Updated dependencies [a74ef3c]
- Updated dependencies [6b2d5e3]
- Updated dependencies [88b9d6e]
- Updated dependencies [0625098]
- Updated dependencies [007242c]
- Updated dependencies [a5d5b40]
- Updated dependencies [0e092bc]
- Updated dependencies [b0910a0]
- Updated dependencies [3f500ff]
- Updated dependencies [367b717]
- Updated dependencies [7f92a5f]
- Updated dependencies [122695f]
- Updated dependencies [442f40b]
- Updated dependencies [6868602]
- Updated dependencies [8a3bfd3]
- Updated dependencies [339ed6d]
- Updated dependencies [a793c3b]
- Updated dependencies [06aa197]
- Updated dependencies [d68b4c8]
  - @adcp/sdk@17.6.0

## 0.5.3

### Patch Changes

- b6396ac: Claim due daily and Official reporting obligations first while reserving every fifth ordinary claim for intraday retries.

  The priority order sorts all eligible due obligations for global claims and one account's due obligations for account-scoped claims. A staging sort took 73 ms at 1,385 due rows. A default producer pass can perform up to 25 such sorts, so larger backlogs increase claim CPU. This patch does not require a schema migration.

- 6566c67: Apply the PostgreSQL reporting snapshot limit of 10,000 items separately to each collection. Status reads can now page through more than 10,000 combined items while retaining the existing snapshot byte limits.
- Updated dependencies [f2e33c6]
  - @adcp/sdk@17.5.18

## 0.5.2

### Patch Changes

- 07a1148: Bound the expanded size of compact reporting status snapshots before storing or reading them.
- bd4e6c9: Reserve a bounded share of reporting producer claims for overdue history so continuous live pacing work cannot starve backfills.
- Updated dependencies [bd4e6c9]
  - @adcp/sdk@17.5.8

## 0.5.1

### Patch Changes

- e23a42b: Compact repeated obligation fields in durable reporting status snapshots while retaining compatibility with existing snapshots.
- Updated dependencies [180cc15]
  - @adcp/sdk@17.5.6

## 0.5.0

### Minor Changes

- 90b0c98: Allow managed-delivery runtimes to retain a larger internal offering registry while advertising a bounded buyer-visible subset.

## 0.4.4

### Patch Changes

- 6514aaa: Bound Reliable Reporting notification recovery passes to the requested limit and abort signal, with at most one claim per activity in each pass.

## 0.4.4-beta.0

### Patch Changes

- Updated dependencies [9e8ae24]
- Updated dependencies [6efc48c]
- Updated dependencies [c3c3f37]
- Updated dependencies [7938de1]
  - @adcp/sdk@18.0.0-beta.0

## 0.4.3

### Patch Changes

- de4842e: Persist Reliable Reporting exact-read progress and prioritize revisions interrupted by consumer shutdown after restart.
- Updated dependencies [12869bc]
- Updated dependencies [de4842e]
  - @adcp/sdk@17.5.0

## 0.4.2

### Patch Changes

- b91082a: Publish zero-row Official revisions for zero-buy reporting periods, and reclaim terminal obligations when that required revision is absent.
- 3eef405: Add a bounded Reliable Reporting operation that publishes only the latest elapsed sub-day period through an exact obligation lease.
- Updated dependencies [b91082a]
- Updated dependencies [348c896]
- Updated dependencies [3eef405]
- Updated dependencies [420313d]
  - @adcp/sdk@17.4.0

## 0.4.1

### Patch Changes

- cef1fbb: The manifest inspector now accepts `native_version_ref` on a manifest file entry, as AdCP's `core/reporting-file-entry.json` allows, instead of refusing the whole manifest as `MANIFEST_INVALID`. Each object read passes the entry's decoded, unmodified version to `ReportingResourceReader.read` as `nativeVersionRef`, so a reader for a versioned store (an S3 VersionId, a GCS generation) can read exactly the bytes the manifest listed rather than whatever the key holds now. A value that is not a 1 to 1024 character string is still `MANIFEST_INVALID`.

  The GCS resource reader reads a data object at that generation. The HTTPS reader refuses an object read that names a version, because a GET cannot select one.

- Updated dependencies [4c17c23]
- Updated dependencies [cef1fbb]
  - @adcp/sdk@17.3.1

## 0.4.0

### Minor Changes

- c8dc805: Skip `reporting.ledger_changed` delivery for empty first snapshot revisions while preserving notifications for later or non-empty revisions, backed by durable logical-slice commit history. Publish the SDK port input for authoritative slice firstness and the storage migration that retains it.

### Patch Changes

- 2039d51: Suppress `reporting.status_changed` when an empty first snapshot is the only health change. Other status changes still notify.
- fa0b894: Keep reporting publication queued for a bounded account-lock wait, project status snapshots without holding the publication lock, and retry contended configuration generations independently.
- Updated dependencies [db25737]
- Updated dependencies [f9b1e10]
- Updated dependencies [e1a0925]
- Updated dependencies [8e4b352]
- Updated dependencies [c8dc805]
- Updated dependencies [e0da083]
- Updated dependencies [e0da083]
- Updated dependencies [fa0b894]
- Updated dependencies [e0da083]
- Updated dependencies [e0da083]
- Updated dependencies [e0da083]
- Updated dependencies [e0da083]
  - @adcp/sdk@17.3.0

## 0.3.0

### Minor Changes

- 3408d45: Restore the closed-schema guarantees that AdCP 3.3.0-beta.6 removed when it opened schemas (adcontextprotocol/adcp#8866). This follows up on the 3.3.0-beta.6 adoption.
  - **Account projections keep declared members only.** `list_accounts`/`sync_accounts` identity objects (`account`, `operator_unit`, `identity_change`, `identity_change_preview`), reporting delivery states and `notification_configs` now drop every member their schema does not declare, at any depth. Credential-shaped keys, `ctx_metadata`, `authInfo` and write-only billing members are still refused outright; on `notification_configs` that newly includes a retained `webhook_secret` or `authentication.signing_secret`. These schemas declare no extension point, so in 17.0.0-beta.24 extension members passed through and now they are dropped.
  - **Managed reporting delivery** (`@adcp/reporting-storage`): `assertMaterializationOutcome` refuses adapter evidence whose resource, verification or nested evidence carries undeclared members, as it did while the schemas were closed, so an adapter that adds a vendor field fails the delivery with `DELIVERY_FAILED`. Its invalid-evidence message now names the Zod issue code rather than quoting the adapter's value. New `undeclaredReportingMaterializationMembers` on `@adcp/sdk/reporting/ledger` lists the offending paths.
  - **Notifications:** the runtime validates each payload against its webhook schema and refuses one that violates a `not` exclusion at any depth, including conditional ones: `access_token` on `reporting.delivery_ready`, `setup.url` on `account.status_changed`, `staged_update` on `creative.status_changed`. Other schema errors are not enforced, so partial payloads still emit. `proposal.offered` now carries identifier fields only, like `proposal.created`.
  - **Reporting subscriptions:** `sync_principal` refuses a subscription scope whose single member is an unknown selector. Before, such a scope passed validation and the coverage engine treated it as every authorized account. The engine now covers all accounts only for an explicit `all_authorized_accounts: true`.
  - **Bounded walks:** credential scanning records a `<too-deep>` hit instead of overflowing the stack, and `scrubExtensions` then drops the whole `ext` or `context` it could not inspect. The account projections fail with a typed error on values deeper than 256 levels. Reporting-status ingest omits diagnostics whose payload-derived pointer contains a control character (C0 and C1 controls, including CR, LF and ESC, and U+2028/U+2029).

- f6a6a76: Allow shared row-storage tables to hold rows written by another SDK without requiring its obligations in the JavaScript core ledger. The row-set obligation foreign key is removed; row-set ownership is maintained by each SDK's ledger transactions and retirement process.

  Migration: run `npx adcp-reporting-storage migrate` to apply migration 0011 to existing databases. Deployments applying the deprecated `REPORTING_ROW_STORAGE_MIGRATION` directly should reapply it. The migration drops the default `adcp_reporting_row_sets_obligation_id_fkey` constraint; remove any custom-named foreign key to the JavaScript obligations table separately. Row-set and chunk foreign keys within the shared tables remain in place.

- 8c55809: Reporting storage (experimental): the orphaned-object collector is fenced against a cloned or restored ledger database (#3292).

  A clone or point-in-time restore of the ledger database shares the live database's installation identity, namespace key and configuration, so it also shares `acknowledgeExclusiveNamespace: true`. Its collector saw an older set of references and would have deleted the live database's newer row objects. A real `collectOrphanedRowObjects` pass now claims the namespace first and refuses to delete when another database holds a newer claim.
  - **Fence.** A chain of create-only objects, one per epoch, under `{prefix}/{namespace_key}/_collector-fence/`, each holding a random token. The database records its last claim in `adcp_reporting_orphan_collector_fences`. A pass deletes only while the highest epoch in the bucket is exactly the claim the database recorded; it claims the next epoch before it deletes anything and re-reads the fence before every page that deletes and every 25 deletes within one. A copy taken before the original's latest claim sees a higher epoch and refuses.
  - **Reporting.** A refused binding has `status: 'fenced'` and `fence: { cause, detail, fenceEpoch?, recordedEpoch? }`; the result has a new required `fenced: string[]`, and the maintenance task raises a warning. Causes: `fence_advanced`, `claimed_elsewhere`, `token_mismatch`, `fence_missing`, `fence_regressed`, `fence_unreadable`, `claim_lost`, `migration_required`. `dryRun` reads the fence without claiming it and reports fenced bindings too.
  - **Takeover.** New `store.takeOverOrphanCollectorFence({ acknowledgePreviousOwnerGone: true, bindings?, includeReadOnly? })` for a database restored in place or whose predecessor is gone. It claims the next epoch and fences every other copy out; stop the previous owner's collector first, because a pass already running notices the new epoch at its next fence check (at most 25 deletes later).
  - **Limit.** Nothing in the database tells a copy from the original until one of them claims, so the first claim wins. Run orphan collection only on the live database, never on a copy of the deployment, and claim from the live database first when you roll this out. A fenced binding is checked again within the hour.

  Migration note (minor, breaking only for orphan collection):
  1. Run `npx adcp-reporting-storage migrate`: new version `0009`, `reporting_orphan_collector_fence` (additive; the SQL is exported as `REPORTING_ORPHAN_FENCE_MIGRATION`). Until it is applied, a pass reports every binding as `fenced` with cause `migration_required` and deletes nothing, and `postgresStorage().checkSchema()` names `0009` as pending.
  2. Run one real pass on the live database before any staging copy runs a collector.
  3. A custom store that implements `collectOrphanedRowObjects` for the maintenance task must return `fenced: []`. `ReportingOrphanBindingResultV1.status` gains `'fenced'`.
  4. Fence objects live in your object-store prefix. The provider contract is unchanged (create-only `putIfAbsent`, `get`, `list`, `delete`), except that `list` must now reflect keys `putIfAbsent` has already returned (read-after-write), as the bundled providers do. Run `runReportingRowObjectProviderConformanceV1` on a custom provider.

  See `docs/guides/REPORTING-OPERATIONS.md` and `docs/migration-reporting-storage-package.md`.

- 14a83dd: Support trusted-host reporting history before a configuration was installed (#3453). Pass `historyStart` in the service install context (or producer install options), and call `extendConfigurationHistory({ configurationId, historyStart })` to move ownership earlier without a new configuration generation. Source retention, schedule alignment, historical calendar compatibility, and generation overlap are validated. Coverage and consumer status include historical ownership while installedAt, fingerprints and existing publications stay unchanged.

  Live planning and execution take priority over history. `maxHistorySlicesPerSource` defaults to 10 claims per source offering per worker pass; `maxHistoryObligationsPerSource` optionally bounds history planning. Zero pauses either history operation. Budgets are local to each pass; hosts and adapters still coordinate shared upstream quotas. Backfill retries have a durable private recovery window from the first execution attempt without changing public period-based deadlines.

  Migration: upgrade the SDK and storage package together and reapply `REPORTING_LEDGER_MIGRATION` before starting the new workers. It adds the nullable `adcp_reporting_configurations.history_start` audit column and live-priority claim indexes idempotently; existing configurations keep their original ownership. Do not grant or extend history until all workers are upgraded. Custom stores opting into history must persist the history boundary and ordinal, implement atomic monotonic extension and generation-overlap checks at both install and extension, and honor live-first claims and `excludeHistoryOfferingIds`. See the reporting ledger guide for the API and pacing contract.

- 36f34f6: Reporting storage (experimental): `PostgresReportingLedgerStore` records issue-lifecycle events for the SDK's `issueObserver` (#3648). This mirrors the Python storage outbox (adcp-client-python#1874).
  - **Same-transaction writes.**
    - `syncConsumerStatusBatch` records `opened` when the new leaf conflicts with the seller's record, and `resolved` for the occurrence of the leaf it superseded.
    - `commitRevision` records `opened` when a restatement makes a leaf conflict or anchors one filed before any revision. It also records `resolved` when the read projection stops conflicting.
    - Both run under the account lock the write already holds. An event exists exactly when its transition committed.
  - **Exactly-once records.**
    - An occurrence is `(issue_id, consumer_id)`, since two consumers may reuse one `reporting_status_id`. `UNIQUE (issue_id, consumer_id, kind)` keeps every record exactly once across replicas, and the `event_id` is derived from that triple.
    - `sweepIssueEscalations` settles each candidate obligation first, then records `escalated` once.
  - **Delivery.**
    - `claimIssueEvents` hands out `SKIP LOCKED` leases, at most one per occurrence, in recording order.
    - `completeIssueEvent`, `releaseIssueEvent` and `pruneIssueEvents` settle and clean up, and `issueEventsReady()` reports whether the table exists. Pruning removes only whole closed occurrences (resolved, fully delivered past the retention, and with the causing statement superseded or the obligation gone), never an open one, because the table is also the occurrence ledger and no later write may record a delivered `event_id` again.
  - **Production service.** `createPostgresReliableReportingProductionService` accepts `issueObserver` (passed to the core service it drives) and adds `REPORTING_ISSUE_EVENTS_MIGRATION` to `setup.migrations` when it is set.

  Why minor: this ships a new versioned migration that `postgresStorage().checkSchema()` requires (`REPORTING_SCHEMA_BEHIND` until applied), and per the stability policy a schema change goes in a minor of `@adcp/reporting-storage`.

  Migration note:
  1. Run `npx adcp-reporting-storage migrate`. This adds version `0012`, `reporting_issue_events`; the SQL is exported as `REPORTING_ISSUE_EVENTS_MIGRATION`. It is additive: one new table (`adcp_reporting_issue_events`) and its indexes, with no change to any existing table, key, function or trigger. It is safe to apply while workers of the previous release still run; they record no events for their own writes.
  2. Until it is applied, writes record nothing and `issueEventsReady()` is `false`, and `issueObserver` refuses to start. Nothing else changes.
  3. No storage contract moves. The Python SDK ships the same outbox as its migration `0008`, keeps its storage contract at `2`, and uses the same `event_id` derivation.

  See `docs/migration-reporting-storage-package.md` and `docs/guides/REPORTING-LEDGER.md`.

- eeeb370: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`): the coverage function, engine, principal runtime, ledger and managed delivery follow the AdCP 3.3.0-beta.3 rules. All 120 canonical coverage vectors pass.
  - **Flights and cancellation (adcp#8617, #8618).** A buy's stop time uses `cancellation_effective_at`, the delivery stop under a cancellation, when present. Flight values at each period's end come from the buy's wire `flight_history`. **Breaking:** the non-wire `prior_flights` coverage input and `ReportingSubscriptionPriorFlightV1` are removed. Pass `flight_history` (`ReportingSubscriptionFlightHistoryEntryV1`) from `get_media_buys` instead.
  - **Billing stubs (adcp#8617).** A cutover onto a billing feed whose schedule has no boundary at E owes `[E, first boundary)` as one stub period. Owed rows, grouped obligations, ledger obligations and the wire `reporting_obligation` carry `stub: true`.
  - **Re-grants (adcp#8618).** The grant journal serves `authorization.regranted_at` on `list_accounts` and `sync_accounts` for a chain that continued past a loss of authority. **Breaking:**
    - `engine.observeGrants` now returns `{ authorized_at, regranted_at? }` per account.
    - The host account fact's `granted_at` is renamed `regranted_at`, the wire name.
  - **Sticky resolution (adcp#8619).** Each package resolves once per (buy, version), at the later of `accepted_at` and `confirmed_at`, among the offerings available then. It keeps that resolution until the offering is withdrawn. New: `resolveReportingSubscriptionPackageV1`. The managed path reads each package's `reporting_delivery_offering_ids` snapshot from `get_media_buys`.
  - **Admission (adcp#8619).** Under `max_accounts`, admission is sticky and ordered by `authorized_at`, then `account_id`. Accounts with another open exception keep their place. A deactivation releases its slots.
  - **Membership in place (adcp#8619).** Adding or removing `account_ids`, or changing `exclude_account_ids`, keeps the version. The engine records each edit per account as an `excluded_by_buyer` interval. Changing the scope kind or `operator_domains` still needs a new version, and `client.reporting.subscribe` auto-versions accordingly.
  - **Several feeds per purpose (adcp#8619).**
    - Pacing and analytics allow several subscriptions per account and purpose. Where two resolve one offering for a package, the lower `subscription_id` owes it, and the other records a package-level `overridden` exception.
    - Billing stays one per account at a scope level, and must use `match: exact` with `dimensions`.
  - **`destination_overrides` (adcp#8619).**
    - Each override is validated.
    - The readback carries `destination_override_refs`.
    - Managed delivery binds each account to its routed destination and template. New: `reportingSubscriptionDestinationForAccount`, plus `ReliableReportingSubscriptionBindingInputV1.destination`.
  - **Paged readback (adcp#8619).**
    - Lists of any length are kept.
    - The response lists 1,000 accounts inline, each list with its total.
    - `get_principal` `reporting_subscription_page` pages `accounts_with_exceptions`, `accounts_unauthorized` and `prior_versions`.
    - `onReadbackOverflow` and `readback_overflow` are deprecated and never report.
  - **Partial grants (adcp#8619).** With subscriptions, `sync_reporting_status` (SDK service) and `sync_reporting_receipts` (`@adcp/reporting-storage` service) refuse a task that the account's `authorization.allowed_tasks` leaves out with `SCOPE_INSUFFICIENT`. New: `assertReportingTaskGrantedV1`.
  - **Delivered rows (adcp#8619).** Creating a service with subscriptions refuses a managed-delivery offering whose `reporting_profile.primary_keys` omit `account_id`.
  - **Period arithmetic (adcp#8622).**
    - Each local date's first instant is always a boundary of a sub-daily local schedule, so `PT24H` equals `P1D` where midnight doesn't exist.
    - Reactivation resumes at the later of the reactivation instant and the end of the last period owed before the deactivation.
  - **Account requests (adcp#8620).** `accounts.ensure` outcomes carry the request's `resolution`, `effective_at` and `not_carried_over`. The account's money terms are on `account`.

- ff2feb6: Managed delivery for AdCP 3.3 subscription obligations (experimental `media_buy.reporting_subscriptions`, #3504).
  - `reportingSubscriptions.bindManagedGeneration` binds a managed subscription generation to its destination before the generation's first obligation is written. The planner calls it through `planSubscriptionObligations({ bindGeneration })`. A rejection writes nothing, and the next cycle tries again. A subscription that resolves a managed offering without a binding composition fails to plan.
  - Every row of a subscription revision carries `account_id`. It is stamped before the revision is bound, and a row naming another account is refused. Account revisions are unchanged.
  - `ReportingLedgerSubscriberV1.principal` scopes status subscribers: a subscription obligation's transitions reach only its owning principal.
  - The engine gains `isAuthorized(principal, accountId)`, and `frozenOwedSets` versions carry the frozen `destination_method`. `withReportingSubscriptionCoverageV1` is exported for compositions.
  - `@adcp/reporting-storage`:
    - `createPostgresReliableReportingProductionService` delivers managed subscription obligations. Pass the principal runtime as `reportingSubscriptions.principal`; the engine must have `isAuthorized`.
    - `createReportingSubscriptionManagedBindingV1` resolves the owner's current destination generation, authorizes it per account (`ensureDestinationAuthorization`), and installs a binding that freezes the version's `path_template`.
    - The managed worker passes the expanded `delivery_path` to adapters. It re-checks the owner's account authority before delivering and before settling, and releases a lost claim with `holdMaterialization` without failing it. Reads are scoped with `resolveSubscriptionPrincipal`.
    - `REPORTING_MANAGED_DELIVERY_MIGRATION` drops the three-column `adcp_reporting_managed_bindings` key, found by its columns, so bindings are keyed by their Core configuration. It is additive and idempotent.
    - `reportingObjectWriteName` takes an optional delivery path that sits inside the generation prefix, and `isReportingObjectWriteName` recognizes it. The GCS adapter writes there, and status reads scope to the owner.
    - Notification activity for a subscription obligation is fanned out only to its owning principal.

- d942a1f: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`, AdCP 3.3): the low-level building blocks move to a new `@adcp/sdk/reporting/advanced` subpath, tagged `@experimental`.
  - `@adcp/sdk/reporting/advanced` exports the coverage engine (`createReportingSubscriptionEngineV1`) and its stores (`createInMemoryReportingSubscriptionEngineStoreV1`, `createReportingSubscriptionEngineStateStoreV1`), the coverage function (`expectedSubscriptionPeriods`, `groupExpectedSubscriptionPeriodsV1`, `reportingSubscriptionCoverageGrantedV1`), the period calendar, offering selection, the capability builder (`reportingConfigurationCapabilitiesV1`), the consumer bridge (`reportingSubscriptionVersionRecordsV1`, `subscriptionExpectedReportingPeriodsV1`), and the service's subscription hooks (`ReliableReportingSubscriptionsOptionsV1` and its input types, `withReportingSubscriptionCoverageV1`).
  - `@adcp/sdk/reporting/service`, `/consumer` and `/ledger` no longer re-export them. Change the import path; the symbols are unchanged. The `reportingSubscriptions` option on `createReliableReportingService` is unchanged.
  - `@adcp/reporting-storage` imports `withReportingSubscriptionCoverageV1` and `ReliableReportingSubscriptionBindingInputV1` from the new subpath, so it needs an `@adcp/sdk` that has it.

- 18a1c0e: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`, AdCP 3.3): the managed seller path.
  - `createReliableReportingService({ subscriptions: SubscriptionOptions })` enables the feature without assembling the engine by hand. The service:
    - builds the coverage engine;
    - installs the `reporting_subscriptions` section on the principal runtime (`subscriptions.principals`, created without `reportingSubscriptions`);
    - fills in `capabilities.principal` in `install()`;
    - reconciles a principal after each `sync_principal` write that submits subscriptions (`reconcileOnWrite`, on by default);
    - sweeps every subscribed principal at the start of each `runCycle`.
  - **Derived inputs.** The roster comes from the platform's `accounts.list` and the buys from `sales.getMediaBuys`, read under the principal's identity. `accounts`, `buys`, `buyOfferings`, `accountDeliveryConfigs`, `endAccountConfigs`, `isPeriodDelivered` and `resolvePrincipal` override them. `configure` is required.
  - **Failures.** A roster that can't be read is a `PlatformConfigError` coded `SUBSCRIPTION_ROSTER_UNAVAILABLE`. Reconcile and planning failures are returned in `runCycle`'s `subscriptionPlanningFailures` and passed to `planningErrorHandler`; they are never thrown as an `AggregateError`.
  - **Options.** The names follow the Python SDK's `SubscriptionOptions`. The advanced block with your own `engine` still works, as before.
  - **Principal runtime.** The runtime gains `installReportingSubscriptions` (internal) and `PrincipalReportingSubscriptionSupport.onApplied`. Its `capabilities` reflects a section installed later.
  - **Service.** `service.subscriptionWiring` exposes the resolved wiring to compositions.
  - **`@adcp/reporting-storage`.** The production service accepts the managed block.

- 1e7a5c3: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`, AdCP 3.3): names frozen before beta.3. Every old name stays as a deprecated alias for one beta.
  - `PrincipalRef { tenantId, principalId }` (package root, `@adcp/sdk/server`, `/reporting/advanced`, `/reporting/ledger`) is the one principal identity type. `PrincipalStoreScope` and `ReportingLedgerSubscriptionPrincipalV1` are deprecated aliases.
  - "Owed" is the one word for what a seller must deliver (`@adcp/sdk/reporting/advanced`):
    - `expectedSubscriptionPeriods` → `owedSubscriptionPeriodsV1`, which also gains the `V1` suffix the module's other low-level symbols carry;
    - `groupExpectedSubscriptionPeriodsV1` → `groupOwedSubscriptionPeriodsV1`;
    - `ExpectedSubscriptionPeriodV1`, `ExpectedSubscriptionObligationV1` and `ExpectedSubscriptionPeriodsInputV1` → `OwedSubscriptionPeriodV1`, `OwedSubscriptionObligationV1` and `OwedSubscriptionPeriodsInputV1`;
    - `subscriptionExpectedReportingPeriodsV1` → `toExpectedReportingPeriodsV1`, which keeps "expected" because it feeds the consumer's `ExpectedReportingPeriod`.
  - The principal runtime's `recordReportingSubscriptionCoverage` → `recordSubscriptionReadback`, because it writes readback lists, not `subscription_coverage`. The engine's `listPrincipals` → `listSubscriptionPrincipals`, which matches the service hook it feeds.
  - `createReliableReportingService({ subscriptions })` and `createPostgresReliableReportingProductionService({ subscriptions })` replace `reportingSubscriptions`, which stays as a deprecated alias. Passing both is a `PlatformConfigError`.

- f8368e7: Reporting storage facade (experimental, AdCP 3.3): one storage decision covers the reporting ledger, `sync_principal` principal records, the reporting-subscription engine state and the buyer consumer's checkpoints and leases.
  - **`@adcp/sdk/storage`** (new subpath): `memoryStorage()` returns a process-local `ReportingStorage` (ledger, `principals`, `subscriptions`, `consumer`, `checkSchema()`, `close()`). It is refused outside `NODE_ENV=test|development` with `REPORTING_STORAGE_NOT_DURABLE`. Also exports `developmentEnvironment`, `requireDurable`, `isReportingStorage` and `DEVELOPMENT_ENVIRONMENTS`.
  - **`postgresStorage({ pool })`** in `@adcp/reporting-storage`: the durable storage over one pool. Its `checkSchema()` refuses a schema that is behind with `REPORTING_SCHEMA_BEHIND`, naming the pending versions and the command to run.
  - **Versioned migrations** in `@adcp/reporting-storage`: `migrations()`, `migrate(pool)`, `migrationStatus`, `pendingMigrations` and the `npx adcp-reporting-storage migrate [--status | --dry-run]` command. Versions are recorded in `adcp_schema_migrations`, the table the Python SDK uses. A schema set up by hand from the old constants migrates cleanly. `REPORTING_LEDGER_MIGRATION`, `REPORTING_MANAGED_DELIVERY_MIGRATION` and the other constants the migrations cover are deprecated re-exports for one beta.
  - **`createReliableReportingService({ storage })`** takes the storage instead of `store`, and passing both is refused. The first cycle runs `checkSchema()`. With the managed `subscriptions` block, engine state defaults to `storage.subscriptions`. `subscriptions.principals` is now optional: pass `subscriptions.principal` (the principal runtime's options) and the service builds the runtime over `storage.principals`, exposed as `service.principals`. `createPostgresReliableReportingProductionService({ storage })` accepts the same storage instead of `db`, and `createReliableReportingConsumerV1({ storage })` uses `storage.consumer` as its persistence.
  - **Durability is intrinsic.** `AdcpStateStore` declares `durability` (`InMemoryStateStore` is process-local, `PostgresStateStore` is durable). The `durability` option of `createPrincipalStateStore` and `createReportingSubscriptionEngineStateStoreV1` is deprecated: a value that agrees with the store is ignored, and one that contradicts it is refused.

- a74b552: The reporting ledger now holds subscription obligations for AdCP 3.3 principal-level reporting subscriptions (experimental `media_buy.reporting_subscriptions`, #3504).
  - `producer.planSubscriptionObligations({ account_id, principal, subscriptionId, configurations, obligations, owedThrough })` writes one subscription's frozen owed set into the ledger.
    - It installs one generation per (account, owning principal, subscription_id, subscription_version, resolved offering). The generation's `delivery_config_id` is the `subscription_id` and its `delivery_config_version` is the `subscription_version`. A changed generation throws `ReportingConfigurationImmutableError`.
    - Each obligation carries its own period, `media_buy_ids` frozen at its `scope_resolved_at` (the period end) and constituents. Its `periodOrdinal` is the period start in whole seconds. Periods are never grid-filled.
    - It then advances the mutable `owedSet.through` horizon on every generation the subscription owns on the account.
  - Subscription generations carry an immutable `subscription` block (`tenantId`, `principalId`, `subscriptionId`, `offeringId`, `ownership: 'owed_set'`) and a mutable `owedSet`. Account generations keep exactly their previous ids and fingerprints.
  - Completeness of an owed-set generation is its `owedSet.through` horizon, not ordinal counting. A gap is a period that is not owed, so it never raises a continuity error. A scope whose end is past the horizon reports `scope_closed: false` and keeps `coverage_complete: true`.
  - Caller isolation: `get_reporting_status`, `get_media_buy_delivery` and `sync_reporting_status` take `resolveSubscriptionPrincipal`. A caller sees account generations plus only its own subscription generations and obligations, and nothing of another principal's. Without it no subscription generation is visible. Snapshot queries carry `subscription_principal`.
  - Subscription obligations emit `offering_id` to callers served AdCP 3.3. `sync_reporting_status` accepts a status without `reporting_obligation_id` against a subscription generation only when it names an existing owed obligation.
  - `ReportingLedgerStore` gains optional `recordOwedSetProgress` and `findObligationByOrdinal` methods. A store must implement `recordOwedSetProgress` to hold subscription generations.
  - `@adcp/reporting-storage`: `REPORTING_LEDGER_MIGRATION` adds `adcp_reporting_configurations.subscription_key` (empty for account generations). It replaces the three-column generation constraint with a unique index on `(account_id, delivery_config_id, delivery_config_version, subscription_key)`. The migration is additive and idempotent, and existing rows keep their uniqueness. `PostgresReportingLedgerStore` implements the new methods and applies `subscription_principal` to every snapshot.

- 331d732: Owner-scoped receipts and statuses, and grant-aware coverage, for AdCP 3.3 reporting subscriptions (experimental `media_buy.reporting_subscriptions`, #3504).
  - **Owner-only receipts and statuses.** A subscription obligation accepts `sync_reporting_receipts` and `sync_reporting_status` only from its owning principal. Account obligations stay open to every consumer of the account. `reportingSubscriptionReceiptAdmissibleV1` is the single rule.
    - `createSyncReportingReceiptsHandler` takes `{ resolveSubscriptionPrincipal }` and passes an `admission` to stores that declare `receiptAdmission`.
    - `PostgresReportingManagedDeliveryStore` enforces it, and a refused receipt reads exactly like an unknown reference.
    - The production service wires it from `reportingSubscriptions.resolvePrincipal`.
  - **No post-revocation window.** This follows the owner's decision, ahead of the 3.3.0-beta.3 spec text; beta.2 still describes the old window. Once authority for an account ends, every task treats the account as unknown, receipts and statuses included. A seller that wants a buyer to finish reconciling keeps a reduced grant instead, for example `allowed_tasks` limited to `get_reporting_status`, `sync_reporting_receipts` and `sync_reporting_status`.
  - **Coverage follows the grant.** `ReportingSubscriptionAccountFactV1.allowed_tasks` carries the grant's `authorization.allowed_tasks`. The engine covers an account only while that list includes `get_reporting_status`; `reportingSubscriptionCoverageGrantedV1` holds the rule, and a grant with no task restriction counts as all tasks. Dropping `get_reporting_status` from the grant is a loss of authority for coverage at that instant, with an `accounts_unauthorized` entry. The same applies to an `authorizationChanged` push.
  - **Subscriptions off.** Nothing changes.

- 8374d8d: Reporting subscriptions (experimental, AdCP 3.3): buyer events.
  - `client.reporting.poll()` returns the events since the last acknowledgement, derived by comparing what the seller reports now (`reconcile`, the subscription readback, each account's `subscription_coverage[]`) with the snapshot saved by the last `batch.ack()`. Delivery is at least once with deterministic ids (`rse_` + `sha256(agent, type, natural key, version)`, the same ids as the Python SDK). A partial read never fabricates a change, and `poll({ baseline: true })` records the present without emitting it.
  - `client.reporting.events({ pollEvery, signal })` is the loop: each batch is acknowledged after the loop body has run for all its events.
  - `client.reporting.handleWebhook(verified)` treats a seller webhook as a doorbell: it wakes a running `events()` loop or polls inline. It takes only a `VerifiedWebhook`, built by `VerifiedWebhook.fromOutcome` from a successful signature verification.
  - Event types: `revision.available`, `revision.adjusted`, `period.late`, `period.missing_obligation`, `period.withheld`, `coverage.exception_opened`, `coverage.exception_closed`, `account.covered`, `account.unauthorized`, `account.regranted`, `subscription.state_changed`, `timezone.cutover`.
  - Snapshots live in a `ReportingEventStore` with compare-and-set (`ReportingEventConflictError` when another worker acknowledged first). `memoryStorage().events` and `postgresStorage({ pool }).events` provide one, `createReportingEventStore({ store })` builds one over any `AdcpStateStore` with `putIfMatch`, and the client takes it as `reportingEventStore`.
  - `@adcp/sdk/reporting/advanced` adds `deriveEvents`, `EVENT_TYPES` and `SNAPSHOT_VERSION`.

- 76d8a9c: Reporting storage (experimental): `row_binding_id` and `credentialRef` accept up to 255 characters, the AdCP identifier bound (#3282).

  Both were capped at 128 characters, tighter than every comparable AdCP identifier (`reporting_revision_id`, `resource_ref` and `destination_ref` use `^[A-Za-z0-9_.:-]{1,255}$`), so an adopter that derives binding IDs from AdCP destination references could be refused for no protocol reason. The configuration check, the `adcp_reporting_row_bindings` `CHECK` constraint and the keys of a provider's `clients` map now share one bound. The bound is exported as `REPORTING_ROW_BINDING_ID_MAX_LENGTH` and `REPORTING_ROW_CREDENTIAL_REF_MAX_LENGTH`, and the configuration errors say it.

  Why minor and not patch: widening what is accepted breaks nobody, but a stored `CHECK` has to change, so this ships a new versioned migration that `postgresStorage().checkSchema()` requires (`REPORTING_SCHEMA_BEHIND` until applied). Every existing deployment must run `migrate` before its application upgrades, and per the stability policy a schema change goes in a minor of `@adcp/reporting-storage`.

  Migration note:
  1. Run `npx adcp-reporting-storage migrate`: new version `0010`, `reporting_row_binding_id_bounds` (the SQL is exported as `REPORTING_ROW_BINDING_ID_BOUND_MIGRATION`). It drops the old unnamed 128-character `CHECK` and adds `adcp_reporting_row_bindings_row_binding_id_bounds` (255), only when the database still has the old one, so a current schema is untouched and nothing takes a lock. No data migration. A database that applies `REPORTING_ROW_STORAGE_MIGRATION` by hand gets the same change, and a fresh install is created with the new constraint.
  2. Until it runs, a binding ID longer than 128 characters passes the configuration check and registration fails with `STATE_UNAVAILABLE` naming `npx adcp-reporting-storage migrate (version 0010)`. Nothing that was valid before is refused.
  3. The Python SDK carries the same item (adcp-client-python#1498); keep the shared DDL equal when you upgrade both.

  See `docs/migration-reporting-storage-package.md` and `docs/guides/REPORTING-LEDGER.md`.

### Patch Changes

- c238cb4: BigQuery warehouse sink (experimental): the per-revision metadata load and the `current_rows` dependency on it are now part of the documented sink contract, and `revisionsTableId` is checked to be a string (#3285).

  The sink loads the rows table, then the revisions table, and `current_rows` picks each obligation's current revision from the revisions table. The TSDoc on `createBigQueryReportingWarehouseSinkV1`, `revisionsTableId`, `defaultTablesSql`, `currentRowsViewSql` and `reportingWarehouseCurrentRowsViewSqlV1`, and the BigQuery section of `docs/guides/REPORTING-LEDGER.md` and `docs/guides/REPORTING-OPERATIONS.md`, now state the load order, that the revisions table is required and must accept every column of the reference DDL, that rows can be visible before their revision metadata while `current_rows` shows only revisions whose metadata has loaded, what to query for what, and how a failed revisions load recovers (the plan is retained, the rows job is found by ID and not repeated, only the revisions job is retried, so rows are never duplicated). Tests pin the reference DDL to the metadata the sink actually loads, and assert the visibility and no-duplicate retry through the in-memory BigQuery.

  One defect fixed: the identifier check was a regular expression alone, which accepts `undefined`, so an untyped caller that omitted `revisionsTableId` was sent to a table literally named `undefined` instead of failing at construction. It now throws `BigQuery revisionsTableId is invalid`. Typed callers cannot hit this, and no valid configuration changes.

- 41c28e2: A `CONSUMER_STATUS_MISMATCH` now resolves when the seller's own record stops conflicting with the buyer's statement, not only when the buyer supersedes it (#3653). AdCP 3.3 allows both routes. Before, a seller restatement, or a seller marking the disputed revision unreadable, never cleared a `content_mismatch`, `revision_missing` or `unreadable` mismatch.

  The spec doesn't say per status when the seller's projection "no longer conflicts". The SDK now applies the reading it shares with the Python SDK:

  | Statement            | Conflicts while                                                   |
  | -------------------- | ----------------------------------------------------------------- |
  | `obligation_missing` | always                                                            |
  | `revision_missing`   | the seller has a current required revision                        |
  | `unreadable`         | no open `REVISION_UNREADABLE` marks the named revision unreadable |
  | `content_mismatch`   | the named revision is still the current required one              |
  | `received`           | the named revision is not the current required one                |
  - `projectReportingConsumerStatusMismatchV1` takes the obligation's persisted issues as a new optional last argument; `get_reporting_status` passes them.
  - An `unreadable` statement can conflict again after the seller retires its unreadable mark. That recurrence gets a new `issue_id` and `opened_at`, as the spec requires. Every other mismatch keeps its `issue_id`.
  - Seller-health suppression is unchanged: while the seller's own projection is degraded the mismatch is not published, and it returns with the same `issue_id`.
  - The issue observer follows the same rule. `reportingConsumerMismatchOccurrenceV1` takes optional `issues` and `at` arguments. The in-memory ledger and `@adcp/reporting-storage`'s PostgreSQL store pass them, and a `REVISION_UNREADABLE` write now settles the obligation's occurrences. Because a recurrence's identity and `opened_at` come from the seller's unreadable mark, both stores now record that mark's start and end as fixed facts. Neither the start nor the end is dated after the write. The start is fixed by the first write, and the end is never before it. The end, once set, never moves, including on a retried write. A custom store can do the same with the new experimental `normalizeReportingUnreadableMarkWriteV1`.

- 3645d89: Reporting storage (experimental): retirement, compaction and the write-intent sweep no longer take the per-object advisory lock, and a commit only takes it for an adopted object its own intent did not record (#3281).

  The lock (`adcp-reporting-object:{binding}:{objectRef}`) made every reference-checked delete a transaction that held a pooled connection and an advisory lock across the provider delete, and made every commit that adopted an existing object pay one lock round trip per object. Since every writable key template must include `{revision_key}`, only one row set can ever name a key, so the lock no longer ordered anything on those paths. Safety there comes from the reference check plus the fences that already existed: the account lock with the `FOR SHARE` on a header-only revision's predecessor, the `pruning` state each retirement and compaction commits before it deletes, the intent's `open` to `sweeping` transition against the commit that closes it, and version-pinned deletes. The full argument, case by case, is in `docs/guides/REPORTING-LEDGER.md` and on `deleteUnreferencedObjects`.

  Two places keep the lock, because nothing else orders them: the orphan collector's delete (its object is named by no record) and a commit that adopts an object its own write intent did not record (an earlier attempt's `PUT` landed before it was recorded). The collector now takes every binding's lock for the object in one transaction, as before. A retry that adopts an object its own intent recorded takes no lock and still proves it with the version-pinned `stat`.

  Why patch and not minor: no exported API, no schema and no wire behavior changes, and the lock key text is unchanged, so a rolling upgrade between a version that locks everywhere and this one is safe (every pair that still needs mutual exclusion keeps the lock on both sides). Nothing to migrate. The Python SDK carries the same item (adcp-client-python#1492); the exact final contract is under "Cross-SDK contract" in `docs/guides/REPORTING-LEDGER.md`.

- 4c6f99f: `createPostgresReliableReportingProductionService` accepts the core service's new `reportDefinitionVersions` and `undeclaredReportDefinitions` options and forwards `adcp33OnlyOfferings` on its platform, so a production seller's 1.2 report definitions are served to AdCP 3.3 callers only (adcp-client#3709).
- 56d566e: Reliable Reporting buyer reconciliation: expected periods can describe a configuration registered with `scope: { all_media_buys: true }`, where the seller freezes the buy set at `period.end`.
  - `ExpectedReportingPeriod.membership` (`ExpectedReportingMembership`) is `{ kind: 'media_buy_ids' }` by default, which keeps today's exact `mediaBuyIds` and `coverage` equality, or `{ kind: 'all_media_buys', requiredMediaBuyIds? }`. An `all_media_buys` expectation omits `mediaBuyIds` and `coverage`; sending either, an unknown kind, or a `requiredMediaBuyIds` that is not an array of non-empty strings throws `ReportingReconciliationError` `INVALID_EXPECTED_MEMBERSHIP` before any seller read. Such a period matches an obligation on its identity alone, so an existing obligation is never reported missing. To be definitive, the obligation has to carry valid coverage evidence whose partition equals its own `media_buy_ids`, with `scope_resolved_at` and `coverage.evaluated_at` at the instant `period.end` (compared by value, not spelling), and meet `coverageRequirement`. A failure is a blocking reason on the matched obligation (`SCOPE_CUTOFF_MISMATCH`, `COVERAGE_SCOPE_MISMATCH`, `COVERAGE_REQUIREMENT_NOT_MET`). An empty set with full coverage is an explicitly evaluated zero-buy period.
  - A `requiredMediaBuyIds` entry the seller omitted is a blocking per-buy issue on `ObligationReconciliation.issues` (`ReportingMembershipIssueV1`, code `REPORTING_SCOPE_MEMBER_MISSING`, `blocking: true`). The obligation still matches and is consumed for the buys it lists, but the result's `definitive` is false, and the omitted buy must never be marked reported or covered for that period.
  - Type change: `ExpectedReportingPeriod` is now a union over membership, so reading `mediaBuyIds` or `coverage` from an un-narrowed value gives `string[] | undefined` and `ExpectedReportingCoverage | undefined`. Objects built with `mediaBuyIds` and `coverage` type-check unchanged. `SubscriptionExpectationTemplateV1` does not accept `membership`, and `toExpectedReportingPeriodsV1` strips one a template supplies at runtime, because subscription obligations always carry a buyer-computed set.
  - `@adcp/reporting-storage`: the GCS delivery fence binds an exact buy set and coverage, so it does not support `all_media_buys`. The adapter still refuses an expectation without `mediaBuyIds` and `coverage` with `HOST_CALLBACK_FAILED`, as before. An expectation that sends `all_media_buys` together with those pins now fails the fence with `CONTENT_CONFLICT`.

- 5548655: Reporting notification recovery now reports an outstanding recipient as a typed, expected retry, and reports abandonment separately, so a host can stop alerting on every retry.
  - **`ReportingNotificationUnsettledError`** replaces the plain `Error` that `recoverOnce({ onError })` received when an emission returned with a recipient still outstanding (a 5xx, a 429, a transport error, a timeout or an emitter failure). The message is unchanged ("Reporting notification delivery is not settled for N recipient(s); retrying") except on the final attempt, where it ends "attempt N of M, not retrying". The error carries `transitionId`, `unsettled`, `attempt`, `maxAttempts` and up to ten `recipients`, each with its scope, `subscriberId`, `destinationGeneration`, a `reason` (`delivery_failed`, `delivery_runtime_error` or `retryable_suppression`) and `finalStatus` when the last attempt got an HTTP response. It never carries a URL or credential. The production service's scheduler `onError` receives the error without the claim, so these fields are how a host finds the subscriber that is not accepting deliveries. A retryable suppression on the first outstanding recipient still raises `ReportingNotificationRetryableSuppressionError`.
  - **`ReportingNotificationAbandonedError`** is reported to the same `onError` after a claim reaches `maxAttempts` and is abandoned: it left the pending set, will not be retried and was never recorded as delivered. `cause` is the final attempt's failure, which `onError` has already received. Hosts that alert on `onError` get one extra call per abandoned claim.

  The retry and abandonment behaviour itself is unchanged. The canonical wiring in `docs/guides/REPORTING-LEDGER.md` now logs the expected retry at `warn`.

- 28694b0: Reporting storage (experimental): period retirement resolves the period's open issue occurrences (#3648 follow-up).

  `retireExpiredPeriods` deleted a period's obligation and consumer statements but left its `CONSUMER_STATUS_MISMATCH` occurrences open in the issue-event outbox. Nothing could resolve or escalate them afterwards. An occurrence that had already escalated stayed open forever: the issue observer never received its `resolved` event, and retention never pruned it.

  Retirement now records `resolved` for each of the obligation's open occurrences in the same transaction that deletes the obligation. Pending events stay deliverable: the `resolved` event carries `issue: null` and no `principal`. The whole-occurrence prune collects the occurrence once it is delivered. Outbox rows are never deleted at retirement, so no undelivered event is lost.

  No migration and no API change. `ReportingIssueEventStoreV1` (experimental) now states the contract for custom stores: a store that deletes an obligation resolves the obligation's open occurrences in the same transaction.

- 8856bbd: The production service refuses `subscriptions.principal` without `notifications` with a message naming the fix. `@adcp/sdk` now lets development storage omit it; PostgreSQL storage still needs a delivering runtime.
- f31e94f: Reporting subscriptions (experimental, AdCP 3.3): a PostgreSQL production seller configured with `subscriptions.principal` now serves the same principal surface as the `memoryStorage()` seller. `createPostgresReliableReportingProductionService` builds the principal runtime with the `notification_configs` task (`syncAgentNotificationConfigs`) and marks it as service-built, so the service advertises `capability_changes` for it. Before, it served neither.
- dd467fb: The GCS managed-delivery fence now refuses, with `CONTENT_CONFLICT`, an expected period whose membership is `{ kind: 'media_buy_ids', packageCoverage: 'seller_frozen' }`. The fence binds a delivery to an exact buy set and exact coverage, and a seller-frozen expectation pins only the buys, so it has no package coverage to bind. Before, such an expectation reached the coverage comparison and was refused only because its buy-only coverage happened not to match. Expectations without `packageCoverage` behave as before.
- e1b1fd3: Reporting subscriptions docs (AdCP 3.3, experimental):
  - A README section.
  - The seller and buyer guides (`docs/guides/REPORTING-SUBSCRIPTIONS-SELLER.md`, `REPORTING-SUBSCRIPTIONS-BUYER.md`), with titles and sections matching the Python SDK.
  - A `reporting-subscriptions` skill with do/don't anti-patterns.
  - The reporting guides and the `@adcp/reporting-storage` README now show `postgresStorage({ pool })` and `npx adcp-reporting-storage migrate` instead of the migration constants.

  The generated `Agent` / `AgentCollection` `syncPrincipal` and `ADCPMultiAgentClient.syncPrincipal` TSDoc now start "Replaces each submitted section. To add a reporting subscription, use `client.reporting.subscribe`."

- b4682cb: Address SDK 17 adoption feedback (#3460): preserve the media-buy lifecycle for 3.0 buyers; include collection/proposal account notification types; validate account-change drains at the negotiated release; retain compatible legacy format pairings when a sibling option cannot be mapped; expose shared AssetVariant and targeting key arrays; generate exclusive daypart clock forms and nonempty Zod output types; and shorten unavailable-version diagnostics.

  Document all added union/enum members, vendor-metric planning behavior, and pnpm peer convergence in `docs/migration-16-to-17.md`. Release reporting-storage alongside this SDK beta, with `@adcp/reporting-storage@0.3.0-beta.1` requiring SDK `^17.0.0-beta.2`. Install both beta tags together with `--save-exact`; stable storage 0.2.0 continues to require SDK 16. No storage migrations change in this fix.

  Zod validation now enforces protocol-authored `minItems` throughout, including render-guidance positions, and preserves nonempty array output types as `[T, ...T[]]`. Empty arrays previously accepted contrary to the schema now fail validation.

- Updated dependencies [02803cc]
- Updated dependencies [c4fa4be]
- Updated dependencies [ce6e4ee]
- Updated dependencies [effbc6f]
- Updated dependencies [a3715a3]
- Updated dependencies [0f1e67c]
- Updated dependencies [544c155]
- Updated dependencies [a831111]
- Updated dependencies [b296a8a]
- Updated dependencies [eec99e4]
- Updated dependencies [a66b6b6]
- Updated dependencies [cf19067]
- Updated dependencies [a7c9ed4]
- Updated dependencies [0d8379a]
- Updated dependencies [4393a0e]
- Updated dependencies [97129aa]
- Updated dependencies [69a3527]
- Updated dependencies [2849dd6]
- Updated dependencies [eb59540]
- Updated dependencies [3408d45]
- Updated dependencies [7700d50]
- Updated dependencies [55d7c7c]
- Updated dependencies [20bbf93]
- Updated dependencies [d38e8e6]
- Updated dependencies [ca0bf28]
- Updated dependencies [f52e1ae]
- Updated dependencies [786cfb2]
- Updated dependencies [d3c2ece]
- Updated dependencies [aa6f26c]
- Updated dependencies [29c9af4]
- Updated dependencies [d30e129]
- Updated dependencies [64d7970]
- Updated dependencies [23ac341]
- Updated dependencies [cf19067]
- Updated dependencies [7dd3b86]
- Updated dependencies [8449d2b]
- Updated dependencies [a551c67]
- Updated dependencies [409fa25]
- Updated dependencies [41c28e2]
- Updated dependencies [a52a31e]
- Updated dependencies [cae11b7]
- Updated dependencies [14a8330]
- Updated dependencies [6fef3b8]
- Updated dependencies [505ddc9]
- Updated dependencies [7a812a1]
- Updated dependencies [c9e8f17]
- Updated dependencies [57ffd9f]
- Updated dependencies [dc54bf8]
- Updated dependencies [1c2ce71]
- Updated dependencies [cdf4ba7]
- Updated dependencies [b389cb5]
- Updated dependencies [e097d81]
- Updated dependencies [727c947]
- Updated dependencies [b497b8e]
- Updated dependencies [64d7970]
- Updated dependencies [21fed85]
- Updated dependencies [6cbcffb]
- Updated dependencies [d534771]
- Updated dependencies [179017a]
- Updated dependencies [b6538e5]
- Updated dependencies [0a109a9]
- Updated dependencies [a52a31e]
- Updated dependencies [daa32d9]
- Updated dependencies [dfed8a9]
- Updated dependencies [c3790c8]
- Updated dependencies [8947543]
- Updated dependencies [275d30d]
- Updated dependencies [f4cd027]
- Updated dependencies [8a04f48]
- Updated dependencies [ff77a2d]
- Updated dependencies [ea1345a]
- Updated dependencies [e23aa57]
- Updated dependencies [9cf1b55]
- Updated dependencies [023d4f6]
- Updated dependencies [d57b2b9]
- Updated dependencies [e2f04a1]
- Updated dependencies [b27fd8d]
- Updated dependencies [cc8a952]
- Updated dependencies [f49c85c]
- Updated dependencies [b4682cb]
- Updated dependencies [3483bea]
- Updated dependencies [ebf05d5]
- Updated dependencies [751e592]
- Updated dependencies [e043993]
- Updated dependencies [e2b1233]
- Updated dependencies [0f242f2]
- Updated dependencies [5c16f99]
- Updated dependencies [6141030]
- Updated dependencies [de9f899]
- Updated dependencies [3b319b3]
- Updated dependencies [039bb60]
- Updated dependencies [13c162c]
- Updated dependencies [e661722]
- Updated dependencies [992716d]
- Updated dependencies [5f61fde]
- Updated dependencies [dad64c2]
- Updated dependencies [291ea7d]
- Updated dependencies [460b1df]
- Updated dependencies [ec52e97]
- Updated dependencies [965dd6b]
- Updated dependencies [46a8f2a]
- Updated dependencies [0bf2bcc]
- Updated dependencies [acab9ec]
- Updated dependencies [4bce3fc]
- Updated dependencies [992716d]
- Updated dependencies [3971edf]
- Updated dependencies [0d8379a]
- Updated dependencies [12cbc02]
- Updated dependencies [6c74752]
- Updated dependencies [f143f53]
- Updated dependencies [9f9da45]
- Updated dependencies [c9e8f17]
- Updated dependencies [4c6f99f]
- Updated dependencies [56d566e]
- Updated dependencies [c1eaa38]
- Updated dependencies [14a83dd]
- Updated dependencies [ed8f98d]
- Updated dependencies [b22493e]
- Updated dependencies [ccc3293]
- Updated dependencies [36f34f6]
- Updated dependencies [b5f7461]
- Updated dependencies [0196364]
- Updated dependencies [0330ce4]
- Updated dependencies [d134d82]
- Updated dependencies [28694b0]
- Updated dependencies [be4dc4a]
- Updated dependencies [f31e94f]
- Updated dependencies [eeeb370]
- Updated dependencies [5e35609]
- Updated dependencies [cf19067]
- Updated dependencies [9d917bc]
- Updated dependencies [3dcbf64]
- Updated dependencies [ff2feb6]
- Updated dependencies [201e6dc]
- Updated dependencies [d942a1f]
- Updated dependencies [989e83b]
- Updated dependencies [e1b1fd3]
- Updated dependencies [edff7a7]
- Updated dependencies [8997e1d]
- Updated dependencies [ebb6cc7]
- Updated dependencies [18a1c0e]
- Updated dependencies [1e7a5c3]
- Updated dependencies [ed8ed37]
- Updated dependencies [f8368e7]
- Updated dependencies [3428a00]
- Updated dependencies [209ded8]
- Updated dependencies [a74b552]
- Updated dependencies [331d732]
- Updated dependencies [b6d741d]
- Updated dependencies [8374d8d]
- Updated dependencies [e4b43a3]
- Updated dependencies [7cfccfd]
- Updated dependencies [1da37d9]
- Updated dependencies [dc8cad8]
- Updated dependencies [b7b9ec8]
- Updated dependencies [4084b81]
- Updated dependencies [8856bbd]
- Updated dependencies [8e0ec72]
- Updated dependencies [a1c936e]
- Updated dependencies [0b69b70]
- Updated dependencies [5a8a707]
- Updated dependencies [e2348c5]
- Updated dependencies [8e7fdd8]
- Updated dependencies [047f45c]
- Updated dependencies [8a04f48]
- Updated dependencies [afb7415]
- Updated dependencies [dd367d5]
- Updated dependencies [b4682cb]
- Updated dependencies [ecdbd48]
- Updated dependencies [307c004]
- Updated dependencies [5a70a38]
- Updated dependencies [a551c67]
- Updated dependencies [cc8a952]
- Updated dependencies [07d1193]
- Updated dependencies [07262da]
- Updated dependencies [83d47c4]
- Updated dependencies [c649a4d]
- Updated dependencies [ed7888c]
- Updated dependencies [2995c6e]
- Updated dependencies [d62de63]
- Updated dependencies [5954e88]
- Updated dependencies [a824655]
- Updated dependencies [a52a31e]
- Updated dependencies [e71e710]
- Updated dependencies [95a61bf]
- Updated dependencies [e48377b]
- Updated dependencies [b9a1efd]
- Updated dependencies [b4682cb]
- Updated dependencies [5801442]
- Updated dependencies [82fec70]
- Updated dependencies [ccfc06c]
- Updated dependencies [bd09edd]
- Updated dependencies [89f451c]
- Updated dependencies [00b957a]
- Updated dependencies [768d4dd]
- Updated dependencies [8e32d00]
- Updated dependencies [0eebeb9]
- Updated dependencies [7f67c51]
  - @adcp/sdk@17.0.0

## 0.3.0-rc.11

### Patch Changes

- dd467fb: The GCS managed-delivery fence now refuses, with `CONTENT_CONFLICT`, an expected period whose membership is `{ kind: 'media_buy_ids', packageCoverage: 'seller_frozen' }`. The fence binds a delivery to an exact buy set and exact coverage, and a seller-frozen expectation pins only the buys, so it has no package coverage to bind. Before, such an expectation reached the coverage comparison and was refused only because its buy-only coverage happened not to match. Expectations without `packageCoverage` behave as before.
- Updated dependencies [5a70a38]
  - @adcp/sdk@17.0.0-rc.1

## 0.3.0-rc.10

### Patch Changes

- 41c28e2: A `CONSUMER_STATUS_MISMATCH` now resolves when the seller's own record stops conflicting with the buyer's statement, not only when the buyer supersedes it (#3653). AdCP 3.3 allows both routes. Before, a seller restatement, or a seller marking the disputed revision unreadable, never cleared a `content_mismatch`, `revision_missing` or `unreadable` mismatch.

  The spec doesn't say per status when the seller's projection "no longer conflicts". The SDK now applies the reading it shares with the Python SDK:

  | Statement            | Conflicts while                                                   |
  | -------------------- | ----------------------------------------------------------------- |
  | `obligation_missing` | always                                                            |
  | `revision_missing`   | the seller has a current required revision                        |
  | `unreadable`         | no open `REVISION_UNREADABLE` marks the named revision unreadable |
  | `content_mismatch`   | the named revision is still the current required one              |
  | `received`           | the named revision is not the current required one                |
  - `projectReportingConsumerStatusMismatchV1` takes the obligation's persisted issues as a new optional last argument; `get_reporting_status` passes them.
  - An `unreadable` statement can conflict again after the seller retires its unreadable mark. That recurrence gets a new `issue_id` and `opened_at`, as the spec requires. Every other mismatch keeps its `issue_id`.
  - Seller-health suppression is unchanged: while the seller's own projection is degraded the mismatch is not published, and it returns with the same `issue_id`.
  - The issue observer follows the same rule. `reportingConsumerMismatchOccurrenceV1` takes optional `issues` and `at` arguments. The in-memory ledger and `@adcp/reporting-storage`'s PostgreSQL store pass them, and a `REVISION_UNREADABLE` write now settles the obligation's occurrences. Because a recurrence's identity and `opened_at` come from the seller's unreadable mark, both stores now record that mark's start and end as fixed facts. Neither the start nor the end is dated after the write. The start is fixed by the first write, and the end is never before it. The end, once set, never moves, including on a retried write. A custom store can do the same with the new experimental `normalizeReportingUnreadableMarkWriteV1`.

- 4c6f99f: `createPostgresReliableReportingProductionService` accepts the core service's new `reportDefinitionVersions` and `undeclaredReportDefinitions` options and forwards `adcp33OnlyOfferings` on its platform, so a production seller's 1.2 report definitions are served to AdCP 3.3 callers only (adcp-client#3709).
- Updated dependencies [544c155]
- Updated dependencies [8449d2b]
- Updated dependencies [41c28e2]
- Updated dependencies [14a8330]
- Updated dependencies [1c2ce71]
- Updated dependencies [cdf4ba7]
- Updated dependencies [b389cb5]
- Updated dependencies [e097d81]
- Updated dependencies [dfed8a9]
- Updated dependencies [ea1345a]
- Updated dependencies [e043993]
- Updated dependencies [3b319b3]
- Updated dependencies [039bb60]
- Updated dependencies [4c6f99f]
- Updated dependencies [d62de63]
- Updated dependencies [7f67c51]
  - @adcp/sdk@17.0.0-rc.0

## 0.3.0-beta.9

### Patch Changes

- 5548655: Reporting notification recovery now reports an outstanding recipient as a typed, expected retry, and reports abandonment separately, so a host can stop alerting on every retry.
  - **`ReportingNotificationUnsettledError`** replaces the plain `Error` that `recoverOnce({ onError })` received when an emission returned with a recipient still outstanding (a 5xx, a 429, a transport error, a timeout or an emitter failure). The message is unchanged ("Reporting notification delivery is not settled for N recipient(s); retrying") except on the final attempt, where it ends "attempt N of M, not retrying". The error carries `transitionId`, `unsettled`, `attempt`, `maxAttempts` and up to ten `recipients`, each with its scope, `subscriberId`, `destinationGeneration`, a `reason` (`delivery_failed`, `delivery_runtime_error` or `retryable_suppression`) and `finalStatus` when the last attempt got an HTTP response. It never carries a URL or credential. The production service's scheduler `onError` receives the error without the claim, so these fields are how a host finds the subscriber that is not accepting deliveries. A retryable suppression on the first outstanding recipient still raises `ReportingNotificationRetryableSuppressionError`.
  - **`ReportingNotificationAbandonedError`** is reported to the same `onError` after a claim reaches `maxAttempts` and is abandoned: it left the pending set, will not be retried and was never recorded as delivered. `cause` is the final attempt's failure, which `onError` has already received. Hosts that alert on `onError` get one extra call per abandoned claim.

  The retry and abandonment behaviour itself is unchanged. The canonical wiring in `docs/guides/REPORTING-LEDGER.md` now logs the expected retry at `warn`.

- Updated dependencies [e23aa57]
- Updated dependencies [ed7888c]
- Updated dependencies [82fec70]
  - @adcp/sdk@17.0.0-beta.40

## 0.3.0-beta.8

### Patch Changes

- 56d566e: Reliable Reporting buyer reconciliation: expected periods can describe a configuration registered with `scope: { all_media_buys: true }`, where the seller freezes the buy set at `period.end`.
  - `ExpectedReportingPeriod.membership` (`ExpectedReportingMembership`) is `{ kind: 'media_buy_ids' }` by default, which keeps today's exact `mediaBuyIds` and `coverage` equality, or `{ kind: 'all_media_buys', requiredMediaBuyIds? }`. An `all_media_buys` expectation omits `mediaBuyIds` and `coverage`; sending either, an unknown kind, or a `requiredMediaBuyIds` that is not an array of non-empty strings throws `ReportingReconciliationError` `INVALID_EXPECTED_MEMBERSHIP` before any seller read. Such a period matches an obligation on its identity alone, so an existing obligation is never reported missing. To be definitive, the obligation has to carry valid coverage evidence whose partition equals its own `media_buy_ids`, with `scope_resolved_at` and `coverage.evaluated_at` at the instant `period.end` (compared by value, not spelling), and meet `coverageRequirement`. A failure is a blocking reason on the matched obligation (`SCOPE_CUTOFF_MISMATCH`, `COVERAGE_SCOPE_MISMATCH`, `COVERAGE_REQUIREMENT_NOT_MET`). An empty set with full coverage is an explicitly evaluated zero-buy period.
  - A `requiredMediaBuyIds` entry the seller omitted is a blocking per-buy issue on `ObligationReconciliation.issues` (`ReportingMembershipIssueV1`, code `REPORTING_SCOPE_MEMBER_MISSING`, `blocking: true`). The obligation still matches and is consumed for the buys it lists, but the result's `definitive` is false, and the omitted buy must never be marked reported or covered for that period.
  - Type change: `ExpectedReportingPeriod` is now a union over membership, so reading `mediaBuyIds` or `coverage` from an un-narrowed value gives `string[] | undefined` and `ExpectedReportingCoverage | undefined`. Objects built with `mediaBuyIds` and `coverage` type-check unchanged. `SubscriptionExpectationTemplateV1` does not accept `membership`, and `toExpectedReportingPeriodsV1` strips one a template supplies at runtime, because subscription obligations always carry a buyer-computed set.
  - `@adcp/reporting-storage`: the GCS delivery fence binds an exact buy set and coverage, so it does not support `all_media_buys`. The adapter still refuses an expectation without `mediaBuyIds` and `coverage` with `HOST_CALLBACK_FAILED`, as before. An expectation that sends `all_media_buys` together with those pins now fails the fence with `CONTENT_CONFLICT`.

- Updated dependencies [275d30d]
- Updated dependencies [56d566e]
- Updated dependencies [07d1193]
  - @adcp/sdk@17.0.0-beta.37

## 0.3.0-beta.7

### Minor Changes

- 3408d45: Restore the closed-schema guarantees that AdCP 3.3.0-beta.6 removed when it opened schemas (adcontextprotocol/adcp#8866). This follows up on the 3.3.0-beta.6 adoption.
  - **Account projections keep declared members only.** `list_accounts`/`sync_accounts` identity objects (`account`, `operator_unit`, `identity_change`, `identity_change_preview`), reporting delivery states and `notification_configs` now drop every member their schema does not declare, at any depth. Credential-shaped keys, `ctx_metadata`, `authInfo` and write-only billing members are still refused outright; on `notification_configs` that newly includes a retained `webhook_secret` or `authentication.signing_secret`. These schemas declare no extension point, so in 17.0.0-beta.24 extension members passed through and now they are dropped.
  - **Managed reporting delivery** (`@adcp/reporting-storage`): `assertMaterializationOutcome` refuses adapter evidence whose resource, verification or nested evidence carries undeclared members, as it did while the schemas were closed, so an adapter that adds a vendor field fails the delivery with `DELIVERY_FAILED`. Its invalid-evidence message now names the Zod issue code rather than quoting the adapter's value. New `undeclaredReportingMaterializationMembers` on `@adcp/sdk/reporting/ledger` lists the offending paths.
  - **Notifications:** the runtime validates each payload against its webhook schema and refuses one that violates a `not` exclusion at any depth, including conditional ones: `access_token` on `reporting.delivery_ready`, `setup.url` on `account.status_changed`, `staged_update` on `creative.status_changed`. Other schema errors are not enforced, so partial payloads still emit. `proposal.offered` now carries identifier fields only, like `proposal.created`.
  - **Reporting subscriptions:** `sync_principal` refuses a subscription scope whose single member is an unknown selector. Before, such a scope passed validation and the coverage engine treated it as every authorized account. The engine now covers all accounts only for an explicit `all_authorized_accounts: true`.
  - **Bounded walks:** credential scanning records a `<too-deep>` hit instead of overflowing the stack, and `scrubExtensions` then drops the whole `ext` or `context` it could not inspect. The account projections fail with a typed error on values deeper than 256 levels. Reporting-status ingest omits diagnostics whose payload-derived pointer contains a control character (C0 and C1 controls, including CR, LF and ESC, and U+2028/U+2029).

### Patch Changes

- Updated dependencies [3408d45]
  - @adcp/sdk@17.0.0-beta.25

## 0.3.0-beta.6

### Minor Changes

- f6a6a76: Allow shared row-storage tables to hold rows written by another SDK without requiring its obligations in the JavaScript core ledger. The row-set obligation foreign key is removed; row-set ownership is maintained by each SDK's ledger transactions and retirement process.

  Migration: run `npx adcp-reporting-storage migrate` to apply migration 0011 to existing databases. Deployments applying the deprecated `REPORTING_ROW_STORAGE_MIGRATION` directly should reapply it. The migration drops the default `adcp_reporting_row_sets_obligation_id_fkey` constraint; remove any custom-named foreign key to the JavaScript obligations table separately. Row-set and chunk foreign keys within the shared tables remain in place.

- 36f34f6: Reporting storage (experimental): `PostgresReportingLedgerStore` records issue-lifecycle events for the SDK's `issueObserver` (#3648). This mirrors the Python storage outbox (adcp-client-python#1874).
  - **Same-transaction writes.**
    - `syncConsumerStatusBatch` records `opened` when the new leaf conflicts with the seller's record, and `resolved` for the occurrence of the leaf it superseded.
    - `commitRevision` records `opened` when a restatement makes a leaf conflict or anchors one filed before any revision. It also records `resolved` when the read projection stops conflicting.
    - Both run under the account lock the write already holds. An event exists exactly when its transition committed.
  - **Exactly-once records.**
    - An occurrence is `(issue_id, consumer_id)`, since two consumers may reuse one `reporting_status_id`. `UNIQUE (issue_id, consumer_id, kind)` keeps every record exactly once across replicas, and the `event_id` is derived from that triple.
    - `sweepIssueEscalations` settles each candidate obligation first, then records `escalated` once.
  - **Delivery.**
    - `claimIssueEvents` hands out `SKIP LOCKED` leases, at most one per occurrence, in recording order.
    - `completeIssueEvent`, `releaseIssueEvent` and `pruneIssueEvents` settle and clean up, and `issueEventsReady()` reports whether the table exists. Pruning removes only whole closed occurrences (resolved, fully delivered past the retention, and with the causing statement superseded or the obligation gone), never an open one, because the table is also the occurrence ledger and no later write may record a delivered `event_id` again.
  - **Production service.** `createPostgresReliableReportingProductionService` accepts `issueObserver` (passed to the core service it drives) and adds `REPORTING_ISSUE_EVENTS_MIGRATION` to `setup.migrations` when it is set.

  Why minor: this ships a new versioned migration that `postgresStorage().checkSchema()` requires (`REPORTING_SCHEMA_BEHIND` until applied), and per the stability policy a schema change goes in a minor of `@adcp/reporting-storage`.

  Migration note:
  1. Run `npx adcp-reporting-storage migrate`. This adds version `0012`, `reporting_issue_events`; the SQL is exported as `REPORTING_ISSUE_EVENTS_MIGRATION`. It is additive: one new table (`adcp_reporting_issue_events`) and its indexes, with no change to any existing table, key, function or trigger. It is safe to apply while workers of the previous release still run; they record no events for their own writes.
  2. Until it is applied, writes record nothing and `issueEventsReady()` is `false`, and `issueObserver` refuses to start. Nothing else changes.
  3. No storage contract moves. The Python SDK ships the same outbox as its migration `0008`, keeps its storage contract at `2`, and uses the same `event_id` derivation.

  See `docs/migration-reporting-storage-package.md` and `docs/guides/REPORTING-LEDGER.md`.

### Patch Changes

- 28694b0: Reporting storage (experimental): period retirement resolves the period's open issue occurrences (#3648 follow-up).

  `retireExpiredPeriods` deleted a period's obligation and consumer statements but left its `CONSUMER_STATUS_MISMATCH` occurrences open in the issue-event outbox. Nothing could resolve or escalate them afterwards. An occurrence that had already escalated stayed open forever: the issue observer never received its `resolved` event, and retention never pruned it.

  Retirement now records `resolved` for each of the obligation's open occurrences in the same transaction that deletes the obligation. Pending events stay deliverable: the `resolved` event carries `issue: null` and no `principal`. The whole-occurrence prune collects the occurrence once it is delivered. Outbox rows are never deleted at retirement, so no undelivered event is lost.

  No migration and no API change. `ReportingIssueEventStoreV1` (experimental) now states the contract for custom stores: a store that deletes an obligation resolves the obligation's open occurrences in the same transaction.

- Updated dependencies [f52e1ae]
- Updated dependencies [29c9af4]
- Updated dependencies [cae11b7]
- Updated dependencies [7a812a1]
- Updated dependencies [57ffd9f]
- Updated dependencies [727c947]
- Updated dependencies [daa32d9]
- Updated dependencies [c3790c8]
- Updated dependencies [8947543]
- Updated dependencies [3971edf]
- Updated dependencies [36f34f6]
- Updated dependencies [28694b0]
- Updated dependencies [8e0ec72]
- Updated dependencies [8e7fdd8]
- Updated dependencies [307c004]
  - @adcp/sdk@17.0.0-beta.22

## 0.3.0-beta.5

This release accompanies SDK `17.0.0-beta.15`; its `^17.0.0-beta.14` peer range accepts that version. SDK beta.14 was not published.

### Patch Changes

- c238cb4: BigQuery warehouse sink (experimental): the per-revision metadata load and the `current_rows` dependency on it are now part of the documented sink contract, and `revisionsTableId` is checked to be a string (#3285).

  The sink loads the rows table, then the revisions table, and `current_rows` picks each obligation's current revision from the revisions table. The TSDoc on `createBigQueryReportingWarehouseSinkV1`, `revisionsTableId`, `defaultTablesSql`, `currentRowsViewSql` and `reportingWarehouseCurrentRowsViewSqlV1`, and the BigQuery section of `docs/guides/REPORTING-LEDGER.md` and `docs/guides/REPORTING-OPERATIONS.md`, now state the load order, that the revisions table is required and must accept every column of the reference DDL, that rows can be visible before their revision metadata while `current_rows` shows only revisions whose metadata has loaded, what to query for what, and how a failed revisions load recovers (the plan is retained, the rows job is found by ID and not repeated, only the revisions job is retried, so rows are never duplicated). Tests pin the reference DDL to the metadata the sink actually loads, and assert the visibility and no-duplicate retry through the in-memory BigQuery.

  One defect fixed: the identifier check was a regular expression alone, which accepts `undefined`, so an untyped caller that omitted `revisionsTableId` was sent to a table literally named `undefined` instead of failing at construction. It now throws `BigQuery revisionsTableId is invalid`. Typed callers cannot hit this, and no valid configuration changes.

- 3645d89: Reporting storage (experimental): retirement, compaction and the write-intent sweep no longer take the per-object advisory lock, and a commit only takes it for an adopted object its own intent did not record (#3281).

  The lock (`adcp-reporting-object:{binding}:{objectRef}`) made every reference-checked delete a transaction that held a pooled connection and an advisory lock across the provider delete, and made every commit that adopted an existing object pay one lock round trip per object. Since every writable key template must include `{revision_key}`, only one row set can ever name a key, so the lock no longer ordered anything on those paths. Safety there comes from the reference check plus the fences that already existed: the account lock with the `FOR SHARE` on a header-only revision's predecessor, the `pruning` state each retirement and compaction commits before it deletes, the intent's `open` to `sweeping` transition against the commit that closes it, and version-pinned deletes. The full argument, case by case, is in `docs/guides/REPORTING-LEDGER.md` and on `deleteUnreferencedObjects`.

  Two places keep the lock, because nothing else orders them: the orphan collector's delete (its object is named by no record) and a commit that adopts an object its own write intent did not record (an earlier attempt's `PUT` landed before it was recorded). The collector now takes every binding's lock for the object in one transaction, as before. A retry that adopts an object its own intent recorded takes no lock and still proves it with the version-pinned `stat`.

  Why patch and not minor: no exported API, no schema and no wire behavior changes, and the lock key text is unchanged, so a rolling upgrade between a version that locks everywhere and this one is safe (every pair that still needs mutual exclusion keeps the lock on both sides). Nothing to migrate. The Python SDK carries the same item (adcp-client-python#1492); the exact final contract is under "Cross-SDK contract" in `docs/guides/REPORTING-LEDGER.md`.

- Updated dependencies [a1c936e]
- Updated dependencies [83d47c4]
  - @adcp/sdk@17.0.0-beta.14

## 0.3.0-beta.4

### Minor Changes

- 8c55809: Reporting storage (experimental): the orphaned-object collector is fenced against a cloned or restored ledger database (#3292).

  A clone or point-in-time restore of the ledger database shares the live database's installation identity, namespace key and configuration, so it also shares `acknowledgeExclusiveNamespace: true`. Its collector saw an older set of references and would have deleted the live database's newer row objects. A real `collectOrphanedRowObjects` pass now claims the namespace first and refuses to delete when another database holds a newer claim.
  - **Fence.** A chain of create-only objects, one per epoch, under `{prefix}/{namespace_key}/_collector-fence/`, each holding a random token. The database records its last claim in `adcp_reporting_orphan_collector_fences`. A pass deletes only while the highest epoch in the bucket is exactly the claim the database recorded; it claims the next epoch before it deletes anything and re-reads the fence before every page that deletes and every 25 deletes within one. A copy taken before the original's latest claim sees a higher epoch and refuses.
  - **Reporting.** A refused binding has `status: 'fenced'` and `fence: { cause, detail, fenceEpoch?, recordedEpoch? }`; the result has a new required `fenced: string[]`, and the maintenance task raises a warning. Causes: `fence_advanced`, `claimed_elsewhere`, `token_mismatch`, `fence_missing`, `fence_regressed`, `fence_unreadable`, `claim_lost`, `migration_required`. `dryRun` reads the fence without claiming it and reports fenced bindings too.
  - **Takeover.** New `store.takeOverOrphanCollectorFence({ acknowledgePreviousOwnerGone: true, bindings?, includeReadOnly? })` for a database restored in place or whose predecessor is gone. It claims the next epoch and fences every other copy out; stop the previous owner's collector first, because a pass already running notices the new epoch at its next fence check (at most 25 deletes later).
  - **Limit.** Nothing in the database tells a copy from the original until one of them claims, so the first claim wins. Run orphan collection only on the live database, never on a copy of the deployment, and claim from the live database first when you roll this out. A fenced binding is checked again within the hour.

  Migration note (minor, breaking only for orphan collection):
  1. Run `npx adcp-reporting-storage migrate`: new version `0009`, `reporting_orphan_collector_fence` (additive; the SQL is exported as `REPORTING_ORPHAN_FENCE_MIGRATION`). Until it is applied, a pass reports every binding as `fenced` with cause `migration_required` and deletes nothing, and `postgresStorage().checkSchema()` names `0009` as pending.
  2. Run one real pass on the live database before any staging copy runs a collector.
  3. A custom store that implements `collectOrphanedRowObjects` for the maintenance task must return `fenced: []`. `ReportingOrphanBindingResultV1.status` gains `'fenced'`.
  4. Fence objects live in your object-store prefix. The provider contract is unchanged (create-only `putIfAbsent`, `get`, `list`, `delete`), except that `list` must now reflect keys `putIfAbsent` has already returned (read-after-write), as the bundled providers do. Run `runReportingRowObjectProviderConformanceV1` on a custom provider.

  See `docs/guides/REPORTING-OPERATIONS.md` and `docs/migration-reporting-storage-package.md`.

- 76d8a9c: Reporting storage (experimental): `row_binding_id` and `credentialRef` accept up to 255 characters, the AdCP identifier bound (#3282).

  Both were capped at 128 characters, tighter than every comparable AdCP identifier (`reporting_revision_id`, `resource_ref` and `destination_ref` use `^[A-Za-z0-9_.:-]{1,255}$`), so an adopter that derives binding IDs from AdCP destination references could be refused for no protocol reason. The configuration check, the `adcp_reporting_row_bindings` `CHECK` constraint and the keys of a provider's `clients` map now share one bound. The bound is exported as `REPORTING_ROW_BINDING_ID_MAX_LENGTH` and `REPORTING_ROW_CREDENTIAL_REF_MAX_LENGTH`, and the configuration errors say it.

  Why minor and not patch: widening what is accepted breaks nobody, but a stored `CHECK` has to change, so this ships a new versioned migration that `postgresStorage().checkSchema()` requires (`REPORTING_SCHEMA_BEHIND` until applied). Every existing deployment must run `migrate` before its application upgrades, and per the stability policy a schema change goes in a minor of `@adcp/reporting-storage`.

  Migration note:
  1. Run `npx adcp-reporting-storage migrate`: new version `0010`, `reporting_row_binding_id_bounds` (the SQL is exported as `REPORTING_ROW_BINDING_ID_BOUND_MIGRATION`). It drops the old unnamed 128-character `CHECK` and adds `adcp_reporting_row_bindings_row_binding_id_bounds` (255), only when the database still has the old one, so a current schema is untouched and nothing takes a lock. No data migration. A database that applies `REPORTING_ROW_STORAGE_MIGRATION` by hand gets the same change, and a fresh install is created with the new constraint.
  2. Until it runs, a binding ID longer than 128 characters passes the configuration check and registration fails with `STATE_UNAVAILABLE` naming `npx adcp-reporting-storage migrate (version 0010)`. Nothing that was valid before is refused.
  3. The Python SDK carries the same item (adcp-client-python#1498); keep the shared DDL equal when you upgrade both.

  See `docs/migration-reporting-storage-package.md` and `docs/guides/REPORTING-LEDGER.md`.

### Patch Changes

- Updated dependencies [d534771]
- Updated dependencies [0bf2bcc]
- Updated dependencies [047f45c]
- Updated dependencies [dd367d5]
  - @adcp/sdk@17.0.0-beta.13

## 0.3.0-beta.3

### Minor Changes

- 8374d8d: Reporting subscriptions (experimental, AdCP 3.3): buyer events.
  - `client.reporting.poll()` returns the events since the last acknowledgement, derived by comparing what the seller reports now (`reconcile`, the subscription readback, each account's `subscription_coverage[]`) with the snapshot saved by the last `batch.ack()`. Delivery is at least once with deterministic ids (`rse_` + `sha256(agent, type, natural key, version)`, the same ids as the Python SDK). A partial read never fabricates a change, and `poll({ baseline: true })` records the present without emitting it.
  - `client.reporting.events({ pollEvery, signal })` is the loop: each batch is acknowledged after the loop body has run for all its events.
  - `client.reporting.handleWebhook(verified)` treats a seller webhook as a doorbell: it wakes a running `events()` loop or polls inline. It takes only a `VerifiedWebhook`, built by `VerifiedWebhook.fromOutcome` from a successful signature verification.
  - Event types: `revision.available`, `revision.adjusted`, `period.late`, `period.missing_obligation`, `period.withheld`, `coverage.exception_opened`, `coverage.exception_closed`, `account.covered`, `account.unauthorized`, `account.regranted`, `subscription.state_changed`, `timezone.cutover`.
  - Snapshots live in a `ReportingEventStore` with compare-and-set (`ReportingEventConflictError` when another worker acknowledged first). `memoryStorage().events` and `postgresStorage({ pool }).events` provide one, `createReportingEventStore({ store })` builds one over any `AdcpStateStore` with `putIfMatch`, and the client takes it as `reportingEventStore`.
  - `@adcp/sdk/reporting/advanced` adds `deriveEvents`, `EVENT_TYPES` and `SNAPSHOT_VERSION`.

### Patch Changes

- 8856bbd: The production service refuses `subscriptions.principal` without `notifications` with a message naming the fix. `@adcp/sdk` now lets development storage omit it; PostgreSQL storage still needs a delivering runtime.
- f31e94f: Reporting subscriptions (experimental, AdCP 3.3): a PostgreSQL production seller configured with `subscriptions.principal` now serves the same principal surface as the `memoryStorage()` seller. `createPostgresReliableReportingProductionService` builds the principal runtime with the `notification_configs` task (`syncAgentNotificationConfigs`) and marks it as service-built, so the service advertises `capability_changes` for it. Before, it served neither.
- Updated dependencies [a831111]
- Updated dependencies [b296a8a]
- Updated dependencies [9cf1b55]
- Updated dependencies [6141030]
- Updated dependencies [ed8f98d]
- Updated dependencies [b5f7461]
- Updated dependencies [d134d82]
- Updated dependencies [f31e94f]
- Updated dependencies [8374d8d]
- Updated dependencies [e4b43a3]
- Updated dependencies [7cfccfd]
- Updated dependencies [1da37d9]
- Updated dependencies [dc8cad8]
- Updated dependencies [b7b9ec8]
- Updated dependencies [8856bbd]
  - @adcp/sdk@17.0.0-beta.12

## 0.3.0-beta.2

### Minor Changes

- eeeb370: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`): the coverage function, engine, principal runtime, ledger and managed delivery follow the AdCP 3.3.0-beta.3 rules. All 120 canonical coverage vectors pass.
  - **Flights and cancellation (adcp#8617, #8618).** A buy's stop time uses `cancellation_effective_at`, the delivery stop under a cancellation, when present. Flight values at each period's end come from the buy's wire `flight_history`. **Breaking:** the non-wire `prior_flights` coverage input and `ReportingSubscriptionPriorFlightV1` are removed. Pass `flight_history` (`ReportingSubscriptionFlightHistoryEntryV1`) from `get_media_buys` instead.
  - **Billing stubs (adcp#8617).** A cutover onto a billing feed whose schedule has no boundary at E owes `[E, first boundary)` as one stub period. Owed rows, grouped obligations, ledger obligations and the wire `reporting_obligation` carry `stub: true`.
  - **Re-grants (adcp#8618).** The grant journal serves `authorization.regranted_at` on `list_accounts` and `sync_accounts` for a chain that continued past a loss of authority. **Breaking:**
    - `engine.observeGrants` now returns `{ authorized_at, regranted_at? }` per account.
    - The host account fact's `granted_at` is renamed `regranted_at`, the wire name.
  - **Sticky resolution (adcp#8619).** Each package resolves once per (buy, version), at the later of `accepted_at` and `confirmed_at`, among the offerings available then. It keeps that resolution until the offering is withdrawn. New: `resolveReportingSubscriptionPackageV1`. The managed path reads each package's `reporting_delivery_offering_ids` snapshot from `get_media_buys`.
  - **Admission (adcp#8619).** Under `max_accounts`, admission is sticky and ordered by `authorized_at`, then `account_id`. Accounts with another open exception keep their place. A deactivation releases its slots.
  - **Membership in place (adcp#8619).** Adding or removing `account_ids`, or changing `exclude_account_ids`, keeps the version. The engine records each edit per account as an `excluded_by_buyer` interval. Changing the scope kind or `operator_domains` still needs a new version, and `client.reporting.subscribe` auto-versions accordingly.
  - **Several feeds per purpose (adcp#8619).**
    - Pacing and analytics allow several subscriptions per account and purpose. Where two resolve one offering for a package, the lower `subscription_id` owes it, and the other records a package-level `overridden` exception.
    - Billing stays one per account at a scope level, and must use `match: exact` with `dimensions`.
  - **`destination_overrides` (adcp#8619).**
    - Each override is validated.
    - The readback carries `destination_override_refs`.
    - Managed delivery binds each account to its routed destination and template. New: `reportingSubscriptionDestinationForAccount`, plus `ReliableReportingSubscriptionBindingInputV1.destination`.
  - **Paged readback (adcp#8619).**
    - Lists of any length are kept.
    - The response lists 1,000 accounts inline, each list with its total.
    - `get_principal` `reporting_subscription_page` pages `accounts_with_exceptions`, `accounts_unauthorized` and `prior_versions`.
    - `onReadbackOverflow` and `readback_overflow` are deprecated and never report.
  - **Partial grants (adcp#8619).** With subscriptions, `sync_reporting_status` (SDK service) and `sync_reporting_receipts` (`@adcp/reporting-storage` service) refuse a task that the account's `authorization.allowed_tasks` leaves out with `SCOPE_INSUFFICIENT`. New: `assertReportingTaskGrantedV1`.
  - **Delivered rows (adcp#8619).** Creating a service with subscriptions refuses a managed-delivery offering whose `reporting_profile.primary_keys` omit `account_id`.
  - **Period arithmetic (adcp#8622).**
    - Each local date's first instant is always a boundary of a sub-daily local schedule, so `PT24H` equals `P1D` where midnight doesn't exist.
    - Reactivation resumes at the later of the reactivation instant and the end of the last period owed before the deactivation.
  - **Account requests (adcp#8620).** `accounts.ensure` outcomes carry the request's `resolution`, `effective_at` and `not_carried_over`. The account's money terms are on `account`.

- ff2feb6: Managed delivery for AdCP 3.3 subscription obligations (experimental `media_buy.reporting_subscriptions`, #3504).
  - `reportingSubscriptions.bindManagedGeneration` binds a managed subscription generation to its destination before the generation's first obligation is written. The planner calls it through `planSubscriptionObligations({ bindGeneration })`. A rejection writes nothing, and the next cycle tries again. A subscription that resolves a managed offering without a binding composition fails to plan.
  - Every row of a subscription revision carries `account_id`. It is stamped before the revision is bound, and a row naming another account is refused. Account revisions are unchanged.
  - `ReportingLedgerSubscriberV1.principal` scopes status subscribers: a subscription obligation's transitions reach only its owning principal.
  - The engine gains `isAuthorized(principal, accountId)`, and `frozenOwedSets` versions carry the frozen `destination_method`. `withReportingSubscriptionCoverageV1` is exported for compositions.
  - `@adcp/reporting-storage`:
    - `createPostgresReliableReportingProductionService` delivers managed subscription obligations. Pass the principal runtime as `reportingSubscriptions.principal`; the engine must have `isAuthorized`.
    - `createReportingSubscriptionManagedBindingV1` resolves the owner's current destination generation, authorizes it per account (`ensureDestinationAuthorization`), and installs a binding that freezes the version's `path_template`.
    - The managed worker passes the expanded `delivery_path` to adapters. It re-checks the owner's account authority before delivering and before settling, and releases a lost claim with `holdMaterialization` without failing it. Reads are scoped with `resolveSubscriptionPrincipal`.
    - `REPORTING_MANAGED_DELIVERY_MIGRATION` drops the three-column `adcp_reporting_managed_bindings` key, found by its columns, so bindings are keyed by their Core configuration. It is additive and idempotent.
    - `reportingObjectWriteName` takes an optional delivery path that sits inside the generation prefix, and `isReportingObjectWriteName` recognizes it. The GCS adapter writes there, and status reads scope to the owner.
    - Notification activity for a subscription obligation is fanned out only to its owning principal.

- d942a1f: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`, AdCP 3.3): the low-level building blocks move to a new `@adcp/sdk/reporting/advanced` subpath, tagged `@experimental`.
  - `@adcp/sdk/reporting/advanced` exports the coverage engine (`createReportingSubscriptionEngineV1`) and its stores (`createInMemoryReportingSubscriptionEngineStoreV1`, `createReportingSubscriptionEngineStateStoreV1`), the coverage function (`expectedSubscriptionPeriods`, `groupExpectedSubscriptionPeriodsV1`, `reportingSubscriptionCoverageGrantedV1`), the period calendar, offering selection, the capability builder (`reportingConfigurationCapabilitiesV1`), the consumer bridge (`reportingSubscriptionVersionRecordsV1`, `subscriptionExpectedReportingPeriodsV1`), and the service's subscription hooks (`ReliableReportingSubscriptionsOptionsV1` and its input types, `withReportingSubscriptionCoverageV1`).
  - `@adcp/sdk/reporting/service`, `/consumer` and `/ledger` no longer re-export them. Change the import path; the symbols are unchanged. The `reportingSubscriptions` option on `createReliableReportingService` is unchanged.
  - `@adcp/reporting-storage` imports `withReportingSubscriptionCoverageV1` and `ReliableReportingSubscriptionBindingInputV1` from the new subpath, so it needs an `@adcp/sdk` that has it.

- 18a1c0e: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`, AdCP 3.3): the managed seller path.
  - `createReliableReportingService({ subscriptions: SubscriptionOptions })` enables the feature without assembling the engine by hand. The service:
    - builds the coverage engine;
    - installs the `reporting_subscriptions` section on the principal runtime (`subscriptions.principals`, created without `reportingSubscriptions`);
    - fills in `capabilities.principal` in `install()`;
    - reconciles a principal after each `sync_principal` write that submits subscriptions (`reconcileOnWrite`, on by default);
    - sweeps every subscribed principal at the start of each `runCycle`.
  - **Derived inputs.** The roster comes from the platform's `accounts.list` and the buys from `sales.getMediaBuys`, read under the principal's identity. `accounts`, `buys`, `buyOfferings`, `accountDeliveryConfigs`, `endAccountConfigs`, `isPeriodDelivered` and `resolvePrincipal` override them. `configure` is required.
  - **Failures.** A roster that can't be read is a `PlatformConfigError` coded `SUBSCRIPTION_ROSTER_UNAVAILABLE`. Reconcile and planning failures are returned in `runCycle`'s `subscriptionPlanningFailures` and passed to `planningErrorHandler`; they are never thrown as an `AggregateError`.
  - **Options.** The names follow the Python SDK's `SubscriptionOptions`. The advanced block with your own `engine` still works, as before.
  - **Principal runtime.** The runtime gains `installReportingSubscriptions` (internal) and `PrincipalReportingSubscriptionSupport.onApplied`. Its `capabilities` reflects a section installed later.
  - **Service.** `service.subscriptionWiring` exposes the resolved wiring to compositions.
  - **`@adcp/reporting-storage`.** The production service accepts the managed block.

- 1e7a5c3: Reporting subscriptions (experimental `media_buy.reporting_subscriptions`, AdCP 3.3): names frozen before beta.3. Every old name stays as a deprecated alias for one beta.
  - `PrincipalRef { tenantId, principalId }` (package root, `@adcp/sdk/server`, `/reporting/advanced`, `/reporting/ledger`) is the one principal identity type. `PrincipalStoreScope` and `ReportingLedgerSubscriptionPrincipalV1` are deprecated aliases.
  - "Owed" is the one word for what a seller must deliver (`@adcp/sdk/reporting/advanced`):
    - `expectedSubscriptionPeriods` → `owedSubscriptionPeriodsV1`, which also gains the `V1` suffix the module's other low-level symbols carry;
    - `groupExpectedSubscriptionPeriodsV1` → `groupOwedSubscriptionPeriodsV1`;
    - `ExpectedSubscriptionPeriodV1`, `ExpectedSubscriptionObligationV1` and `ExpectedSubscriptionPeriodsInputV1` → `OwedSubscriptionPeriodV1`, `OwedSubscriptionObligationV1` and `OwedSubscriptionPeriodsInputV1`;
    - `subscriptionExpectedReportingPeriodsV1` → `toExpectedReportingPeriodsV1`, which keeps "expected" because it feeds the consumer's `ExpectedReportingPeriod`.
  - The principal runtime's `recordReportingSubscriptionCoverage` → `recordSubscriptionReadback`, because it writes readback lists, not `subscription_coverage`. The engine's `listPrincipals` → `listSubscriptionPrincipals`, which matches the service hook it feeds.
  - `createReliableReportingService({ subscriptions })` and `createPostgresReliableReportingProductionService({ subscriptions })` replace `reportingSubscriptions`, which stays as a deprecated alias. Passing both is a `PlatformConfigError`.

- f8368e7: Reporting storage facade (experimental, AdCP 3.3): one storage decision covers the reporting ledger, `sync_principal` principal records, the reporting-subscription engine state and the buyer consumer's checkpoints and leases.
  - **`@adcp/sdk/storage`** (new subpath): `memoryStorage()` returns a process-local `ReportingStorage` (ledger, `principals`, `subscriptions`, `consumer`, `checkSchema()`, `close()`). It is refused outside `NODE_ENV=test|development` with `REPORTING_STORAGE_NOT_DURABLE`. Also exports `developmentEnvironment`, `requireDurable`, `isReportingStorage` and `DEVELOPMENT_ENVIRONMENTS`.
  - **`postgresStorage({ pool })`** in `@adcp/reporting-storage`: the durable storage over one pool. Its `checkSchema()` refuses a schema that is behind with `REPORTING_SCHEMA_BEHIND`, naming the pending versions and the command to run.
  - **Versioned migrations** in `@adcp/reporting-storage`: `migrations()`, `migrate(pool)`, `migrationStatus`, `pendingMigrations` and the `npx adcp-reporting-storage migrate [--status | --dry-run]` command. Versions are recorded in `adcp_schema_migrations`, the table the Python SDK uses. A schema set up by hand from the old constants migrates cleanly. `REPORTING_LEDGER_MIGRATION`, `REPORTING_MANAGED_DELIVERY_MIGRATION` and the other constants the migrations cover are deprecated re-exports for one beta.
  - **`createReliableReportingService({ storage })`** takes the storage instead of `store`, and passing both is refused. The first cycle runs `checkSchema()`. With the managed `subscriptions` block, engine state defaults to `storage.subscriptions`. `subscriptions.principals` is now optional: pass `subscriptions.principal` (the principal runtime's options) and the service builds the runtime over `storage.principals`, exposed as `service.principals`. `createPostgresReliableReportingProductionService({ storage })` accepts the same storage instead of `db`, and `createReliableReportingConsumerV1({ storage })` uses `storage.consumer` as its persistence.
  - **Durability is intrinsic.** `AdcpStateStore` declares `durability` (`InMemoryStateStore` is process-local, `PostgresStateStore` is durable). The `durability` option of `createPrincipalStateStore` and `createReportingSubscriptionEngineStateStoreV1` is deprecated: a value that agrees with the store is ignored, and one that contradicts it is refused.

- a74b552: The reporting ledger now holds subscription obligations for AdCP 3.3 principal-level reporting subscriptions (experimental `media_buy.reporting_subscriptions`, #3504).
  - `producer.planSubscriptionObligations({ account_id, principal, subscriptionId, configurations, obligations, owedThrough })` writes one subscription's frozen owed set into the ledger.
    - It installs one generation per (account, owning principal, subscription_id, subscription_version, resolved offering). The generation's `delivery_config_id` is the `subscription_id` and its `delivery_config_version` is the `subscription_version`. A changed generation throws `ReportingConfigurationImmutableError`.
    - Each obligation carries its own period, `media_buy_ids` frozen at its `scope_resolved_at` (the period end) and constituents. Its `periodOrdinal` is the period start in whole seconds. Periods are never grid-filled.
    - It then advances the mutable `owedSet.through` horizon on every generation the subscription owns on the account.
  - Subscription generations carry an immutable `subscription` block (`tenantId`, `principalId`, `subscriptionId`, `offeringId`, `ownership: 'owed_set'`) and a mutable `owedSet`. Account generations keep exactly their previous ids and fingerprints.
  - Completeness of an owed-set generation is its `owedSet.through` horizon, not ordinal counting. A gap is a period that is not owed, so it never raises a continuity error. A scope whose end is past the horizon reports `scope_closed: false` and keeps `coverage_complete: true`.
  - Caller isolation: `get_reporting_status`, `get_media_buy_delivery` and `sync_reporting_status` take `resolveSubscriptionPrincipal`. A caller sees account generations plus only its own subscription generations and obligations, and nothing of another principal's. Without it no subscription generation is visible. Snapshot queries carry `subscription_principal`.
  - Subscription obligations emit `offering_id` to callers served AdCP 3.3. `sync_reporting_status` accepts a status without `reporting_obligation_id` against a subscription generation only when it names an existing owed obligation.
  - `ReportingLedgerStore` gains optional `recordOwedSetProgress` and `findObligationByOrdinal` methods. A store must implement `recordOwedSetProgress` to hold subscription generations.
  - `@adcp/reporting-storage`: `REPORTING_LEDGER_MIGRATION` adds `adcp_reporting_configurations.subscription_key` (empty for account generations). It replaces the three-column generation constraint with a unique index on `(account_id, delivery_config_id, delivery_config_version, subscription_key)`. The migration is additive and idempotent, and existing rows keep their uniqueness. `PostgresReportingLedgerStore` implements the new methods and applies `subscription_principal` to every snapshot.

- 331d732: Owner-scoped receipts and statuses, and grant-aware coverage, for AdCP 3.3 reporting subscriptions (experimental `media_buy.reporting_subscriptions`, #3504).
  - **Owner-only receipts and statuses.** A subscription obligation accepts `sync_reporting_receipts` and `sync_reporting_status` only from its owning principal. Account obligations stay open to every consumer of the account. `reportingSubscriptionReceiptAdmissibleV1` is the single rule.
    - `createSyncReportingReceiptsHandler` takes `{ resolveSubscriptionPrincipal }` and passes an `admission` to stores that declare `receiptAdmission`.
    - `PostgresReportingManagedDeliveryStore` enforces it, and a refused receipt reads exactly like an unknown reference.
    - The production service wires it from `reportingSubscriptions.resolvePrincipal`.
  - **No post-revocation window.** This follows the owner's decision, ahead of the 3.3.0-beta.3 spec text; beta.2 still describes the old window. Once authority for an account ends, every task treats the account as unknown, receipts and statuses included. A seller that wants a buyer to finish reconciling keeps a reduced grant instead, for example `allowed_tasks` limited to `get_reporting_status`, `sync_reporting_receipts` and `sync_reporting_status`.
  - **Coverage follows the grant.** `ReportingSubscriptionAccountFactV1.allowed_tasks` carries the grant's `authorization.allowed_tasks`. The engine covers an account only while that list includes `get_reporting_status`; `reportingSubscriptionCoverageGrantedV1` holds the rule, and a grant with no task restriction counts as all tasks. Dropping `get_reporting_status` from the grant is a loss of authority for coverage at that instant, with an `accounts_unauthorized` entry. The same applies to an `authorizationChanged` push.
  - **Subscriptions off.** Nothing changes.

### Patch Changes

- e1b1fd3: Reporting subscriptions docs (AdCP 3.3, experimental):
  - A README section.
  - The seller and buyer guides (`docs/guides/REPORTING-SUBSCRIPTIONS-SELLER.md`, `REPORTING-SUBSCRIPTIONS-BUYER.md`), with titles and sections matching the Python SDK.
  - A `reporting-subscriptions` skill with do/don't anti-patterns.
  - The reporting guides and the `@adcp/reporting-storage` README now show `postgresStorage({ pool })` and `npx adcp-reporting-storage migrate` instead of the migration constants.

  The generated `Agent` / `AgentCollection` `syncPrincipal` and `ADCPMultiAgentClient.syncPrincipal` TSDoc now start "Replaces each submitted section. To add a reporting subscription, use `client.reporting.subscribe`."

- Updated dependencies [aa6f26c]
- Updated dependencies [6fef3b8]
- Updated dependencies [ff77a2d]
- Updated dependencies [eeeb370]
- Updated dependencies [5e35609]
- Updated dependencies [9d917bc]
- Updated dependencies [3dcbf64]
- Updated dependencies [ff2feb6]
- Updated dependencies [201e6dc]
- Updated dependencies [d942a1f]
- Updated dependencies [989e83b]
- Updated dependencies [e1b1fd3]
- Updated dependencies [edff7a7]
- Updated dependencies [8997e1d]
- Updated dependencies [ebb6cc7]
- Updated dependencies [18a1c0e]
- Updated dependencies [1e7a5c3]
- Updated dependencies [ed8ed37]
- Updated dependencies [f8368e7]
- Updated dependencies [3428a00]
- Updated dependencies [209ded8]
- Updated dependencies [a74b552]
- Updated dependencies [331d732]
- Updated dependencies [b6d741d]
- Updated dependencies [4084b81]
- Updated dependencies [00b957a]
  - @adcp/sdk@17.0.0-beta.11

## 0.3.0-beta.1

### Minor Changes

- 14a83dd: Support trusted-host reporting history before a configuration was installed (#3453). Pass `historyStart` in the service install context (or producer install options), and call `extendConfigurationHistory({ configurationId, historyStart })` to move ownership earlier without a new configuration generation. Source retention, schedule alignment, historical calendar compatibility, and generation overlap are validated. Coverage and consumer status include historical ownership while installedAt, fingerprints and existing publications stay unchanged.

  Live planning and execution take priority over history. `maxHistorySlicesPerSource` defaults to 10 claims per source offering per worker pass; `maxHistoryObligationsPerSource` optionally bounds history planning. Zero pauses either history operation. Budgets are local to each pass; hosts and adapters still coordinate shared upstream quotas. Backfill retries have a durable private recovery window from the first execution attempt without changing public period-based deadlines.

  Migration: upgrade the SDK and storage package together and reapply `REPORTING_LEDGER_MIGRATION` before starting the new workers. It adds the nullable `adcp_reporting_configurations.history_start` audit column and live-priority claim indexes idempotently; existing configurations keep their original ownership. Do not grant or extend history until all workers are upgraded. Custom stores opting into history must persist the history boundary and ordinal, implement atomic monotonic extension and generation-overlap checks at both install and extension, and honor live-first claims and `excludeHistoryOfferingIds`. See the reporting ledger guide for the API and pacing contract.

### Patch Changes

- b4682cb: Address SDK 17 adoption feedback (#3460): preserve the media-buy lifecycle for 3.0 buyers; include collection/proposal account notification types; validate account-change drains at the negotiated release; retain compatible legacy format pairings when a sibling option cannot be mapped; expose shared AssetVariant and targeting key arrays; generate exclusive daypart clock forms and nonempty Zod output types; and shorten unavailable-version diagnostics.

  Document all added union/enum members, vendor-metric planning behavior, and pnpm peer convergence in `docs/migration-16-to-17.md`. Release reporting-storage alongside this SDK beta, with `@adcp/reporting-storage@0.3.0-beta.1` requiring SDK `^17.0.0-beta.2`. Install both beta tags together with `--save-exact`; stable storage 0.2.0 continues to require SDK 16. No storage migrations change in this fix.

  Zod validation now enforces protocol-authored `minItems` throughout, including render-guidance positions, and preserves nonempty array output types as `[T, ...T[]]`. Empty arrays previously accepted contrary to the schema now fail validation.

- Updated dependencies [7700d50]
- Updated dependencies [ca0bf28]
- Updated dependencies [64d7970]
- Updated dependencies [7dd3b86]
- Updated dependencies [dc54bf8]
- Updated dependencies [64d7970]
- Updated dependencies [21fed85]
- Updated dependencies [b6538e5]
- Updated dependencies [f49c85c]
- Updated dependencies [b4682cb]
- Updated dependencies [5c16f99]
- Updated dependencies [dad64c2]
- Updated dependencies [9f9da45]
- Updated dependencies [14a83dd]
- Updated dependencies [b4682cb]
- Updated dependencies [b4682cb]
- Updated dependencies [bd09edd]
  - @adcp/sdk@17.0.0-beta.2

## 0.2.1-beta.0

### Patch Changes

- Updated dependencies [505ddc9]
- Updated dependencies [8a04f48]
- Updated dependencies [8a04f48]
  - @adcp/sdk@17.0.0-beta.0

## 0.2.0

### Minor Changes

- eaaa07f: Discover and cache the BigQuery dataset location on the first warehouse sink run when `location` is omitted. Use it for load submissions and replay job lookups so regional datasets work without an explicit location. Metadata failures stop the run before warehouse work and identify the required permission and explicit `location` option. Explicit locations continue to skip metadata access.

  Migration: sinks that omit `location`, including US/EU datasets, now need `bigquery.datasets.get` and a client wrapper exposing `dataset.getMetadata()`. Set `location` explicitly to skip that requirement. Empty location strings are rejected; omit the option to discover it. The `ADCP_BIGQUERY_SINK_LOCATION_UNSET` warning is replaced by discovery and actionable failures. No database migration is required.

### Patch Changes

- Updated dependencies [eaaa07f]
- Updated dependencies [47934c6]
- Updated dependencies [5a0a03f]
- Updated dependencies [a31d162]
- Updated dependencies [e678796]
- Updated dependencies [ba711f1]
- Updated dependencies [acddab4]
- Updated dependencies [4f5d366]
- Updated dependencies [7dca440]
- Updated dependencies [7dca440]
- Updated dependencies [7d272f9]
- Updated dependencies [6c281d9]
- Updated dependencies [a008b4e]
- Updated dependencies [7f7de7c]
- Updated dependencies [3d53212]
- Updated dependencies [1dcd427]
- Updated dependencies [7b181ff]
- Updated dependencies [8c97223]
- Updated dependencies [80cec20]
  - @adcp/sdk@16.5.0

## 0.1.0

### Minor Changes

- 4a79162: Reliable Reporting: the account change feed now orders by `(xid, seq)` behind `xid < pg_snapshot_xmin(pg_current_snapshot())`, as the deployment-wide feed already did (#3283). The feed no longer depends on the account lock to keep `seq` in commit order, and the in-flight truncation guard from #3228 is gone. A change with a lower `seq` and a higher `xid` that commits late is returned on a later page, after the cursor, instead of being skipped. This is an `@experimental` surface, so the break ships as a minor.

  **Migration note.**
  - Re-apply `REPORTING_LEDGER_CHANGES_MIGRATION` before starting the new binary. It is idempotent. It adds `pruned_through_xid` and `pruned_through_xid_seq` to `adcp_reporting_change_account_horizon`, replaces the `adcp_reporting_feed_consumers` check constraint (an account consumer may now carry an `xid`, and a pre-upgrade account row keeps a NULL one), creates the `adcp_reporting_changes_account_xid (account_id, xid, seq)` index, and takes an advisory lock so concurrent appliers cannot race. The old `adcp_reporting_changes_account (account_id, seq)` index is left in place; drop it once no older host runs.
  - On a large changes table, create the index first with `CREATE INDEX CONCURRENTLY IF NOT EXISTS adcp_reporting_changes_account_xid ON adcp_reporting_changes (account_id, xid, seq)`; a plain `CREATE INDEX` in the migration blocks appends while it builds.
  - Stop the older hosts' change-feed maintenance (`pruneChanges`, `retireExpiredPeriods`, compaction) before the new binary reads an account feed. The older code holds an account consumer's changes by `seq` alone and records only `pruned_through_seq`, so it could prune a change a new-format cursor has not read without advancing the horizon the new reader checks. Rolling back after a consumer saved a new-format account cursor is not supported: the older SDK rejects it, so reset those consumers.
  - Account cursors now carry `xid` (`{ v, account, seq, xid }`). Consumers store the cursor string opaquely and need no change.
  - An account cursor saved before the upgrade (`seq` only) is accepted. `changesAfter` maps it to `(xid, seq)` with `xid` the smaller of the oldest `xid` among the account's changes after that `seq` and the reading snapshot's `xmin`. Every later change has an `xid` at or above both, so none is skipped. Changes the consumer already read can be returned again (those with a lower `seq` and a higher `xid`, and, if a long transaction was open at that moment, every change committed since it began), so consumers must treat redelivery as normal. The returned cursor is in the new format. A legacy cursor fails closed with `CURSOR_EXPIRED` (resynchronize from `listCurrentRevisions`) if any change with a higher `seq` was pruned. A consumer registration saved before the upgrade holds retention by `seq` until its next `saveFeedConsumerCursor`.
  - `pruneChanges` (which now selects victims in `(xid, seq)` order), `retireExpiredPeriods` and snapshot compaction now hold a change for an account consumer until the consumer has passed it in `(xid, seq)` order. BigQuery sinks need no change: their saved account cursor is upgraded on the next batch.
  - Any older open transaction on the cluster now holds the account feed back, as it already held the deployment feed. An empty page means caught up or held back.

- 01cd708: Initial release of `@adcp/reporting-storage`: the Reliable Reporting storage implementations, split out of `@adcp/sdk` (adcp-client#3286) so they release on their own version line.

  It holds `PostgresReportingLedgerStore` and its migrations, row storage (PostgreSQL and object kinds, the provider contract, the conformance suite and the filesystem provider), object writes, the host change feed and ledger maintenance (`@adcp/reporting-storage`); the managed-delivery runtime, store and adapter router (`/managed`); notification activity (`/notifications`); `createPostgresReliableReportingProductionService` (`/service`); the GCS, S3 and Azure providers (`/gcs`, `/s3`, `/azure`); and the BigQuery warehouse sink (`/bigquery`). `reportingLedgerMaintenance` builds the `maintenance` option of `createReliableReportingService` for a PostgreSQL ledger.

  `@adcp/sdk` (`^16.0.0-beta.0`) is a peer dependency, so the host holds one copy of the protocol layer. `@aws-sdk/client-s3`, `@azure/storage-blob` and `@google-cloud/storage` are optional peers. The package ships CommonJS and ESM builds with declarations for both.

  The package starts at `0.0.0` so this changeset sets its first version: under pre-release mode it publishes as `0.1.0-beta.0` on the `beta` dist-tag. It is pre-1.0 on purpose: every export is `@experimental`, breaking changes ship in minor releases with a migration note, and the first stable release is `1.0.0` once the surface has run at a production adopter (`docs/guides/REPORTING-STABILITY.md`). Pin it with `~`.

  Moving from `@adcp/sdk/reporting/*`? See `docs/migration-reporting-storage-package.md` for the import mapping.

- 062bfd0: Reliable Reporting: add an opt-in listing collector for row objects the write-intent sweep cannot see (#3284). It covers an upload whose `PUT` succeeded before the intent recorded it, intents for a binding no running host configures, and intents lost to a database restore.
  - `PostgresReportingLedgerStore.collectOrphanedRowObjects` lists each configured object binding under `{prefix}/{namespace_key}/` and deletes an object only when its key is a `.jsonl` or `.jsonl.gz` row object under that prefix, it is older than `minAgeSeconds` (default 7 days, minimum 1 day), no row set that is not yet `pruned` has a chunk at the key and no write intent lists it, and, under the per-object advisory lock and exact-version reference check that every other delete takes (`deleteUnreferencedObjects`), nothing live references that version. `readOnly` bindings are skipped unless `includeReadOnly`; `dryRun` reports `candidates` and deletes nothing; `limit` bounds objects examined per binding per pass and `cursors` resume the listing.
  - Enable it in the scheduler with `orphanCollection: { enabled: true, acknowledgeExclusiveNamespace: true, ... }` on the production service, or `reportingLedgerMaintenance({ orphanCollection })` as the `maintenance` option of the Core-only service. Deleting requires `acknowledgeExclusiveNamespace: true` (a dry run does not). `intervalSeconds` (default one day) spaces full listings; a listing that does not finish within `limit` continues on the next pass. The task is named `orphan object collection`, reports listed, referenced, too young, foreign, deleted and failed counts, and warns about failed bindings and bindings whose provider cannot list. Its position (`orphanState`) is kept in the process, so a restart begins a new listing. `ReportingLedgerMaintenanceTaskNameV1` and the task result union gain `'orphan object collection'`, so an exhaustive `switch` over task names stops compiling until it handles it.
  - References are checked under every binding, because two bindings can share a bucket and prefix. Entries a provider returns that are not row-object keys under the owned prefix, or have no strict RFC 3339 write time, are never touched. A listing that fails on the first page of a resumed cursor restarts from the beginning instead of wedging, and a provider that repeats a page token or returns more than a page is failed rather than looped on.
  - `ReportingRowObjectProviderV1` gains an optional `list({ prefix, pageToken, pageSize })` returning each stored version under a prefix with its native version, size and write time. The filesystem, GCS, S3 and Azure Blob providers implement it (on versioned stores it lists noncurrent versions too and never delete markers), and `runReportingRowObjectProviderConformanceV1` checks it when present and then reports a `list` entry in its result. A custom provider without `list` keeps working; its binding is reported as unsupported by the collector.
  - Migration note: the conformance result gains a `list` entry for providers that implement `list`, so code that compares the whole array must expect it. Enable the collector only on the ledger database that owns the namespace; a clone or restore of that database pointed at the same bucket shares its namespace key and would delete the objects of row sets the original wrote after the copy. Start with `dryRun: true`. See `docs/guides/REPORTING-OPERATIONS.md`.

### Patch Changes

- Updated dependencies [9be4bc0]
- Updated dependencies [b6e98e2]
- Updated dependencies [e8e2b32]
- Updated dependencies [5b1d06c]
- Updated dependencies [67c6f1e]
- Updated dependencies [5282446]
- Updated dependencies [eb763e2]
- Updated dependencies [6485148]
- Updated dependencies [af1cda5]
- Updated dependencies [7c7f730]
- Updated dependencies [44305aa]
- Updated dependencies [01c2522]
- Updated dependencies [613aa77]
- Updated dependencies [01c2522]
- Updated dependencies [1159cd0]
- Updated dependencies [6152eeb]
- Updated dependencies [d450b7d]
- Updated dependencies [22fe878]
- Updated dependencies [f8bd48c]
- Updated dependencies [61360e4]
- Updated dependencies [ed6eefd]
- Updated dependencies [6f491ef]
- Updated dependencies [b7d1156]
- Updated dependencies [8946228]
- Updated dependencies [6129906]
- Updated dependencies [2a0fa78]
- Updated dependencies [b928628]
- Updated dependencies [2a0fa78]
- Updated dependencies [6326b54]
- Updated dependencies [7599c4d]
- Updated dependencies [90efe10]
- Updated dependencies [656022f]
- Updated dependencies [8cb06d2]
- Updated dependencies [75a6943]
- Updated dependencies [217d113]
- Updated dependencies [bb3ed66]
- Updated dependencies [55feb1c]
- Updated dependencies [11f3913]
- Updated dependencies [9a23e5b]
- Updated dependencies [1ecb660]
- Updated dependencies [d6fe8b1]
- Updated dependencies [bdaf068]
- Updated dependencies [a2b62ac]
- Updated dependencies [18ad969]
- Updated dependencies [cfa5173]
- Updated dependencies [10fac80]
- Updated dependencies [ba8151d]
- Updated dependencies [d24f791]
- Updated dependencies [cf9803b]
- Updated dependencies [61360e4]
- Updated dependencies [12f2660]
- Updated dependencies [5a7d2b4]
- Updated dependencies [891ed2d]
- Updated dependencies [aba77ed]
- Updated dependencies [01cd708]
- Updated dependencies [5b1d06c]
- Updated dependencies [28ced9e]
- Updated dependencies [dfc9c4b]
- Updated dependencies [daf93e7]
- Updated dependencies [83741da]
- Updated dependencies [cf9803b]
- Updated dependencies [32f89ff]
- Updated dependencies [e4eb640]
- Updated dependencies [7caa852]
- Updated dependencies [017160c]
  - @adcp/sdk@16.0.0

## 0.1.0-beta.0

### Minor Changes

- 4a79162: Reliable Reporting: the account change feed now orders by `(xid, seq)` behind `xid < pg_snapshot_xmin(pg_current_snapshot())`, as the deployment-wide feed already did (#3283). The feed no longer depends on the account lock to keep `seq` in commit order, and the in-flight truncation guard from #3228 is gone. A change with a lower `seq` and a higher `xid` that commits late is returned on a later page, after the cursor, instead of being skipped. This is an `@experimental` surface, so the break ships as a minor.

  **Migration note.**
  - Re-apply `REPORTING_LEDGER_CHANGES_MIGRATION` before starting the new binary. It is idempotent. It adds `pruned_through_xid` and `pruned_through_xid_seq` to `adcp_reporting_change_account_horizon`, replaces the `adcp_reporting_feed_consumers` check constraint (an account consumer may now carry an `xid`, and a pre-upgrade account row keeps a NULL one), creates the `adcp_reporting_changes_account_xid (account_id, xid, seq)` index, and takes an advisory lock so concurrent appliers cannot race. The old `adcp_reporting_changes_account (account_id, seq)` index is left in place; drop it once no older host runs.
  - On a large changes table, create the index first with `CREATE INDEX CONCURRENTLY IF NOT EXISTS adcp_reporting_changes_account_xid ON adcp_reporting_changes (account_id, xid, seq)`; a plain `CREATE INDEX` in the migration blocks appends while it builds.
  - Stop the older hosts' change-feed maintenance (`pruneChanges`, `retireExpiredPeriods`, compaction) before the new binary reads an account feed. The older code holds an account consumer's changes by `seq` alone and records only `pruned_through_seq`, so it could prune a change a new-format cursor has not read without advancing the horizon the new reader checks. Rolling back after a consumer saved a new-format account cursor is not supported: the older SDK rejects it, so reset those consumers.
  - Account cursors now carry `xid` (`{ v, account, seq, xid }`). Consumers store the cursor string opaquely and need no change.
  - An account cursor saved before the upgrade (`seq` only) is accepted. `changesAfter` maps it to `(xid, seq)` with `xid` the smaller of the oldest `xid` among the account's changes after that `seq` and the reading snapshot's `xmin`. Every later change has an `xid` at or above both, so none is skipped. Changes the consumer already read can be returned again (those with a lower `seq` and a higher `xid`, and, if a long transaction was open at that moment, every change committed since it began), so consumers must treat redelivery as normal. The returned cursor is in the new format. A legacy cursor fails closed with `CURSOR_EXPIRED` (resynchronize from `listCurrentRevisions`) if any change with a higher `seq` was pruned. A consumer registration saved before the upgrade holds retention by `seq` until its next `saveFeedConsumerCursor`.
  - `pruneChanges` (which now selects victims in `(xid, seq)` order), `retireExpiredPeriods` and snapshot compaction now hold a change for an account consumer until the consumer has passed it in `(xid, seq)` order. BigQuery sinks need no change: their saved account cursor is upgraded on the next batch.
  - Any older open transaction on the cluster now holds the account feed back, as it already held the deployment feed. An empty page means caught up or held back.

- 01cd708: Initial release of `@adcp/reporting-storage`: the Reliable Reporting storage implementations, split out of `@adcp/sdk` (adcp-client#3286) so they release on their own version line.

  It holds `PostgresReportingLedgerStore` and its migrations, row storage (PostgreSQL and object kinds, the provider contract, the conformance suite and the filesystem provider), object writes, the host change feed and ledger maintenance (`@adcp/reporting-storage`); the managed-delivery runtime, store and adapter router (`/managed`); notification activity (`/notifications`); `createPostgresReliableReportingProductionService` (`/service`); the GCS, S3 and Azure providers (`/gcs`, `/s3`, `/azure`); and the BigQuery warehouse sink (`/bigquery`). `reportingLedgerMaintenance` builds the `maintenance` option of `createReliableReportingService` for a PostgreSQL ledger.

  `@adcp/sdk` (`^16.0.0-beta.0`) is a peer dependency, so the host holds one copy of the protocol layer. `@aws-sdk/client-s3`, `@azure/storage-blob` and `@google-cloud/storage` are optional peers. The package ships CommonJS and ESM builds with declarations for both.

  The package starts at `0.0.0` so this changeset sets its first version: under pre-release mode it publishes as `0.1.0-beta.0` on the `beta` dist-tag. It is pre-1.0 on purpose: every export is `@experimental`, breaking changes ship in minor releases with a migration note, and the first stable release is `1.0.0` once the surface has run at a production adopter (`docs/guides/REPORTING-STABILITY.md`). Pin it with `~`.

  Moving from `@adcp/sdk/reporting/*`? See `docs/migration-reporting-storage-package.md` for the import mapping.

- 062bfd0: Reliable Reporting: add an opt-in listing collector for row objects the write-intent sweep cannot see (#3284). It covers an upload whose `PUT` succeeded before the intent recorded it, intents for a binding no running host configures, and intents lost to a database restore.
  - `PostgresReportingLedgerStore.collectOrphanedRowObjects` lists each configured object binding under `{prefix}/{namespace_key}/` and deletes an object only when its key is a `.jsonl` or `.jsonl.gz` row object under that prefix, it is older than `minAgeSeconds` (default 7 days, minimum 1 day), no row set that is not yet `pruned` has a chunk at the key and no write intent lists it, and, under the per-object advisory lock and exact-version reference check that every other delete takes (`deleteUnreferencedObjects`), nothing live references that version. `readOnly` bindings are skipped unless `includeReadOnly`; `dryRun` reports `candidates` and deletes nothing; `limit` bounds objects examined per binding per pass and `cursors` resume the listing.
  - Enable it in the scheduler with `orphanCollection: { enabled: true, acknowledgeExclusiveNamespace: true, ... }` on the production service, or `reportingLedgerMaintenance({ orphanCollection })` as the `maintenance` option of the Core-only service. Deleting requires `acknowledgeExclusiveNamespace: true` (a dry run does not). `intervalSeconds` (default one day) spaces full listings; a listing that does not finish within `limit` continues on the next pass. The task is named `orphan object collection`, reports listed, referenced, too young, foreign, deleted and failed counts, and warns about failed bindings and bindings whose provider cannot list. Its position (`orphanState`) is kept in the process, so a restart begins a new listing. `ReportingLedgerMaintenanceTaskNameV1` and the task result union gain `'orphan object collection'`, so an exhaustive `switch` over task names stops compiling until it handles it.
  - References are checked under every binding, because two bindings can share a bucket and prefix. Entries a provider returns that are not row-object keys under the owned prefix, or have no strict RFC 3339 write time, are never touched. A listing that fails on the first page of a resumed cursor restarts from the beginning instead of wedging, and a provider that repeats a page token or returns more than a page is failed rather than looped on.
  - `ReportingRowObjectProviderV1` gains an optional `list({ prefix, pageToken, pageSize })` returning each stored version under a prefix with its native version, size and write time. The filesystem, GCS, S3 and Azure Blob providers implement it (on versioned stores it lists noncurrent versions too and never delete markers), and `runReportingRowObjectProviderConformanceV1` checks it when present and then reports a `list` entry in its result. A custom provider without `list` keeps working; its binding is reported as unsupported by the collector.
  - Migration note: the conformance result gains a `list` entry for providers that implement `list`, so code that compares the whole array must expect it. Enable the collector only on the ledger database that owns the namespace; a clone or restore of that database pointed at the same bucket shares its namespace key and would delete the objects of row sets the original wrote after the copy. Start with `dryRun: true`. See `docs/guides/REPORTING-OPERATIONS.md`.

### Patch Changes

- Updated dependencies [2a0fa78]
- Updated dependencies [2a0fa78]
- Updated dependencies [bdaf068]
- Updated dependencies [891ed2d]
- Updated dependencies [01cd708]
- Updated dependencies [daf93e7]
- Updated dependencies [e4eb640]
  - @adcp/sdk@16.0.0-beta.4
