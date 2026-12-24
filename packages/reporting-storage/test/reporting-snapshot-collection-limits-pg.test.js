const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Pool } = require('pg');
const { createRowStorageFixture } = require('./helpers/reporting-row-storage-fixture.js');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');

const connectionString = process.env.REPORTING_LEDGER_PG_URL;

test(
  'reporting snapshots preserve revisions, adjustments, and consumer statuses beyond 10,000',
  {
    skip: !connectionString && 'PostgreSQL URL not set',
    timeout: 300_000,
  },
  async t => {
    const ledger = require('./helpers/ledger.js');
    const schema = `adcp_reporting_collection_limits_${process.pid}`;
    const bootstrap = new Pool({ connectionString });
    const pool = new Pool({ connectionString, options: `-c search_path="${schema}" -c timezone=UTC` });
    t.after(async () => {
      await pool.end();
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(reportingLedgerMigrationForTest(ledger));
    await pool.query(ledger.REPORTING_CONSUMER_STATUS_SNAPSHOT_INDEX_MIGRATION);
    const store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
    const fixture = await createRowStorageFixture({ store, suffix: 'collection_limits' });
    const { configuration, obligation } = fixture;
    const query = {
      account_id: configuration.account.account_id,
      view: 'periods',
      period: { start: obligation.period.start, end: obligation.period.end },
    };

    await t.test('revisions', async () => {
      await pool.query(
        `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       SELECT 'limit_revision_' || n, $1, n, 'snapshot', 'snapshot', repeat('a', 64),
              jsonb_build_object('reporting_revision_id', 'limit_revision_' || n,
                'reporting_obligation_id', $1::text, 'revisionNumber', n, 'finality', 'snapshot', 'kind', 'snapshot'),
              clock_timestamp()
         FROM generate_series(1, 10000) n`,
        [obligation.reporting_obligation_id]
      );
      const snapshot = await store.createSnapshot(query);
      assert.equal(snapshot.revisions.length, 10000);
      await pool.query(
        `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       VALUES ('limit_revision_10001', $1, 10001, 'snapshot', 'snapshot', repeat('a', 64), '{}', clock_timestamp())`,
        [obligation.reporting_obligation_id]
      );
      const expanded = await store.createSnapshot(query);
      assert.equal(expanded.revisions.length, 10001);
      const replay = await store.readSnapshotPage(expanded.snapshotId, query.account_id, undefined, 500);
      assert.equal(replay.snapshot.revisions.length, 10001);
      await pool.query('DELETE FROM adcp_reporting_revisions');
    });

    await pool.query(
      `INSERT INTO adcp_reporting_revisions
       (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
     VALUES ('limit_official', $1, 1, 'official', 'official', repeat('a', 64),
       jsonb_build_object('reporting_revision_id', 'limit_official', 'reporting_obligation_id', $1::text,
         'revisionNumber', 1, 'finality', 'official', 'kind', 'official'), clock_timestamp())`,
      [obligation.reporting_obligation_id]
    );

    await t.test('adjustments', async () => {
      await pool.query(
        `INSERT INTO adcp_reporting_adjustments
         (adjustment_id, obligation_id, adjusts_revision_id, adjustment_number, content_sha256, data, created_at)
       SELECT 'limit_adjustment_' || n, $1, 'limit_official', n, repeat('a', 64),
              jsonb_build_object('reporting_adjustment_id', 'limit_adjustment_' || n,
                'reporting_obligation_id', $1::text, 'adjustmentNumber', n), clock_timestamp()
         FROM generate_series(1, 10000) n`,
        [obligation.reporting_obligation_id]
      );
      const snapshot = await store.createSnapshot(query);
      assert.equal(snapshot.adjustments.length, 10000);
      await pool.query(
        `INSERT INTO adcp_reporting_adjustments
         (adjustment_id, obligation_id, adjusts_revision_id, adjustment_number, content_sha256, data, created_at)
       VALUES ('limit_adjustment_10001', $1, 'limit_official', 10001, repeat('a', 64), '{}', clock_timestamp())`,
        [obligation.reporting_obligation_id]
      );
      const expanded = await store.createSnapshot(query);
      assert.equal(expanded.adjustments.length, 10001);
      const replay = await store.readSnapshotPage(expanded.snapshotId, query.account_id, undefined, 500);
      assert.equal(replay.snapshot.adjustments.length, 10001);
      await pool.query('DELETE FROM adcp_reporting_adjustments');
    });

    await t.test('consumer statuses', async () => {
      const statusQuery = { ...query, consumer_id: 'buyer' };
      await pool.query(
        `INSERT INTO adcp_reporting_consumer_statuses
         (account_id, consumer_id, consumer_status_id, chain_key, obligation_id, semantic_fingerprint, data, created_at, recorded_at)
       SELECT $1, 'buyer', 'limit_status_' || n, 'limit_chain_' || n, $2, 'fingerprint_' || n,
              jsonb_build_object('reporting_status_id', 'limit_status_' || n,
                'delivery_config_id', $3::text, 'delivery_config_version', $4::integer,
                'report_definition_id', $7::text, 'consumerId', 'buyer', 'account_id', $1::text,
                'reporting_obligation_id', $2::text, 'consumer_status', 'revision_missing',
                'status_as_of', $9::text, 'recorded_at', $9::text,
                'period', jsonb_build_object('start', $5::text, 'end', $6::text, 'source_timezone', $8::text)),
              clock_timestamp(), statement_timestamp()
         FROM generate_series(1, 10000) n`,
        [
          configuration.account.account_id,
          obligation.reporting_obligation_id,
          configuration.delivery_config_id,
          configuration.delivery_config_version,
          obligation.period.start,
          obligation.period.end,
          configuration.report_definition_id,
          obligation.period.sourceTimezone,
          new Date().toISOString(),
        ]
      );
      const snapshot = await store.createSnapshot(statusQuery);
      assert.equal(snapshot.consumerStatuses.length, 10000);
      assert.equal(snapshot.consumerStatusProjection.length, 10000);
      await pool.query(
        `INSERT INTO adcp_reporting_consumer_statuses
         (account_id, consumer_id, consumer_status_id, chain_key, obligation_id, semantic_fingerprint, data, created_at)
       SELECT account_id, consumer_id, 'limit_status_10001', 'limit_chain_10001', obligation_id,
              'fingerprint_10001', data || '{"reporting_status_id":"limit_status_10001"}'::jsonb, clock_timestamp()
         FROM adcp_reporting_consumer_statuses WHERE consumer_status_id = 'limit_status_1'`
      );
      const expanded = await store.createSnapshot(statusQuery);
      assert.match(expanded.ledgerAsOf, /\.\d{6}Z$/);
      assert.equal(expanded.consumerStatuses.length, 10001);
      assert.equal(expanded.consumerStatusProjection.length, 10001);
      const delta = await store.createSnapshot({ ...statusQuery, changes_after: snapshot.changesCheckpoint });
      assert.equal(delta.consumerStatuses.length, 1);
      assert.equal(delta.consumerStatusProjection.length, 10001);

      let boundarySnapshot = expanded;
      for (let attempt = 0; attempt < 8; attempt++) {
        const microseconds = Number(boundarySnapshot.ledgerAsOf.match(/\.(\d{6})Z$/)?.[1]);
        if (microseconds > 0 && microseconds < 999999) break;
        boundarySnapshot = await store.createSnapshot(statusQuery);
      }
      const microseconds = Number(boundarySnapshot.ledgerAsOf.match(/\.(\d{6})Z$/)?.[1]);
      assert.ok(microseconds > 0 && microseconds < 999999);
      await pool.query(
        `WITH boundary AS (
           SELECT step, $1::timestamptz + step * INTERVAL '1 microsecond' AS recorded_at
             FROM generate_series(-1, 1) AS steps(step)
         )
         INSERT INTO adcp_reporting_consumer_statuses
           (account_id, consumer_id, consumer_status_id, chain_key, obligation_id,
            semantic_fingerprint, data, created_at, recorded_at)
         SELECT status.account_id, status.consumer_id, 'limit_boundary_' || boundary.step,
                'limit_boundary_chain_' || boundary.step, status.obligation_id,
                'limit_boundary_fingerprint_' || boundary.step,
                status.data || jsonb_build_object(
                  'reporting_status_id', 'limit_boundary_' || boundary.step,
                  'recorded_at', to_char(boundary.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                  'status_as_of', to_char(boundary.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
                clock_timestamp(), boundary.recorded_at
           FROM adcp_reporting_consumer_statuses status CROSS JOIN boundary
          WHERE status.consumer_status_id = 'limit_status_1'`,
        [boundarySnapshot.ledgerAsOf]
      );
      const fullBoundary = await store.createSnapshot(statusQuery);
      assert.deepEqual(
        fullBoundary.consumerStatuses
          .map(status => status.reporting_status_id)
          .filter(id => id.startsWith('limit_boundary_'))
          .sort(),
        ['limit_boundary_-1', 'limit_boundary_0', 'limit_boundary_1']
      );
      const boundaryDelta = await store.createSnapshot({
        ...statusQuery,
        changes_after: boundarySnapshot.changesCheckpoint,
      });
      assert.deepEqual(
        boundaryDelta.consumerStatuses.map(status => status.reporting_status_id),
        ['limit_boundary_1']
      );
      assert.equal(boundaryDelta.consumerStatusProjection.length, 10004);
      await pool.query(
        `DELETE FROM adcp_reporting_consumer_statuses
          WHERE consumer_status_id IN ('limit_boundary_-1', 'limit_boundary_0', 'limit_boundary_1')`
      );
    });

    await t.test('combined collections persist and replay across shards', async () => {
      await pool.query(
        `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       SELECT 'combined_revision_' || n, $1, n, 'snapshot', 'snapshot', repeat('a', 64),
              jsonb_build_object('reporting_revision_id', 'combined_revision_' || n,
                'reporting_obligation_id', $1::text, 'revisionNumber', n, 'finality', 'snapshot', 'kind', 'snapshot',
                'payload', (SELECT string_agg(md5(random()::text || n || part), '') FROM generate_series(1, 32) part)),
              clock_timestamp()
         FROM generate_series(2, 10001) n`,
        [obligation.reporting_obligation_id]
      );
      await pool.query(
        `INSERT INTO adcp_reporting_adjustments
         (adjustment_id, obligation_id, adjusts_revision_id, adjustment_number, content_sha256, data, created_at)
       SELECT 'combined_adjustment_' || n, $1, 'limit_official', n, repeat('a', 64),
              jsonb_build_object('reporting_adjustment_id', 'combined_adjustment_' || n,
                'reporting_obligation_id', $1::text, 'adjustmentNumber', n,
                'payload', (SELECT string_agg(md5(random()::text || n || part), '') FROM generate_series(1, 32) part)),
              clock_timestamp()
         FROM generate_series(1, 10001) n`,
        [obligation.reporting_obligation_id]
      );
      const snapshot = await store.createSnapshot({ ...query, consumer_id: 'buyer' });
      assert.equal(snapshot.revisions.length, 10001);
      assert.equal(snapshot.adjustments.length, 10001);
      assert.equal(snapshot.consumerStatuses.length, 10001);
      const root = await pool.query('SELECT data FROM adcp_reporting_snapshots WHERE snapshot_id = $1', [
        snapshot.snapshotId,
      ]);
      assert.equal(root.rows[0].data.storageFormat, 'reporting-ledger-shards-v1');
      const replay = await store.readSnapshotPage(snapshot.snapshotId, query.account_id, undefined, 500);
      assert.equal(replay.snapshot.revisions.length, 10001);
      assert.equal(replay.snapshot.adjustments.length, 10001);
      assert.equal(replay.snapshot.consumerStatuses.length, 10001);
      const handler = ledger.createReportingStatusHandler(store, { resolveConsumerId: () => 'buyer' });
      const response = await handler(
        {
          account: configuration.account,
          view: 'periods',
          period: query.period,
          pagination: { max_results: 100 },
        },
        { account: configuration.account }
      );
      assert.equal(response.status, 'completed');
      assert.equal(response.pagination.total_count, 30004);
      assert.equal(response.pagination.has_more, true);
      await pool.query('DELETE FROM adcp_reporting_adjustments');
      await pool.query('DELETE FROM adcp_reporting_revisions');
    });

    await t.test('consumer status fetch rejects more than 256 MiB with bounded memory', async () => {
      await pool.query(
        `UPDATE adcp_reporting_consumer_statuses
            SET data = jsonb_set(data, '{payload}', to_jsonb(repeat('x', 1048576)))
          WHERE consumer_status_id = ANY($1::text[])`,
        [Array.from({ length: 270 }, (_, index) => `limit_status_${index + 1}`)]
      );
      let largestResultBytes = 0;
      const measuredPool = {
        query: (...args) => pool.query(...args),
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (...args) => {
              const result = await client.query(...args);
              if (args[0].includes('SELECT data FROM adcp_reporting_consumer_statuses')) {
                largestResultBytes = Math.max(
                  largestResultBytes,
                  Buffer.byteLength(JSON.stringify(result.rows), 'utf8')
                );
              }
              return result;
            },
            release: error => client.release(error),
          };
        },
      };
      const measuredStore = newReportingLedgerStoreForTest(ledger, measuredPool, {
        acknowledgeIsolatedDatabase: true,
      });
      const baseline = process.memoryUsage().heapUsed;
      let peak = baseline;
      const sampler = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().heapUsed);
      }, 5);
      try {
        await assert.rejects(
          () => measuredStore.createSnapshot({ ...query, consumer_id: 'buyer' }),
          error =>
            error.code === 'REPORTING_LEDGER_CAPACITY_EXCEEDED' &&
            error.message === 'Reporting ledger snapshot exceeds the expanded byte limit'
        );
      } finally {
        clearInterval(sampler);
      }
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      assert.ok(largestResultBytes <= 8 * 1024 * 1024, `Largest hydrated batch was ${largestResultBytes} bytes`);
      assert.ok(peak - baseline <= 384 * 1024 * 1024, `Heap grew ${peak - baseline} bytes`);
      t.diagnostic(
        `Consumer status overflow fetched at most ${largestResultBytes} bytes per batch; peak heap growth ${peak - baseline} bytes`
      );
    });
  }
);
