const assert = require('node:assert/strict');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const {
  configurationFixture,
  obligationFixture,
  notificationRevision,
} = require('./helpers/reporting-revision-slice-fixtures.js');

process.env.NODE_ENV = 'test';

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;
const PREHISTORY_ROOT = process.env.REPORTING_PREHISTORY_STORAGE_PATH;
const HISTORY_ROOTS = (process.env.REPORTING_SLICE_HISTORY_STORAGE_PATHS ?? '').split(',').filter(Boolean);

const HISTORY_TABLE = 'adcp_reporting_revision_slice_history';
const TRIGGER = 'adcp_reporting_revisions_slice_history';
const TOMBSTONE_INDEX = 'adcp_reporting_obligation_tombstones_account_period';
const PERIOD = ['2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z'];
const MEDIA_BUY_IDS = ['media-buy-z', 'media-buy-A', 'media-buy-é', 'media-buy-𝄞'];
const SOURCE_TIMEZONE = 'America/Sao_Paulo';

const workspace = () => ({
  version: 'workspace',
  storage: require('@adcp/reporting-storage'),
  notifications: require('@adcp/reporting-storage/notifications'),
});

const published = root => ({
  version: require(path.join(root, 'package.json')).version,
  storage: require(path.join(root, 'dist', 'index.js')),
  notifications: require(path.join(root, 'dist', 'notifications', 'index.js')),
});

