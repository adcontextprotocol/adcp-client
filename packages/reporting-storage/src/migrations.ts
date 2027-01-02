/**
 * Versioned migrations for reporting storage (experimental, AdCP 3.3).
 *
 * Each migration has a four-digit version and a name, is applied in order and is recorded in
 * `adcp_schema_migrations` (the same table the Python SDK's `python -m adcp migrate` uses). A migration's
 * statements are the package's existing idempotent DDL, so each statement lives in exactly one place
 * and a schema that was set up by applying the old migration constants by hand migrates cleanly: the
 * statements re-run as no-ops and the versions are recorded.
 *
 * Run them with `npx adcp-reporting-storage migrate` (`--status` lists what is applied and pending,
 * `--dry-run` prints the plan) or `migrate(pool)`. `postgresStorage({ pool })` refuses to start on a
 * schema that is behind, naming the command and the pending versions.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
import { ADCP_STATE_MIGRATION } from '@adcp/sdk/server';
import { REPORTING_CONSUMER_POSTGRES_MIGRATION } from '@adcp/sdk/reporting/consumer';
import { REPORTING_LEDGER_CHANGES_MIGRATION } from './change-feed';
import { REPORTING_ISSUE_EVENTS_MIGRATION } from './issue-events';
import { REPORTING_OBJECT_WRITE_AUTHORITY_MIGRATION, REPORTING_OBJECT_WRITE_MIGRATION } from './object-writes';
import {
  REPORTING_CONSUMER_STATUS_SNAPSHOT_INDEX_MIGRATION,
  REPORTING_CONFIGURATION_PLANNING_END_MIGRATION,
  REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION,
  REPORTING_LEDGER_FINALITY_WRITER_FENCE_MIGRATION,
  REPORTING_LEDGER_MIGRATION,
  REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION,
  REPORTING_OBLIGATION_TOMBSTONE_PERIOD_INDEX_MIGRATION,
  REPORTING_REVISION_SLICE_HISTORY_MIGRATION,
  REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION,
  type ReportingPgPool,
} from './postgres';
import {
  REPORTING_ORPHAN_FENCE_MIGRATION,
  REPORTING_ROW_BINDING_ID_BOUND_MIGRATION,
  REPORTING_ROW_STORAGE_MIGRATION,
} from './row-storage-migration';
import { REPORTING_MANAGED_DELIVERY_MIGRATION } from './managed/postgres';

/**
 * The command that applies pending migrations.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export const MIGRATE_COMMAND = 'npx adcp-reporting-storage migrate';

/**
 * One versioned migration.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface Migration {
  /** Four digits, applied in ascending order. */
  readonly version: string;
  readonly name: string;
  readonly description: string;
  /**
   * An upgrade that workers of earlier releases cannot run beside: stop every reporting worker first.
   * Shown by `migrate --status` and in `REPORTING_SCHEMA_BEHIND`.
   */
  readonly stoppedWorker: boolean;
  readonly concurrentIndexes?: readonly {
    name: string;
    table: string;
    columns: readonly string[];
    statement: string;
  }[];
  /** The SQL this migration runs, in order. */
  statements(): readonly string[];
}

/**
 * A shipped migration and whether, and when, it was applied.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface MigrationStatus {
  readonly migration: Migration;
  /** `null` while pending. */
  readonly appliedAt: Date | null;
  readonly pending: boolean;
}

function migration(
  version: string,
  name: string,
  description: string,
  sql: readonly string[],
  stoppedWorker = false
): Migration {
  return Object.freeze({ version, name, description, stoppedWorker, statements: () => [...sql] });
}

function concurrentIndexMigration(
  version: string,
  name: string,
  description: string,
  indexes: readonly { name: string; table: string; columns: readonly string[]; statement: string }[]
): Migration {
  return Object.freeze({
    version,
    name,
    description,
    stoppedWorker: false,
    concurrentIndexes: indexes,
    statements: () => indexes.map(index => index.statement),
  });
}

