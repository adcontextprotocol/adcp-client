# @adcp/reporting-storage

Storage for AdCP Reliable Reporting. It holds the implementations that sit behind the protocol layer in
[`@adcp/sdk`](https://www.npmjs.com/package/@adcp/sdk): the PostgreSQL ledger store, revision row storage with GCS, S3
and Azure Blob providers, managed delivery, notification activity, the BigQuery warehouse sink, and the production
composition that wires them together.

This package is **pre-1.0 and every export is `@experimental`**: breaking changes ship in minor releases, announced in
the changelog with a migration note. Pin exact versions during the SDK 17 preview; for stable storage use a patch range such as `~0.2.0`. See the
[stability policy](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md).

## Install

```bash
# SDK 17 preview: install the matching beta train and lock the exact versions.
npm install --save-exact @adcp/sdk@beta @adcp/reporting-storage@beta pg
```

`@adcp/sdk` is a **peer dependency**. Stable storage `0.2.0` pairs with SDK `^16.5.0` (including SDK 16.6).
The next beta pair is storage `0.3.0-beta.1` with SDK `^17.0.0-beta.2`; the earlier
`0.2.1-beta.0` storage release paired with SDK `^17.0.0-beta.0`. See the
[SDK 17 migration guide](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/migration-16-to-17.md#companion-packages)
for the release pairing. The store, its errors and the protocol handlers share types and
symbol-keyed guards, so the host must have exactly one copy of it. Install the pair that was published together: each
release raises the peer floor to the SDK it was built against. The cloud SDKs are optional peers: install only the
ones you use.

| You use                            | Also install                                      |
| ---------------------------------- | ------------------------------------------------- |
| `@adcp/reporting-storage/gcs`      | `@google-cloud/storage` (`^7.22.0 \|\| ^8.2.0`)   |
| `@adcp/reporting-storage/s3`       | `@aws-sdk/client-s3` (`^3.700.0`)                 |
| `@adcp/reporting-storage/azure`    | `@azure/storage-blob` (`^12.23.0`)                |
| `@adcp/reporting-storage/bigquery` | `@google-cloud/bigquery` (you pass the client in) |

## Subpaths

| Import                                  | What it holds                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `@adcp/reporting-storage`               | `postgresStorage`, the versioned migrations, `PostgresReportingLedgerStore`, row storage, object writes, the host change feed, maintenance |
| `@adcp/reporting-storage/managed`       | managed-delivery runtime, `PostgresReportingManagedDeliveryStore`, the adapter contract and router                                         |
| `@adcp/reporting-storage/notifications` | notification activity stores, checkpoints and runtime                                                                                      |
| `@adcp/reporting-storage/service`       | `createPostgresReliableReportingProductionService`                                                                                         |
| `@adcp/reporting-storage/gcs`           | GCS fence, reader, managed-delivery adapter and row-object provider                                                                        |
| `@adcp/reporting-storage/s3`            | S3 row-object provider                                                                                                                     |
| `@adcp/reporting-storage/azure`         | Azure Blob row-object provider                                                                                                             |
| `@adcp/reporting-storage/bigquery`      | BigQuery warehouse sink                                                                                                                    |

The protocol layer stays in `@adcp/sdk`: the `ReportingLedgerStore` interface, the protocol handlers, the producer,
`createReliableReportingService`, row encoding and digests, `@adcp/sdk/reporting/consumer` and `@adcp/sdk/reporting/source`.

## One storage decision: `postgresStorage({ pool })`

`postgresStorage` is the durable half of `@adcp/sdk/storage` (whose `memoryStorage()` is for development). One object
holds the reporting ledger, `sync_principal` principal records, the reporting-subscription engine state (grant journal,
exceptions, frozen owed periods) and the buyer consumer's checkpoints and leases; managed delivery's tables live in the
same schema. Durability is a property of the storage, never a flag.

```ts
import { Pool } from 'pg';
import { postgresStorage } from '@adcp/reporting-storage';
import { createReliableReportingService } from '@adcp/sdk/reporting/service';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const storage = postgresStorage({ pool, acknowledgeIsolatedDatabase: true });
await storage.checkSchema(); // refuses a schema that is behind: REPORTING_SCHEMA_BEHIND
const reporting = createReliableReportingService({ storage /* , adapters, contact, resolvers ... */ });
```

`createPostgresReliableReportingProductionService({ storage })` takes the same object instead of `db`, and
`createReliableReportingConsumerV1({ storage })` uses its `consumer` stores on the buyer side.

## Apply migrations: `npx adcp-reporting-storage migrate`

```bash
npx adcp-reporting-storage migrate --database-url "$DATABASE_URL" [--schema NAME]   # apply pending versions
npx adcp-reporting-storage migrate --status                                         # applied and pending
npx adcp-reporting-storage migrate --dry-run                                        # print the plan
```

The URL defaults to `$ADCP_DATABASE_URL`, then `$DATABASE_URL`; the command needs the `pg` driver. Each version
commits on its own under the reporting schema lock and is recorded in `adcp_schema_migrations` (the table the Python
SDK's `python -m adcp migrate` uses), so concurrent runners serialize. `migrate(pool)`, `migrationStatus(pool)`,
`pendingMigrations(pool)` and `migrations()` are the same operations in code. Startup never changes the schema:
`storage.checkSchema()` names the pending versions and this command.

| Version | Name                                          | Contents (the deprecated constant that holds the same SQL)                                                                 |
| ------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 0001    | `adcp_state`                                  | principal records and reporting-subscription engine state (`ADCP_STATE_MIGRATION` from `@adcp/sdk/server`)                 |
| 0002    | `reporting_ledger`                            | the ledger (`REPORTING_LEDGER_MIGRATION`)                                                                                  |
| 0003    | `reporting_ledger_finality_fence`             | **stopped-worker:** fences pre-SDK-14 writers (`REPORTING_LEDGER_FINALITY_WRITER_FENCE_MIGRATION`)                         |
| 0004    | `reporting_row_storage`                       | row storage, PostgreSQL 13+ (`REPORTING_ROW_STORAGE_MIGRATION`)                                                            |
| 0005    | `reporting_ledger_changes`                    | the host change feed, PostgreSQL 13+ (`REPORTING_LEDGER_CHANGES_MIGRATION`)                                                |
| 0006    | `reporting_managed_delivery`                  | managed delivery (`REPORTING_MANAGED_DELIVERY_MIGRATION`)                                                                  |
| 0007    | `reporting_object_writes`                     | the GCS write fence (`REPORTING_OBJECT_WRITE_MIGRATION`, `REPORTING_OBJECT_WRITE_AUTHORITY_MIGRATION`)                     |
| 0008    | `reporting_consumer`                          | the buyer consumer (`REPORTING_CONSUMER_POSTGRES_MIGRATION` from `@adcp/sdk/reporting/consumer`)                           |
| 0009    | `reporting_orphan_collector_fence`            | the orphan collector's ownership fence (`REPORTING_ORPHAN_FENCE_MIGRATION`); needed before orphan collection can delete    |
| 0010    | `reporting_row_binding_id_bounds`             | `row_binding_id` widened to AdCP's 255-character identifier bound (`REPORTING_ROW_BINDING_ID_BOUND_MIGRATION`)             |
| 0011    | `reporting_row_sets_drop_obligation_fk`       | drops the core-ledger foreign key from shared row sets so other SDKs can write them (inline SQL, no constant)              |
| 0012    | `reporting_issue_events`                      | the issue-event outbox the `issueObserver` reads; additive (`REPORTING_ISSUE_EVENTS_MIGRATION`)                            |
| 0013    | `reporting_revision_slice_history`            | version marker only; creates nothing (`REPORTING_REVISION_SLICE_HISTORY_MIGRATION`)                                        |
| 0014    | `reporting_ledger_snapshot_shards`            | bounded snapshot shards for ledger status reads (`REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION`)                             |
| 0015    | `reporting_consumer_status_snapshot_scope`    | concurrent index for consumer status snapshot reads (`REPORTING_CONSUMER_STATUS_SNAPSHOT_INDEX_MIGRATION`)                 |
| 0016    | `reporting_revision_slice_history_trigger`    | a trigger for 0.4.0 to 0.5.3 workers, only where their table exists (`REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION`) |
| 0017    | `reporting_obligation_tombstone_period_scope` | concurrent index of retired obligations by account and period (`REPORTING_OBLIGATION_TOMBSTONE_PERIOD_INDEX_MIGRATION`)    |
| 0018    | `reporting_configuration_planning_end`        | trusted exclusive configuration planning bounds (`REPORTING_CONFIGURATION_PLANNING_END_MIGRATION`)                         |
| 0019    | `reporting_configuration_projection_fences`   | durable family planning pauses for accepted local projections (`REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION`)       |

A schema set up by applying those constants by hand migrates cleanly: the statements are idempotent, re-run as no-ops,
and the versions are recorded. The constants stay exported as deprecated re-exports for one beta.

The planning-end and atomic local-projection capabilities are absent from storage 0.3.7. They require the paired SDK/storage release built from storage 0.7.0 source and the complete ordered migration path through 0019. For a 0.3.7 schema recorded through 0012, run 0013, 0014, 0015, 0016, 0017, 0018, and 0019 with the versioned migrator; neither 0018 nor 0019 alone upgrades 0.3.7. Migration 0018 adds and validates its constraint in one transaction, so its table locks remain held until that transaction commits. Migration 0019 is additive and has no configuration foreign key, allowing an accepted projection to pause a family before its first reporting configuration exists. Before recording any projection fence, retire every older ordinary planner that does not enforce it; those writers ignore the pause and can still insert new obligations. Apply the concurrent-index and older-worker requirements below before enabling these operations. Startup schema checks refuse a database missing any shipped version.

If you apply the SQL yourself, include `REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION` with the ledger (`store.migrations`
and `service.setup.migrations` list it), and run the concurrent index statements of `0015` and `0017` outside a
transaction. The [upgrade notes](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/migration-reporting-storage-package.md#slice-history-and-older-workers-storage-06-migrations-0013-0016-and-0017)
show how to recover the `0017` index after a failed run.

Do not run 0.4.0 to 0.5.3 against a database that has no `adcp_reporting_revision_slice_history` table, including
as a rollback. See [the slice-history upgrade notes](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/migration-reporting-storage-package.md#slice-history-and-older-workers-storage-06-migrations-0013-0016-and-0017)
before running older workers beside this release.

Two migrations are configured per deployment and stay outside the versioned set: `REPORTING_NOTIFICATION_ACTIVITY_MIGRATION`
(`@adcp/reporting-storage/notifications`, table names are configurable) and `REPORTING_WAREHOUSE_SINK_MIGRATION`
(`@adcp/reporting-storage/bigquery`, after the change feed). `createPostgresReliableReportingProductionService` returns
the notification outbox and activity SQL it needs as `service.setup.migrations`, and `applyMigrations` bridges it into
your runner.

## Which import?

| You want                                                                                  | Import from                       |
| ----------------------------------------------------------------------------------------- | --------------------------------- |
| The Core service (`createReliableReportingService`)                                       | `@adcp/sdk/reporting/service`     |
| The whole seller chain on PostgreSQL (`createPostgresReliableReportingProductionService`) | `@adcp/reporting-storage/service` |
| The protocol handlers, producer and the `ReportingLedgerStore` interface                  | `@adcp/sdk/reporting/ledger`      |
| The PostgreSQL ledger store and the `maintenance` factory                                 | `@adcp/reporting-storage`         |

## Use

```ts
import { Pool } from 'pg';
import { createReliableReportingService } from '@adcp/sdk/reporting/service';
import { postgresStorage, reportingLedgerMaintenance } from '@adcp/reporting-storage';

// After `npx adcp-reporting-storage migrate`:
const pool = new Pool({ connectionString: process.env.REPORTING_LEDGER_URL });
const reporting = createReliableReportingService({
  storage: postgresStorage({ pool, acknowledgeIsolatedDatabase: true }),
  // ...adapters, contact, retention commitments, resolvers
  maintenance: reportingLedgerMaintenance({ retention: { enabled: true } }),
});
```

For the full chain (managed delivery, notifications, one scheduler) use `createPostgresReliableReportingProductionService`
from `@adcp/reporting-storage/service`.

- [Seller reporting ledger](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-LEDGER.md)
- [Production operations](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-OPERATIONS.md)
- [Migrating from `@adcp/sdk/reporting/*`](https://github.com/adcontextprotocol/adcp-client/blob/main/docs/migration-reporting-storage-package.md)

## Caller-owned configuration projection transactions

`PostgresReportingLedgerStore.withCallerConfigurationTransaction(client, request, work)` enlists reporting
configuration lifecycle updates in an already-active caller PostgreSQL transaction. It verifies the transaction
with a savepoint, requires `READ COMMITTED`, then acquires every declared account advisory transaction lock in sorted order followed by every
declared `(account, delivery_config_id)` family lock in sorted order. The callback begins only after all those locks
are held, so caller-owned receipt, version, route and authority rows can be locked afterward without reversing the
reporting lock order. The method never issues `BEGIN`, `COMMIT` or `ROLLBACK`, never releases the client and never
reports that the caller's transaction committed. Operations within one scope are serialized, and overlapping scopes
on the same client are refused.

`recordPlanningProjection` writes a durable family-wide pause for a stable projection ID and returns its deterministic
`fenceRevision`. Each family may name an expected current configuration and may additionally expect a specific cap;
omitting the configuration represents a family before its first installation, while an explicit `null` cap expects
the named configuration to have no cap. A retry must reproduce the entire normalized family set. The caller commits
this fence with its accepted receipt before starting the separate fallible projection transaction.

The later transaction presents `{ accountId, projectionId, fenceRevision }` to `putConfiguration`,
`endConfigurationPlanning` or `tightenConfigurationPlanning`. The first authorized operation rechecks the locked
family authority against the recorded expectation. Pass that scope and authorization to
`reporting.installConfigurationInCallerTransaction(configuration, context, authority, scope, authorization)` for an
ordinary installation. `authority` supplies transaction-bound `resolveSource`, `resolveCurrency` and
`resolveCoverage` callbacks; each must read host authority through the same caller client rather than the service's
startup pool or a shared cache. The SDK invokes them sequentially and awaits each one before starting the next, so a
failure cannot leave another callback using the caller client after rollback. The SDK derives and validates those
trusted facts, calendar identity, installation identity and fingerprint, then applies its immutable generation replay
and version rules through the caller transaction. The caller context excludes history ownership, and the method never
reads or writes the service's bound store. An exact generation replay returns before `putConfiguration`, so it proves
neither the projection fence nor current family ownership; the caller must revalidate its locked receipt, family and
authority before accepting the result.
`completePlanningProjection` removes only that projection after
the caller has applied its route/reporting updates and marked its receipt projected in the same transaction. Its
`removed: true` result proves only that the exact fence was deleted, not that the host updates were applied; the caller
must inspect it and roll back on rejection. The caller must await the completion or attach a fulfillment handler;
catching rejection or attaching finalization to a detached completion does not observe successful deletion. An
unobserved completion operation poisons the scope. A rollback
therefore retains the previously committed pause. Any remaining projection continues to pause the family across
successor installations. Exact existing obligation replay and all debt/revision recovery remain available; only new
ordinary-grid obligation inserts consult these pauses. Owed-set subscription generations remain independent.

## Inactive configuration transaction scope

`PostgresReportingLedgerStore.withConfigurationScope(request, work, validate)` is an optional concrete-store
capability. No SDK service or host calls it automatically. It has no schema migration, lifecycle callback,
obligation planning, financial effect or host-readiness integration. Existing `putConfiguration` and
`listConfigurations` retain their standalone signatures and behavior.

The request declares one account, a nonempty list of distinct delivery configuration IDs, an absolute `Date`
deadline and an optional abort signal. The scope checks out one real PostgreSQL client, takes the existing
account session advisory lock before `BEGIN`, takes sorted configuration-family transaction locks, then locks
the existing configuration rows. Its methods never dispatch through the pool or a public standalone method.
The supplied pool determines the existing schema and role; the scope does not change either.

The work callback receives only these methods:

| Method                    | Result                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `listConfigurations()`    | Complete stored records for the declared account/families, in deterministic order. Historical and subscription records remain readable as data. |
| `putConfiguration(input)` | `{ inserted, record }` for a prepared immutable configuration in that fixed scope.                                                              |

`ConfigurationInsertV1` excludes `historyStart`, `historyStartOrdinal`, `subscription` and `owedSet`.
Their presence is rejected even when explicitly set to `undefined`. There is no scope expansion, nested scope,
raw SQL handle, host callback, history operation, retirement helper, binder or partial owed-plan entry.
The existing non-subscription version-regression rule applies. The caller supplies the semantic fingerprint;
the scope does not recompute calendars or claim that a configuration is ready for host use.

An exact replay must match both primary and generation identity, all persisted identity columns, and the entire
persisted JSON content. Fingerprint equality alone is insufficient. Replay retains the stored `created_at`;
timestamps are read as UTC strings with PostgreSQL microsecond precision. Repeated identical operations coalesce
by primary key in the effect manifest. Different content poisons the transaction.

Work arguments are captured on admission. Returned records and effect manifests are detached and frozen.
Every admitted operation is tracked, including an ignored promise; catching its error does not permit commit.
When work settles, its capabilities expire before admitted operations drain. The mandatory final validator gets
a separate expiring read capability and the complete frozen effect set. Its reads also drain, and the store
compares every effect again after validation. Callback values remain provisional inside the callbacks. Only a
positively acknowledged committed result exposes the callback value, preserving its identity and type, including
class instances and functions. Callback values are not cloned or frozen; records and effect manifests remain
detached and frozen. Unknown and noncommit paths do not expose the callback value.

Callbacks are trusted consumers. Calling a captured standalone store, opening another transaction, performing
network work or publishing external effects inside a callback is unsupported. Hiding the client is not a
JavaScript security boundary. Validation here concerns configurations, not concurrent host authority.

| Settlement                                                        | Result                                                                                                                                                                                        |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Failure before COMMIT                                             | Reject; attempt rollback and safe cleanup within the original deadline. Cleanup failures retain the original cause in an `AggregateError`. No provisional value or automatic retry.           |
| Acknowledged COMMIT and confirmed cleanup                         | `{ outcome: 'committed', value, effects, cleanup: { outcome: 'released' } }`. Account unlock must return `true`.                                                                              |
| Acknowledged COMMIT with failed cleanup                           | A committed result with `cleanup.outcome: 'failed'`, its cause, and `connectionDiscardRequested: true`. This is not a retryable transaction failure or permission for an after-unlock effect. |
| Sent COMMIT without decisive acknowledgement                      | `ReportingConfigurationCommitUnknownError` with frozen complete `effects`, no callback value and no automatic replay. A later rollback cannot prove the COMMIT failed.                        |
| Trustworthy PostgreSQL ROLLBACK command tag in response to COMMIT | Noncommit failure, never a successful commit.                                                                                                                                                 |

The scoped engine checks actual PostgreSQL command-completion results without extending the structural
`ReportingPgPool` contract for standalone callers. An adapter that demonstrably drops this evidence is refused
before the work callback. Evidence lost only after COMMIT is sent still produces an unknown outcome.

The deadline bounds local waits and configures finite PostgreSQL lock/statement timeouts. It is not proof that
an unresponsive server has terminated. When a query remains unsettled, the connection is quarantined and every
capability stays closed. Discard is requested locally and forwarded to `release(error)` only after that issued
query settles, so a connection is never returned healthy while accepted SQL can still use it. An adapter whose
query never settles can retain that quarantined connection indefinitely. A late checkout is discarded without
issuing SQL. Neither deferred discard nor `release(error)` returning confirms server-session termination;
asynchronous discard failure cannot retroactively change a returned outcome. No lifecycle work follows it.

### Complete-effects recovery

Retain the unknown operation's complete manifest, including replayed records. In a fresh invocation with the
same account/families and a fresh actual checkout, use only the read capability to compare every expected primary
and generation identity, indexed column, full JSON value and exact creation timestamp. Require each expected
record exactly once; unrelated additional generations cannot substitute. Recheck the finding through that
invocation's final validator before returning a newly derived recovery value.

All equal proves that the complete attempted immutable effects are present. It does not identify which
transaction committed or recover the original callback value. Partial, changed, missing or unavailable evidence
stays unresolved; all-absent is not permission to replay. An empty effect manifest cannot prove a historical
read-only transaction committed. Process-loss recovery needs the caller's retained complete manifest: there is
no durable outcome table or automatic crash-recovery guarantee.

Unreviewed triggers, cascades or other hidden writes defeat the complete configuration-effect contract and block
adoption. Existing history/progress writers can change later evidence; direct or older writers need separate
cutover and lock-participation proof. Host parent gates, C2/P2/P3 ordering, authority checks, lifecycle timing,
adoption and release remain separate decisions.