describe('reporting revision slice history on PostgreSQL', { skip: !DATABASE_URL && 'PostgreSQL URL not set' }, () => {
  let Pool;
  let bootstrap;
  const pools = [];
  const schemas = [];

  before(async () => {
    ({ Pool } = require('pg'));
    bootstrap = new Pool({ connectionString: DATABASE_URL });
  });

  after(async () => {
    for (const pool of pools) await pool.end();
    if (!bootstrap) return;
    for (const schema of schemas) await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await bootstrap.end();
  });

  async function emptyDatabase() {
    const schema = `adcp_slice_${process.pid}_${schemas.length}`;
    schemas.push(schema);
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({
      connectionString: DATABASE_URL,
      options: `-c search_path="${schema}"`,
      application_name: schema,
      max: 12,
      idleTimeoutMillis: 1000,
    });
    pools.push(pool);
    return pool;
  }

  async function installActivity(pool, ...packages) {
    for (const pkg of packages) {
      for (const statement of writer(pkg, pool).activity.migrations.all) await pool.query(statement);
    }
  }

  async function databaseWithHistoryTable() {
    const pool = await emptyDatabase();
    await pool.query(
      `CREATE TABLE ${HISTORY_TABLE} (
         slice_key TEXT PRIMARY KEY CHECK (slice_key ~ '^[a-f0-9]{64}$'),
         slice_identity JSONB NOT NULL,
         revision_count BIGINT NOT NULL CHECK (revision_count > 0)
       )`
    );
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    return pool;
  }

  function writer(pkg, pool, { port, database } = {}) {
    const namespace = `slice-${pkg.version}`;
    const activity = pkg.notifications.createPostgresReportingNotificationActivityRuntime({
      db: pool,
      namespace,
      tenantScopeForAccount: () => 'tenant',
      notifications: { emit: async () => ({}), hasDeliveryAttemptCheckpoint: true },
      acknowledgeMissingAttemptCheckpoint: true,
    });
    const store = new pkg.storage.PostgresReportingLedgerStore(database ?? pool, {
      acknowledgeIsolatedDatabase: true,
      notificationActivityPort: port ? port(activity.port) : activity.port,
    });

    async function notificationRequired(obligation, activityType) {
      const result = await pool.query(
        `SELECT notification_required FROM adcp_reporting_notification_activity
          WHERE namespace = $1 AND obligation_id = $2 AND activity->>'activityType' = $3`,
        [namespace, obligation.reporting_obligation_id, activityType]
      );
      assert.equal(result.rowCount, 1);
      return result.rows[0].notification_required;
    }

    return {
      activity,
      store,
      async commit(obligation) {
        const lease = await store.claimObligation({
          owner: `${namespace}-producer`,
          now: new Date().toISOString(),
          leaseMilliseconds: 600_000,
          account_id: obligation.account.account_id,
        });
        assert.equal(lease?.obligation.reporting_obligation_id, obligation.reporting_obligation_id);
        const revisionId = `rrev_${obligation.reporting_obligation_id.replaceAll('-', '_')}`;
        const revision = notificationRevision(obligation, {
          reportingRevisionId: revisionId,
          revisionNumber: 1,
          rows: [],
        });
        assert.equal((await store.commitRevision(revision, lease)).inserted, true);
        return notificationRequired(obligation, 'reporting.ledger_changed');
      },
      async statusChanged(obligation) {
        const transitionId = `${obligation.reporting_obligation_id}:${namespace}`;
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await activity.port.recordTransition(
            {
              obligation,
              transition: {
                transitionId,
                reporting_obligation_id: obligation.reporting_obligation_id,
                previousHealth: 'waiting',
                health: 'healthy',
                previousFinality: 'none',
                finality: 'snapshot',
                issueIds: [],
                occurredAt: '2026-09-02T02:00:00.000Z',
              },
            },
            client
          );
          await client.query('COMMIT');
        } finally {
          client.release();
        }
        return notificationRequired(obligation, 'reporting.lifecycle_changed');
      },
    };
  }

  async function putSlice(store, name, account, overrides = {}) {
    const configuration = {
      ...configurationFixture(name, account),
      report_definition_id: `report-${account}`,
      mediaBuyIds: MEDIA_BUY_IDS,
      sourceTimezone: SOURCE_TIMEZONE,
      ...overrides,
    };
    await store.putConfiguration(configuration);
    const obligation = obligationFixture(name, configuration);
    obligation.period.sourceTimezone = configuration.sourceTimezone;
    await store.putObligation(obligation);
    return obligation;
  }

  async function historyRows(pool, account) {
    const result = await pool.query(
      `SELECT slice_key, slice_identity, revision_count::int AS count FROM ${HISTORY_TABLE}
        WHERE $1::text IS NULL OR slice_identity->>'account_id' = $1 ORDER BY slice_key`,
      [account ?? null]
    );
    return result.rows;
  }

  async function slicePieces(pool) {
    const result = await pool.query(
      `SELECT to_regclass('${HISTORY_TABLE}') IS NOT NULL AS history,
              EXISTS (SELECT 1 FROM pg_trigger
                       WHERE tgrelid = to_regclass('adcp_reporting_revisions') AND tgname = '${TRIGGER}') AS trigger`
    );
    return result.rows[0];
  }

  async function waitForBlockedSession(pool) {
    for (let attempt = 0; attempt < 500; attempt++) {
      const result = await bootstrap.query(
        `SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`,
        [pool.options.application_name]
      );
      if (result.rowCount > 0) return;
      await delay(10);
    }
    assert.fail('no session waited for a lock');
  }

  function insertRevision(client, obligation) {
    return client.query(
      `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       VALUES ($1, $2, 1, 'snapshot', 'snapshot', 'x', '{}'::jsonb, clock_timestamp())`,
      [`rrev_raw_${obligation.reporting_obligation_id}`, obligation.reporting_obligation_id]
    );
  }

  function insertLiveNeighbours(pool, obligation, count, { mediaBuyIds, periodEnd } = {}) {
    return pool.query(
      `WITH configurations AS (
         INSERT INTO adcp_reporting_configurations
           (configuration_id, account_id, delivery_config_id, delivery_config_version, semantic_fingerprint, data, created_at)
         SELECT configuration_id || '-' || n, account_id, delivery_config_id || '-' || n, delivery_config_version,
                semantic_fingerprint || '-' || n,
                data || jsonb_build_object(
                  'configurationId', configuration_id || '-' || n,
                  'delivery_config_id', delivery_config_id || '-' || n),
                created_at
           FROM adcp_reporting_configurations, generate_series(1, $2::int) n
          WHERE configuration_id = $5
       ), obligations AS (
         INSERT INTO adcp_reporting_obligations
           (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
            next_attempt_at, state, semantic_fingerprint, data, created_at)
         SELECT 'robl_' || md5(obligation_id || ':' || n), configuration_id || '-' || n, account_id, period_ordinal,
                period_start, COALESCE($4::timestamptz, period_end), next_attempt_at, 'terminal',
                semantic_fingerprint || '-' || n,
                data || jsonb_build_object(
                  'reporting_obligation_id', 'robl_' || md5(obligation_id || ':' || n),
                  'configurationId', configuration_id || '-' || n,
                  'delivery_config_id', delivery_config_id || '-' || n,
                  'state', 'terminal',
                  'mediaBuyIds', COALESCE(to_jsonb($3::text[]), jsonb_build_array('unrelated-' || n))),
                created_at
           FROM (SELECT *, data->>'delivery_config_id' AS delivery_config_id
                   FROM adcp_reporting_obligations WHERE obligation_id = $1) source,
                generate_series(1, $2::int) n
         RETURNING obligation_id
       )
       INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       SELECT 'rrev_' || obligation_id, obligation_id, 1, 'snapshot', 'snapshot', 'x', '{}'::jsonb, clock_timestamp()
         FROM obligations`,
      [obligation.reporting_obligation_id, count, mediaBuyIds ?? null, periodEnd ?? null, obligation.configurationId]
    );
  }

  function observingLookups(pool) {
    const lookups = [];
    const database = {
      query: (...args) => pool.query(...args),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (text, values) => {
            if (typeof text === 'string' && text.includes('AS earlier')) lookups.push({ text, values });
            return client.query(text, values);
          },
          release: error => client.release(error),
        };
      },
    };
    return { database, lookups };
  }

  async function explainedScans(pool, lookup, relation) {
    const explained = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${lookup.text}`, lookup.values);
    const flatten = node => [node, ...(node.Plans ?? []).flatMap(flatten)];
    const [{ Plan: plan, 'Execution Time': milliseconds }] = explained.rows[0]['QUERY PLAN'];
    const scans = flatten(plan).filter(node => node['Relation Name'] === relation);
    const sum = count => scans.reduce((total, scan) => total + count(scan), 0);
    return {
      nodes: scans.map(scan => scan['Node Type']),
      indexes: scans.flatMap(scan => flatten(scan).flatMap(node => node['Index Name'] ?? [])),
      examined: sum(
        scan =>
          (scan['Actual Rows'] + (scan['Rows Removed by Filter'] ?? 0) + (scan['Rows Removed by Index Recheck'] ?? 0)) *
          scan['Actual Loops']
      ),
      buffers: sum(scan => scan['Shared Hit Blocks'] + scan['Shared Read Blocks']),
      milliseconds,
    };
  }

  async function insertRetired(pool, { account, configurationId, count, period = PERIOD, prefix }) {
    await pool.query(
      `INSERT INTO adcp_reporting_obligation_tombstones
         (obligation_id, account_id, configuration_id, period_ordinal, period_start, period_end,
          state, revision_count, adjustment_count, retired_at)
       SELECT $1 || '-' || n, $2, $3, n + 1000, $4::timestamptz, $5::timestamptz, 'retired', 1, 0, clock_timestamp()
         FROM generate_series(1, $6::int) n`,
      [prefix, account, configurationId, ...period, count]
    );
  }

  async function lockTableWhile(pool, mode, run) {
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`LOCK TABLE adcp_reporting_revisions IN ${mode} MODE`);
      return await run(blocker);
    } finally {
      await blocker.query('COMMIT');
      blocker.release();
    }
  }

  test('adds no trigger when the history table does not exist', async () => {
    const pool = await emptyDatabase();
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    const current = writer(workspace(), pool);
    const first = await putSlice(current.store, 'marker-first', 'account-marker');
    const firstLedger = await current.commit(first);
    const second = await putSlice(current.store, 'marker-second', 'account-marker');

    assert.deepEqual(
      {
        ...(await slicePieces(pool)),
        firstLedger,
        secondLedger: await current.commit(second),
        firstStatus: await current.statusChanged(first),
        secondStatus: await current.statusChanged(second),
      },
      {
        history: false,
        trigger: false,
        firstLedger: false,
        secondLedger: true,
        firstStatus: true,
        secondStatus: true,
      }
    );
  });

  test('records the identity an older writer computes, with a count of two', async () => {
    const pool = await databaseWithHistoryTable();
    const current = writer(workspace(), pool);
    const first = await putSlice(current.store, 'identity-first', 'account-identity');
    await current.commit(first);
    const identity = {
      account_id: 'account-identity',
      report_definition_id: 'report-account-identity',
      reporting_profile: 'analytics-v1',
      media_buy_ids: ['media-buy-A', 'media-buy-z', 'media-buy-é', 'media-buy-𝄞'],
      period: { start: PERIOD[0], end: PERIOD[1], source_timezone: SOURCE_TIMEZONE },
    };
    const key = await pool.query(
      `SELECT md5($1::jsonb::text) || md5('adcp.reporting.slice:' || $1::jsonb::text) AS slice_key`,
      [JSON.stringify(identity)]
    );
    const expected = [{ slice_key: key.rows[0].slice_key, slice_identity: identity, count: 2 }];
    assert.deepEqual(await historyRows(pool), expected);

    const second = await putSlice(current.store, 'identity-second', 'account-identity');
    await current.commit(second);
    assert.deepEqual(await historyRows(pool), expected);
  });

  test('takes no table lock when the trigger is already installed', async () => {
    const pool = await databaseWithHistoryTable();
    const statement = workspace()
      .storage.migrations()
      .find(item => item.name === 'reporting_revision_slice_history_trigger')
      ?.statements()[0];
    assert.ok(statement);
    await lockTableWhile(pool, 'ACCESS EXCLUSIVE', async () => {
      const client = await pool.connect();
      try {
        await client.query("SET statement_timeout = '2s'");
        await client.query(statement);
      } finally {
        await client.query('RESET statement_timeout');
        client.release();
      }
    });
    assert.deepEqual(await slicePieces(pool), { history: true, trigger: true });
  });

  test('installs the trigger without holding up commits behind a long transaction', async t => {
    const pool = await databaseWithHistoryTable();
    await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER} ON adcp_reporting_revisions`);
    await pool.query(`DELETE FROM adcp_schema_migrations WHERE version >= '0016'`);
    const current = writer(workspace(), pool);
    const obligations = [];
    for (const name of ['slow-a', 'slow-b', 'slow-c']) {
      obligations.push(await putSlice(current.store, name, `account-${name}`));
    }

    const latencies = [];
    const pending = await lockTableWhile(pool, 'ROW EXCLUSIVE', async () => {
      const migration = workspace().storage.migrate(pool);
      await delay(1000);
      const commits = (async () => {
        for (const obligation of obligations) {
          const started = Date.now();
          await current.commit(obligation);
          latencies.push(Date.now() - started);
        }
      })();
      commits.catch(() => {});
      await delay(4000);
      return [migration, commits];
    });
    await Promise.all(pending);
    t.diagnostic(`commit latencies while the lock was held: ${latencies.join(', ')} ms`);

    assert.ok(Math.max(...latencies) < 2000, `commit latencies ${latencies.join(', ')} ms`);
    assert.deepEqual(await slicePieces(pool), { history: true, trigger: true });
  });

  test('notifies on more retired candidates than it checks, and suppresses when all fit and none match', async () => {
    const pool = await emptyDatabase();
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    const current = writer(workspace(), pool);
    const decisions = {};
    for (const count of [100, 101]) {
      const account = `account-retired-${count}`;
      const other = await putSlice(current.store, `retired-other-${count}`, account, {
        report_definition_id: 'report-unrelated',
      });
      await pool.query(`UPDATE adcp_reporting_obligations SET state = 'terminal' WHERE obligation_id = $1`, [
        other.reporting_obligation_id,
      ]);
      await insertRetired(pool, { account, configurationId: other.configurationId, count, prefix: account });
      const obligation = await putSlice(current.store, `retired-current-${count}`, account);
      decisions[count] = await current.commit(obligation);
    }
    assert.deepEqual(decisions, { 100: false, 101: true });
  });

  test('reads retired candidates through the account and period index', async t => {
    const pool = await emptyDatabase();
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    const { database, lookups } = observingLookups(pool);
    const current = writer(workspace(), pool, { database });

    async function tombstoneScan(label, period) {
      const account = `account-${label}`;
      const other = await putSlice(current.store, `${label}-other`, account, {
        report_definition_id: 'report-unrelated',
      });
      await pool.query(`UPDATE adcp_reporting_obligations SET state = 'terminal' WHERE obligation_id = $1`, [
        other.reporting_obligation_id,
      ]);
      await insertRetired(pool, {
        account,
        configurationId: other.configurationId,
        count: 100_000,
        period,
        prefix: label,
      });
      await pool.query('ANALYZE adcp_reporting_obligation_tombstones');
      const obligation = await putSlice(current.store, `${label}-current`, account);
      lookups.length = 0;
      const notified = await current.commit(obligation);
      const scans = await explainedScans(pool, lookups[0], 'adcp_reporting_obligation_tombstones');
      t.diagnostic(`${label}: ${JSON.stringify({ notified, ...scans })}`);
      return { notified, ...scans };
    }

    const elsewhere = await tombstoneScan('elsewhere', ['2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z']);
    const unrelated = await tombstoneScan('unrelated', PERIOD);
    assert.deepEqual(elsewhere.indexes, [TOMBSTONE_INDEX]);
    assert.equal(elsewhere.examined, 0);
    assert.equal(elsewhere.notified, false);
    assert.deepEqual(unrelated.indexes, [TOMBSTONE_INDEX]);
    assert.equal(unrelated.examined, 101);
    assert.equal(unrelated.notified, true);
  });

  test('examines a bounded number of live candidates when none of 100,000 match', async t => {
    const pool = await emptyDatabase();
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    const { database, lookups } = observingLookups(pool);
    const current = writer(workspace(), pool, { database });
    const obligation = await putSlice(current.store, 'dense-current', 'account-dense');
    await insertLiveNeighbours(pool, obligation, 99_999);
    await pool.query('ANALYZE adcp_reporting_configurations');
    await pool.query('ANALYZE adcp_reporting_obligations');
    await pool.query('ANALYZE adcp_reporting_revisions');

    const notified = await current.commit(obligation);
    const scans = await explainedScans(pool, lookups[0], 'adcp_reporting_obligations');
    const revisions = await explainedScans(pool, lookups[0], 'adcp_reporting_revisions');
    t.diagnostic(`dense: ${JSON.stringify({ notified, ...scans, revisionsExamined: revisions.examined })}`);

    assert.deepEqual(scans.indexes, ['adcp_reporting_obligations_account_period']);
    assert.ok(scans.examined <= 101, `examined ${scans.examined} obligations`);
    assert.ok(revisions.examined <= 101, `examined ${revisions.examined} revisions`);
    assert.equal(notified, true);
  });

  test('notifies on more live candidates than it checks, on both notification paths', async () => {
    const pool = await emptyDatabase();
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    const current = writer(workspace(), pool);
    const decide = async (name, neighbours, options) => {
      const obligation = await putSlice(current.store, name, `account-${name}`);
      await insertLiveNeighbours(pool, obligation, neighbours, options);
      return { ledger: await current.commit(obligation), status: await current.statusChanged(obligation) };
    };

    assert.deepEqual(
      {
        100: await decide('live-100', 99),
        101: await decide('live-101', 100),
        otherPeriodEnd: await decide('live-other-end', 1, {
          mediaBuyIds: MEDIA_BUY_IDS,
          periodEnd: '2026-09-03T00:00:00.000Z',
        }),
        samePeriodEnd: await decide('live-same-end', 1, { mediaBuyIds: MEDIA_BUY_IDS }),
      },
      {
        100: { ledger: false, status: false },
        101: { ledger: true, status: true },
        otherPeriodEnd: { ledger: false, status: false },
        samePeriodEnd: { ledger: true, status: true },
      }
    );
  });

  test('runs no slice lookup when no notification port is configured', async () => {
    const pool = await emptyDatabase();
    await workspace().storage.migrate(pool);
    await installActivity(pool, workspace());
    const { database, lookups } = observingLookups(pool);
    const store = new (workspace().storage.PostgresReportingLedgerStore)(database, {
      acknowledgeIsolatedDatabase: true,
    });
    const obligation = await putSlice(store, 'no-port', 'account-no-port');
    const lease = await store.claimObligation({
      owner: 'no-port-producer',
      now: new Date().toISOString(),
      leaseMilliseconds: 600_000,
      account_id: obligation.account.account_id,
    });
    const revision = notificationRevision(obligation, {
      reportingRevisionId: 'rrev_no_port',
      revisionNumber: 1,
      rows: [],
    });

    assert.equal((await store.commitRevision(revision, lease)).inserted, true);
    assert.equal(lookups.length, 0);
  });

  test('raises when every lock attempt fails and installs on the next run', async () => {
    const pool = await databaseWithHistoryTable();
    await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER} ON adcp_reporting_revisions`);
    await pool.query('DROP FUNCTION IF EXISTS adcp_reporting_record_revision_slice()');
    const statement = workspace()
      .storage.migrations()
      .find(item => item.name === 'reporting_revision_slice_history_trigger')
      .statements()[0];
    assert.equal(statement.split('attempts >= 150').length, 2);

    await lockTableWhile(pool, 'ROW EXCLUSIVE', () =>
      assert.rejects(pool.query(statement.replace('attempts >= 150', 'attempts >= 3')), { code: '55P03' })
    );
    const installedFunction = async () =>
      (await pool.query(`SELECT to_regprocedure('adcp_reporting_record_revision_slice()') IS NOT NULL AS present`))
        .rows[0].present;
    assert.deepEqual(
      { ...(await slicePieces(pool)), function: await installedFunction() },
      { history: true, trigger: false, function: false }
    );

    await pool.query(statement);
    assert.deepEqual(
      { ...(await slicePieces(pool)), function: await installedFunction() },
      { history: true, trigger: true, function: true }
    );
  });

  test('rebuilds an invalid tombstone period index', async () => {
    const pool = await emptyDatabase();
    const { storage } = workspace();
    await storage.migrate(pool);
    await pool.query(`DROP INDEX IF EXISTS ${TOMBSTONE_INDEX}`);
    await pool.query(`DELETE FROM adcp_schema_migrations WHERE version = '0017'`);
    await pool.query('CREATE TABLE invalid_index_source (value INTEGER NOT NULL)');
    await pool.query('INSERT INTO invalid_index_source (value) VALUES (1), (1)');
    await assert.rejects(
      pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${TOMBSTONE_INDEX} ON invalid_index_source (value)`),
      { code: '23505' }
    );

    assert.deepEqual(
      (await storage.migrate(pool)).map(item => item.version),
      ['0017']
    );
    const rebuilt = await pool.query(
      `SELECT indisvalid AS valid, indrelid = 'adcp_reporting_obligation_tombstones'::regclass AS correct_table
         FROM pg_index WHERE indexrelid = to_regclass('${TOMBSTONE_INDEX}')`
    );
    assert.deepEqual(rebuilt.rows, [{ valid: true, correct_table: true }]);
  });

  describe('beside published writers', { skip: !PREHISTORY_ROOT && 'Published 0.3.7 storage not set' }, () => {
    async function keepCommitting(active, run) {
      const commits = [];
      const failures = [];
      let running = true;
      const producers = [0, 1, 2, 3].map(async lane => {
        for (let sequence = 0; running; sequence++) {
          const name = `live-${lane}-${sequence}`;
          const started = Date.now();
          try {
            await active.commit(await putSlice(active.store, name, `account-${name}`));
          } catch (error) {
            failures.push(error.message);
            return;
          }
          commits.push({ started, finished: Date.now() });
        }
      });
      let window;
      try {
        await delay(300);
        const started = Date.now();
        await run();
        window = { started, finished: Date.now() };
        await delay(300);
      } finally {
        running = false;
        await Promise.all(producers);
      }
      const overlapping = commits.filter(
        commit => commit.finished >= window.started && commit.started <= window.finished
      );
      return {
        failures,
        overlapping: overlapping.length,
        slowest: Math.max(...commits.map(commit => commit.finished - commit.started)),
        migration: window.finished - window.started,
      };
    }

    async function prehistoryDatabase() {
      const pool = await emptyDatabase();
      const prehistory = published(PREHISTORY_ROOT);
      await prehistory.storage.migrate(pool);
      await installActivity(pool, prehistory, workspace());
      return { pool, prehistory };
    }

    test('0.3.7 writers keep committing at 0012 while every migration runs', async t => {
      const { pool, prehistory } = await prehistoryDatabase();
      const old = writer(prehistory, pool);
      const retired = await putSlice(old.store, 'preload', 'account-preload');
      await insertRetired(pool, {
        account: 'account-preload',
        configurationId: retired.configurationId,
        count: 200_000,
        prefix: 'preload',
      });
      await pool.query(`UPDATE adcp_reporting_obligations SET state = 'terminal' WHERE obligation_id = $1`, [
        retired.reporting_obligation_id,
      ]);
      let applied;
      const observed = await keepCommitting(old, async () => {
        applied = await workspace().storage.migrate(pool);
      });
      t.diagnostic(JSON.stringify(observed));

      assert.deepEqual(observed.failures, []);
      assert.equal(applied[0].version, '0013');
      assert.ok(observed.overlapping > 0);
      assert.ok(observed.slowest < 2000);
      assert.deepEqual(await workspace().storage.pendingMigrations(pool), []);
      assert.deepEqual(await slicePieces(pool), { history: false, trigger: false });
    });

    for (const root of HISTORY_ROOTS) {
      const release = require(path.join(root, 'package.json')).version;

      async function originalDatabase() {
        const { pool, prehistory } = await prehistoryDatabase();
        const historic = published(root);
        const retained = writer(prehistory, pool);
        await retained.commit(await putSlice(retained.store, 'retained-first', 'account-retained'));
        await historic.storage.migrate(pool);
        await installActivity(pool, historic, workspace());
        return { pool, prehistory, historic };
      }

      test(`both commit orders notify beside ${release} after its original 0013 backfill`, async () => {
        const { pool, prehistory, historic } = await originalDatabase();
        const backfilled = await historyRows(pool);
        assert.equal(backfilled.length, 1);
        await workspace().storage.migrate(pool);
        assert.deepEqual(await historyRows(pool), backfilled);
        await historic.storage.postgresStorage({ pool }).checkSchema();

        const old = writer(historic, pool);
        const older = writer(prehistory, pool);
        const current = writer(workspace(), pool);

        const oldFirst = await putSlice(old.store, 'old-first', 'account-old');
        const oldFirstLedger = await old.commit(oldFirst);
        const currentSecond = await putSlice(current.store, 'current-second', 'account-old');
        const currentSecondLedger = await current.commit(currentSecond);

        const currentFirst = await putSlice(current.store, 'current-first', 'account-current');
        const currentFirstLedger = await current.commit(currentFirst);
        const oldSecond = await putSlice(old.store, 'old-second', 'account-current');
        const oldSecondLedger = await old.commit(oldSecond);

        const olderFirst = await putSlice(older.store, 'older-first', 'account-older');
        const olderFirstLedger = await older.commit(olderFirst);
        const currentAfterOlder = await putSlice(current.store, 'current-after-older', 'account-older');
        const currentAfterOlderLedger = await current.commit(currentAfterOlder);

        const currentBeforeOlder = await putSlice(current.store, 'current-before-older', 'account-before-older');
        const currentBeforeOlderLedger = await current.commit(currentBeforeOlder);
        const olderSecond = await putSlice(older.store, 'older-second', 'account-before-older');
        const olderSecondLedger = await older.commit(olderSecond);

        const retainedSecond = await putSlice(old.store, 'retained-second', 'account-retained');

        assert.deepEqual(
          {
            oldThenCurrent: { old: oldFirstLedger, current: currentSecondLedger },
            currentThenOld: {
              current: currentFirstLedger,
              old: oldSecondLedger,
              oldStatus: await old.statusChanged(oldSecond),
              currentStatus: await current.statusChanged(oldSecond),
            },
            olderThenCurrent: { older: olderFirstLedger, current: currentAfterOlderLedger },
            currentThenOlder: { current: currentBeforeOlderLedger, older: olderSecondLedger },
            backfilledSlice: await old.commit(retainedSecond),
            rowsPerSlice: (await historyRows(pool, 'account-current')).length,
          },
          {
            oldThenCurrent: { old: true, current: true },
            currentThenOld: { current: false, old: true, oldStatus: true, currentStatus: true },
            olderThenCurrent: { older: true, current: true },
            currentThenOlder: { current: false, older: true },
            backfilledSlice: true,
            rowsPerSlice: 1,
          }
        );
      });

      test(`${release} notifies on revisions the history table never recorded`, async () => {
        const { pool, prehistory } = await prehistoryDatabase();
        const historic = published(root);
        const older = writer(prehistory, pool);
        const unrecorded = await putSlice(older.store, 'unrecorded-first', 'account-unrecorded');
        await older.commit(unrecorded);
        await pool.query(historic.storage.REPORTING_LEDGER_MIGRATION);
        await installActivity(pool, historic, workspace());
        await workspace().storage.migrate(pool);
        assert.deepEqual(await historyRows(pool), []);
        await historic.storage.postgresStorage({ pool }).checkSchema();

        const old = writer(historic, pool);
        const second = await putSlice(old.store, 'unrecorded-second', 'account-unrecorded');
        const ledger = await old.commit(second);
        const third = await putSlice(old.store, 'unrecorded-third', 'account-unrecorded');

        assert.deepEqual(
          {
            ledger,
            status: await old.statusChanged(second),
            current: await writer(workspace(), pool).commit(third),
          },
          { ledger: true, status: true, current: true }
        );
      });

      test(`${release} fails loudly against a database with only the marker`, async () => {
        const pool = await emptyDatabase();
        await workspace().storage.migrate(pool);
        await installActivity(pool, workspace());
        const old = writer(published(root), pool);
        const obligation = await putSlice(old.store, 'unsupported', 'account-unsupported');
        await assert.rejects(old.commit(obligation), error =>
          /adcp_reporting_revision_slice_history" does not exist/.test(`${error.message} ${error.cause?.message}`)
        );
      });

      test(`${release} writers keep committing while the trigger installs`, async t => {
        const { pool, historic } = await originalDatabase();
        let applied;
        const observed = await keepCommitting(writer(historic, pool), async () => {
          applied = await workspace().storage.migrate(pool);
        });
        t.diagnostic(JSON.stringify(observed));

        assert.deepEqual(observed.failures, []);
        assert.ok(applied.length > 0);
        assert.ok(observed.overlapping > 0);
        assert.ok(observed.slowest < 2000);
        assert.deepEqual(await slicePieces(pool), { history: true, trigger: true });
      });

      test(`the trigger and ${release} share one history row without deadlocking`, async t => {
        const { pool, historic } = await originalDatabase();
        await workspace().storage.migrate(pool);
        const deadlocks = async () =>
          (
            await bootstrap.query(
              'SELECT deadlocks::int AS count FROM pg_stat_database WHERE datname = current_database()'
            )
          ).rows[0].count;
        const before = await deadlocks();

        let reached;
        let resumePausedCommit;
        const committing = new Promise(resolve => (reached = resolve));
        const gate = new Promise(resolve => (resumePausedCommit = resolve));
        const paused = writer(historic, pool, {
          port: port => ({
            ...port,
            recordLedgerChanged: async (input, transaction) => {
              await port.recordLedgerChanged(input, transaction);
              reached();
              await gate;
            },
          }),
        });
        const held = await putSlice(paused.store, 'held-a', 'account-held');
        const waiting = await putSlice(paused.store, 'held-b', 'account-held');
        const oldCommit = paused.commit(held);
        let rawInsert;
        const pausedSettled = Promise.allSettled([oldCommit]);
        try {
          await Promise.race([committing, oldCommit]);
          rawInsert = insertRevision(pool, waiting);
          rawInsert.catch(() => {});
          await waitForBlockedSession(pool);
        } finally {
          resumePausedCommit();
          await pausedSettled;
        }
        assert.equal(await oldCommit, true);
        assert.equal((await rawInsert).rowCount, 1);

        const old = writer(historic, pool);
        const first = await putSlice(old.store, 'triggered-a', 'account-triggered');
        const second = await putSlice(old.store, 'triggered-b', 'account-triggered');
        const client = await pool.connect();
        let blockedCommit;
        try {
          await client.query('BEGIN');
          await insertRevision(client, second);
          blockedCommit = old.commit(first);
          blockedCommit.catch(() => {});
          await waitForBlockedSession(pool);
        } finally {
          await client.query('COMMIT');
          client.release();
          await Promise.allSettled([blockedCommit]);
        }
        assert.equal(await blockedCommit, true);

        let rerunning = true;
        let reruns = 0;
        const backfills = (async () => {
          while (rerunning) {
            await pool.query(historic.storage.REPORTING_REVISION_SLICE_HISTORY_MIGRATION);
            reruns++;
          }
        })();
        backfills.catch(() => {});
        const current = writer(workspace(), pool);
        const lanes = await Promise.allSettled(
          Array.from({ length: 8 }, async (_, lane) => {
            const active = lane % 2 === 0 ? old : current;
            const account = `account-busy-${lane}`;
            for (let sequence = 0; sequence < 15; sequence++) {
              const obligation = await putSlice(active.store, `busy-${lane}-${sequence}`, account);
              await active.commit(obligation);
            }
          })
        );
        rerunning = false;
        await backfills;
        assert.deepEqual(
          lanes.filter(lane => lane.status === 'rejected').map(lane => lane.reason.message),
          []
        );

        t.diagnostic(`${release} backfill reruns beside 120 commits: ${reruns}`);
        assert.ok(reruns > 0);
        assert.equal(await deadlocks(), before);
      });
    }
  });
});