const MIGRATIONS: readonly Migration[] = Object.freeze([
  migration(
    '0001',
    'adcp_state',
    'The SDK state table: sync_principal principal records and reporting-subscription engine state (grant journal, exceptions, frozen owed periods). Online-safe.',
    [ADCP_STATE_MIGRATION]
  ),
  migration(
    '0002',
    'reporting_ledger',
    'The Reliable Reporting ledger: configurations, obligations, revisions, adjustments, statuses, transitions and snapshots. Online-safe.',
    [REPORTING_LEDGER_MIGRATION]
  ),
  migration(
    '0003',
    'reporting_ledger_finality_fence',
    'Fences pre-SDK-14 writers out of the transition log. Stop every reporting worker older than SDK 14 first.',
    [REPORTING_LEDGER_FINALITY_WRITER_FENCE_MIGRATION],
    true
  ),
  migration(
    '0004',
    'reporting_row_storage',
    'Verified chunked row storage for revision and adjustment rows (PostgreSQL 13+). Additive; used when rowStorage is on.',
    [REPORTING_ROW_STORAGE_MIGRATION]
  ),
  migration(
    '0005',
    'reporting_ledger_changes',
    'The host change feed (PostgreSQL 13+). Additive; written when changeFeed is on.',
    [REPORTING_LEDGER_CHANGES_MIGRATION]
  ),
  migration(
    '0006',
    'reporting_managed_delivery',
    'Managed delivery: destination authorizations, bindings, materializations and receipts. Online-safe.',
    [REPORTING_MANAGED_DELIVERY_MIGRATION]
  ),
  migration('0007', 'reporting_object_writes', 'Managed object-write bindings, plans and authority. Additive.', [
    REPORTING_OBJECT_WRITE_MIGRATION,
    REPORTING_OBJECT_WRITE_AUTHORITY_MIGRATION,
  ]),
  migration(
    '0008',
    'reporting_consumer',
    "The buyer consumer's checkpoints, pending statuses, change cursors, leases and processed notifications. Online-safe.",
    [REPORTING_CONSUMER_POSTGRES_MIGRATION]
  ),
  migration(
    '0009',
    'reporting_orphan_collector_fence',
    "The orphan collector's ownership fence: one row per fenced namespace. Additive. Until applied, orphan collection refuses to delete.",
    [REPORTING_ORPHAN_FENCE_MIGRATION]
  ),
  migration(
    '0010',
    'reporting_row_binding_id_bounds',
    "Widens row_binding_id to AdCP's 255-character identifier bound (was 128). Guarded, so a current schema is untouched; no data changes.",
    [REPORTING_ROW_BINDING_ID_BOUND_MIGRATION]
  ),
  migration(
    '0011',
    'reporting_row_sets_drop_obligation_fk',
    'Remove the JavaScript core-ledger foreign key from shared row sets so other SDKs can write them.',
    ['ALTER TABLE adcp_reporting_row_sets DROP CONSTRAINT IF EXISTS adcp_reporting_row_sets_obligation_id_fkey']
  ),
  migration(
    '0012',
    'reporting_issue_events',
    'The issue-lifecycle event outbox the issue observer reads: one new table and its indexes. Additive; earlier-release workers run beside it and record no events. Until applied, writes record none and an issueObserver refuses to start.',
    [REPORTING_ISSUE_EVENTS_MIGRATION]
  ),
  migration(
    '0013',
    'reporting_revision_slice_history',
    'Reserved migration marker. Revision notification policy reads live revisions and retirement tombstones.',
    [REPORTING_REVISION_SLICE_HISTORY_MIGRATION]
  ),
  migration(
    '0014',
    'reporting_ledger_snapshot_shards',
    'Bounded immutable snapshot shards for reporting ledger status reads.',
    [REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION]
  ),
  concurrentIndexMigration(
    '0015',
    'reporting_consumer_status_snapshot_scope',
    'Index consumer status snapshots by their recorded order within each authenticated account scope.',
    [
      {
        name: 'adcp_reporting_consumer_statuses_snapshot_scope',
        table: 'adcp_reporting_consumer_statuses',
        columns: ['account_id', 'consumer_id', 'recorded_at', 'consumer_status_id'],
        statement: REPORTING_CONSUMER_STATUS_SNAPSHOT_INDEX_MIGRATION,
      },
    ]
  ),
  migration(
    '0016',
    'reporting_revision_slice_history_trigger',
    'Where the slice-history table exists, a trigger records every revision so 0.4.0 to 0.5.3 workers keep notifying. Waits a bounded time for running commits; online-safe.',
    [REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION]
  ),
  concurrentIndexMigration(
    '0017',
    'reporting_obligation_tombstone_period_scope',
    'Index retired obligations by account and period for the revision notification lookup. Online-safe.',
    [
      {
        name: 'adcp_reporting_obligation_tombstones_account_period',
        table: 'adcp_reporting_obligation_tombstones',
        columns: ['account_id', 'period_start', 'period_end', 'obligation_id'],
        statement: REPORTING_OBLIGATION_TOMBSTONE_PERIOD_INDEX_MIGRATION,
      },
    ]
  ),
  migration(
    '0018',
    'reporting_configuration_planning_end',
    'Trusted exclusive planning bounds for exact reporting configuration generations. Adding and validating the constraint holds table locks for the migration transaction.',
    [REPORTING_CONFIGURATION_PLANNING_END_MIGRATION]
  ),
  migration(
    '0019',
    'reporting_configuration_projection_fences',
    'Durable family planning pauses for accepted local projections. Additive; retire ordinary planners that do not enforce projection fences before activating the capability.',
    [REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION]
  ),
]);

