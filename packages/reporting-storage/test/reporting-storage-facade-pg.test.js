/**
 * `postgresStorage({ pool })` and the versioned migrations on PostgreSQL (experimental, AdCP 3.3):
 * `npx adcp-reporting-storage migrate` on a fresh schema, `--status`, a re-run, concurrent runners, a
 * schema set up from the deprecated constants by hand, the startup schema check, and every store the
 * storage holds reading and writing its own tables.
 */
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');

process.env.NODE_ENV = 'test';

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;

describe('PostgreSQL reporting storage facade', { skip: !DATABASE_URL && 'PostgreSQL URL not set' }, () => {
  const schemas = {
    fresh: `adcp_storage_fresh_${process.pid}`,
    race: `adcp_storage_race_${process.pid}`,
    legacy: `adcp_storage_legacy_${process.pid}`,
    invalid: `adcp_storage_invalid_${process.pid}`,
    unlock: `adcp_storage_unlock_${process.pid}`,
  };
  let Pool;
  let bootstrap;
  let lib;
  let cli;
  const pools = [];

  function poolFor(schema) {
    const pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });
    pools.push(pool);
    return pool;
  }

  function io() {
    const out = [];
    const err = [];
    return { out, err, io: { out: line => out.push(line), err: line => err.push(line), env: {} } };
  }

  before(async () => {
    ({ Pool } = require('pg'));
    lib = require('@adcp/reporting-storage');
    cli = require('../dist/cli.js');
    bootstrap = new Pool({ connectionString: DATABASE_URL });
    for (const schema of Object.values(schemas)) await bootstrap.query(`CREATE SCHEMA "${schema}"`);
  });

  after(async () => {
    for (const pool of pools) await pool.end();
    if (bootstrap) {
      for (const schema of Object.values(schemas)) await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  test('the CLI migrates a fresh schema in order, and the storage then starts', async () => {
    const pool = poolFor(schemas.fresh);
    const storage = lib.postgresStorage({ pool });
    await assert.rejects(storage.checkSchema(), { code: 'REPORTING_SCHEMA_BEHIND', message: /pending: 0001, 0002/ });

    const status = io();
    const args = ['migrate', '--database-url', DATABASE_URL, '--schema', schemas.fresh];
    assert.equal(await cli.runReportingStorageCli([...args, '--status'], status.io), 0, status.err.join('\n'));
    assert.equal(status.out.at(-1), `${lib.migrations().length} pending`);

    const dry = io();
    assert.equal(await cli.runReportingStorageCli([...args, '--dry-run'], dry.io), 0, dry.err.join('\n'));
    assert.equal((await lib.pendingMigrations(pool)).length, lib.migrations().length, 'a dry run applies nothing');

    const run = io();
    assert.equal(await cli.runReportingStorageCli(args, run.io), 0, run.err.join('\n'));
    assert.deepEqual(
      run.out,
      lib
        .migrations()
        .map(item => `applied ${item.version} ${item.name}${item.stoppedWorker ? ' (stopped-worker upgrade)' : ''}`)
    );
    const recorded = await pool.query('SELECT version, name FROM adcp_schema_migrations ORDER BY version');
    assert.deepEqual(
      recorded.rows.map(row => `${row.version} ${row.name}`),
      lib.migrations().map(item => `${item.version} ${item.name}`)
    );
    await storage.checkSchema();

    const again = io();
    assert.equal(await cli.runReportingStorageCli(args, again.io), 0);
    assert.deepEqual(again.out, ['up to date']);
    const afterStatus = io();
    await cli.runReportingStorageCli([...args, '--status'], afterStatus.io);
    assert.equal(afterStatus.out.at(-1), 'up to date');
    assert.ok(afterStatus.out.every(line => line === 'up to date' || / applied /.test(line)));
  });

  test('every store in the storage reads and writes its own tables', async () => {
    const storage = lib.postgresStorage({ pool: poolFor(schemas.fresh), namespace: 'facade-test' });
    const scope = { tenantId: 'tenant-1', principalId: 'principal-a' };

    // Engine state: one CAS document per key.
    const first = await storage.subscriptions.put(scope, 'principal', { served: {} }, null);
    assert.equal(first.outcome, 'applied');
    assert.deepEqual(await storage.subscriptions.put(scope, 'principal', { served: {} }, null), {
      outcome: 'conflict',
    });
    assert.deepEqual((await storage.subscriptions.get(scope, 'principal')).value, { served: {} });
    assert.deepEqual(await storage.subscriptions.listPrincipals('tenant-1'), [scope]);

    // Principal records share the state table, in their own collection.
    assert.equal(await storage.principals.get(scope), null);

    // The buyer consumer's leases and cursors.
    const key = { consumerScope: 'seller:principal-a', accountId: 'acc-1' };
    const lease = await storage.consumer.workLeases.claim({
      key,
      ownerToken: 'owner-token-a',
      leaseMilliseconds: 30_000,
    });
    assert.equal(lease.generation, 1);
    assert.equal(await storage.consumer.changesCheckpointStore.compareAndSet(key, null, 'cursor-1', lease), 'applied');
    assert.equal((await storage.consumer.changesCheckpointStore.get(key)).checkpoint, 'cursor-1');
    await storage.consumer.revisionReadStateStore.put(
      key,
      { revisionReadAfter: 'revision-1', retryRevisionId: 'revision-2' },
      lease
    );
    assert.deepEqual(await storage.consumer.revisionReadStateStore.get(key), {
      revisionReadAfter: 'revision-1',
      retryRevisionId: 'revision-2',
    });

    // The ledger and managed delivery tables exist and are empty.
    assert.deepEqual(await storage.ledger.listConfigurations(), []);
    const managed = await storage.pool.query('SELECT count(*)::int AS n FROM adcp_reporting_managed_policy');
    assert.equal(managed.rows[0].n, 1);
  });

  test('concurrent runners serialize under the schema lock and apply each migration once', async () => {
    const runs = await Promise.all([lib.migrate(poolFor(schemas.race)), lib.migrate(poolFor(schemas.race))]);
    const applied = runs
      .flat()
      .map(item => item.version)
      .sort();
    assert.deepEqual(
      applied,
      lib.migrations().map(item => item.version),
      'each version is applied by exactly one runner'
    );
    assert.deepEqual(await lib.pendingMigrations(poolFor(schemas.race)), []);
  });

  test('a failed concurrent build leaves an invalid index that the versioned runner rebuilds', async () => {
    const pool = poolFor(schemas.invalid);
    await lib.migrate(pool);
    await pool.query("DELETE FROM adcp_schema_migrations WHERE version = '0015'");
    await pool.query('DROP INDEX CONCURRENTLY adcp_reporting_consumer_statuses_snapshot_scope');
    await pool.query('CREATE TABLE invalid_index_source (value INTEGER NOT NULL)');
    await pool.query('INSERT INTO invalid_index_source (value) VALUES (1), (1)');
    await assert.rejects(
      pool.query(
        'CREATE UNIQUE INDEX CONCURRENTLY adcp_reporting_consumer_statuses_snapshot_scope ON invalid_index_source (value)'
      ),
      { code: '23505' }
    );
    const invalid = await pool.query(
      `SELECT pg_index.indisvalid AS valid FROM pg_index
         JOIN pg_class ON pg_class.oid = pg_index.indexrelid
         JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE pg_namespace.nspname = current_schema()
          AND pg_class.relname = 'adcp_reporting_consumer_statuses_snapshot_scope'`
    );
    assert.equal(invalid.rows[0]?.valid, false);
    assert.deepEqual(
      (await lib.migrate(pool)).map(item => item.version),
      ['0015']
    );
    const rebuilt = await pool.query(
      `SELECT pg_index.indisvalid AS valid, pg_index.indisready AS ready,
              pg_index.indrelid = 'adcp_reporting_consumer_statuses'::regclass AS correct_table
         FROM pg_index
         JOIN pg_class ON pg_class.oid = pg_index.indexrelid
         JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE pg_namespace.nspname = current_schema()
          AND pg_class.relname = 'adcp_reporting_consumer_statuses_snapshot_scope'`
    );
    assert.deepEqual(rebuilt.rows, [{ valid: true, ready: true, correct_table: true }]);
    assert.deepEqual(await lib.pendingMigrations(pool), []);
  });

  test('a failed session unlock destroys its pooled connection', async () => {
    const pool = poolFor(schemas.unlock);
    const releaseErrors = [];
    const failedUnlock = new Error('session unlock failed');
    const faultyPool = {
      query: (...args) => pool.query(...args),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (...args) =>
            args[0].includes('pg_advisory_unlock') ? Promise.reject(failedUnlock) : client.query(...args),
          release: error => {
            releaseErrors.push(error);
            client.release(error);
          },
        };
      },
    };
    await assert.rejects(lib.migrate(faultyPool), error => error === failedUnlock);
    assert.deepEqual(releaseErrors, [failedUnlock]);
    await pool.query("DELETE FROM adcp_schema_migrations WHERE version = '0015'");
    assert.deepEqual(
      (await lib.migrate(pool)).map(item => item.version),
      ['0015']
    );
  });

  test('a schema set up from the deprecated constants by hand migrates cleanly', async () => {
    const pool = poolFor(schemas.legacy);
    const server = require('@adcp/sdk/server');
    const consumer = require('@adcp/sdk/reporting/consumer');
    const managed = require('@adcp/reporting-storage/managed');
    await pool.query(server.ADCP_STATE_MIGRATION);
    await pool.query(lib.REPORTING_LEDGER_MIGRATION);
    await pool.query(managed.REPORTING_MANAGED_DELIVERY_MIGRATION);
    await pool.query(consumer.REPORTING_CONSUMER_POSTGRES_MIGRATION);
    await pool.query(`INSERT INTO adcp_state (collection, id, data) VALUES ('kept', 'row', '{"a":1}'::jsonb)`);
    await assert.rejects(lib.postgresStorage({ pool }).checkSchema(), { code: 'REPORTING_SCHEMA_BEHIND' });
    assert.equal((await lib.migrate(pool)).length, lib.migrations().length);
    await lib.postgresStorage({ pool }).checkSchema();
    const kept = await pool.query(`SELECT data FROM adcp_state WHERE collection = 'kept'`);
    assert.deepEqual(kept.rows[0].data, { a: 1 }, 'existing rows survive');
    await pool.query('ALTER TABLE adcp_reporting_configurations DROP COLUMN planning_end');
    await pool.query("DELETE FROM adcp_schema_migrations WHERE version = '0018'");
    assert.deepEqual(
      (await lib.pendingMigrations(pool)).map(item => item.version),
      ['0018']
    );
    assert.deepEqual(
      (await lib.migrate(pool)).map(item => item.version),
      ['0018']
    );
    const planningEnd = await pool.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'adcp_reporting_configurations'
          AND column_name = 'planning_end'`
    );
    assert.deepEqual(planningEnd.rows, [{ is_nullable: 'YES' }]);
    const consistency = await pool.query(
      `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'adcp_reporting_configurations'::regclass
          AND conname = 'adcp_reporting_configurations_planning_end_consistent'`
    );
    assert.deepEqual(consistency.rows, [{ convalidated: true }]);
    await pool.query('DROP TABLE adcp_reporting_configuration_projection_fences');
    await pool.query("DELETE FROM adcp_schema_migrations WHERE version = '0019'");
    assert.deepEqual(
      (await lib.pendingMigrations(pool)).map(item => item.version),
      ['0019']
    );
    assert.deepEqual(
      (await lib.migrate(pool)).map(item => item.version),
      ['0019']
    );
    const projectionFence = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'adcp_reporting_configuration_projection_fences'
        ORDER BY ordinal_position`
    );
    assert.deepEqual(
      projectionFence.rows.map(row => row.column_name),
      [
        'account_id',
        'delivery_config_id',
        'projection_id',
        'fence_revision',
        'expected_configuration_id',
        'planning_end_expected',
        'expected_planning_end',
        'created_at',
      ]
    );
  });
});