const TABLE = `CREATE TABLE IF NOT EXISTS adcp_schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;
const LOCK = "SELECT pg_advisory_xact_lock(hashtext('adcp.reporting.schema'), hashtext(current_schema()))";
const SESSION_LOCK =
  "SELECT pg_try_advisory_lock(hashtext('adcp.reporting.schema'), hashtext(current_schema())) AS acquired";
const SESSION_UNLOCK = "SELECT pg_advisory_unlock(hashtext('adcp.reporting.schema'), hashtext(current_schema()))";

async function indexStatus(client: Queryable, name: string, table: string) {
  const result = await client.query<{ valid: boolean; correct_table: boolean; definition: string; is_unique: boolean }>(
    `SELECT pg_index.indisvalid AND pg_index.indisready AS valid,
            pg_index.indrelid = to_regclass($2) AS correct_table,
            pg_get_indexdef(pg_class.oid) AS definition,
            pg_index.indisunique AS is_unique
       FROM pg_class
       JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
       JOIN pg_index ON pg_index.indexrelid = pg_class.oid
      WHERE pg_namespace.nspname = current_schema() AND pg_class.relname = $1`,
    [name, table]
  );
  return result.rows[0];
}

async function applyConcurrentIndexes(
  client: Queryable,
  indexes: readonly { name: string; table: string; columns: readonly string[]; statement: string }[]
) {
  for (const index of indexes) {
    const status = await indexStatus(client, index.name, index.table);
    if (status && !status.valid) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${index.name}"`);
    }
    await client.query(index.statement);
    const verified = await indexStatus(client, index.name, index.table);
    if (
      verified?.valid !== true ||
      verified.correct_table !== true ||
      verified.is_unique !== false ||
      !verified.definition.endsWith(`(${index.columns.join(', ')})`)
    ) {
      throw new Error(`reporting storage index ${index.name} is invalid`);
    }
  }
}

/**
 * Every migration this release ships, in version order.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export function migrations(): readonly Migration[] {
  return MIGRATIONS;
}

type Queryable = Pick<ReportingPgPool, 'query'>;

/**
 * `version` → `applied_at` for every recorded migration (empty before the first migration).
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export async function appliedMigrations(db: Queryable): Promise<Map<string, Date>> {
  const exists = await db.query<{ present: boolean }>(
    "SELECT to_regclass('adcp_schema_migrations') IS NOT NULL AS present"
  );
  if (!exists.rows[0]?.present) return new Map();
  const result = await db.query<{ version: string; applied_at: Date }>(
    'SELECT version, applied_at FROM adcp_schema_migrations'
  );
  return new Map(result.rows.map(row => [String(row.version), new Date(row.applied_at)]));
}

/**
 * Every shipped migration with its `appliedAt`, or `null` while pending. `db` is a `pg` pool or client
 * whose `search_path` selects the schema.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export async function migrationStatus(db: Queryable): Promise<MigrationStatus[]> {
  const applied = await appliedMigrations(db);
  return MIGRATIONS.map(item => {
    const appliedAt = applied.get(item.version) ?? null;
    return { migration: item, appliedAt, pending: appliedAt === null };
  });
}

/**
 * The shipped migrations not yet applied, in order.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export async function pendingMigrations(db: Queryable): Promise<Migration[]> {
  return (await migrationStatus(db)).filter(item => item.pending).map(item => item.migration);
}

/**
 * Apply every pending migration in order and return what was (or, with `dryRun`, would be) applied.
 * Each migration commits on its own, so a failure leaves the earlier ones applied and the failed one
 * pending. `pool` is a `pg` pool whose `search_path` selects the schema.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export async function migrate(pool: ReportingPgPool, options: { dryRun?: boolean } = {}): Promise<Migration[]> {
  const pending = await pendingMigrations(pool);
  if (options.dryRun || pending.length === 0) return pending;
  const applied: Migration[] = [];
  const client = await pool.connect();
  let locked = false;
  try {
    while (!locked) {
      const result = await client.query<{ acquired: boolean }>(SESSION_LOCK);
      locked = result.rows[0]?.acquired === true;
      if (!locked) await new Promise(resolve => setTimeout(resolve, 100));
    }
    for (const item of pending) {
      try {
        if ((await appliedMigrations(client)).has(item.version)) continue;
        if (item.concurrentIndexes) await applyConcurrentIndexes(client, item.concurrentIndexes);
        await client.query('BEGIN');
        await client.query(LOCK);
        await client.query(TABLE);
        if ((await appliedMigrations(client)).has(item.version)) {
          await client.query('COMMIT');
          continue;
        }
        if (!item.concurrentIndexes) {
          for (const statement of item.statements()) await client.query(statement);
        }
        await client.query('INSERT INTO adcp_schema_migrations (version, name) VALUES ($1, $2)', [
          item.version,
          item.name,
        ]);
        await client.query('COMMIT');
        applied.push(item);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(
          `reporting storage migration ${item.version} ${item.name} failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  } finally {
    let releaseError: Error | undefined;
    try {
      if (locked) await client.query(SESSION_UNLOCK);
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
  return applied;
}

/**
 * Lines describing each migration's state, for `migrate --status`.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export function describeMigrations(statuses: readonly MigrationStatus[]): string[] {
  return statuses.map(item => {
    const state = item.appliedAt ? `applied ${item.appliedAt.toISOString()}` : 'pending';
    const note = item.migration.stoppedWorker ? ' (stopped-worker upgrade)' : '';
    return `${item.migration.version} ${item.migration.name}: ${state}${note}`;
  });
}
