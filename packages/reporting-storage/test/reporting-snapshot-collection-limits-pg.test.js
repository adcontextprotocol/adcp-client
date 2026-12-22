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
  'reporting snapshots bound revisions, adjustments, and consumer statuses at 10,000',
  {
    skip: !connectionString && 'PostgreSQL URL not set',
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
      await assert.rejects(
        () => store.createSnapshot(query),
        error => error.cause?.message === 'Reporting ledger snapshot exceeds the revision limit'
      );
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
      await assert.rejects(
        () => store.createSnapshot(query),
        error => error.cause?.message === 'Reporting ledger snapshot exceeds the adjustment limit'
      );
      await pool.query('DELETE FROM adcp_reporting_adjustments');
    });

    await t.test('consumer statuses', async () => {
      const statusQuery = { ...query, consumer_id: 'buyer' };
      await pool.query(
        `INSERT INTO adcp_reporting_consumer_statuses
         (account_id, consumer_id, consumer_status_id, chain_key, obligation_id, semantic_fingerprint, data, created_at)
       SELECT $1, 'buyer', 'limit_status_' || n, 'limit_chain_' || n, $2, 'fingerprint_' || n,
              jsonb_build_object('reporting_status_id', 'limit_status_' || n,
                'delivery_config_id', $3::text, 'delivery_config_version', $4::integer,
                'period', jsonb_build_object('start', $5::text, 'end', $6::text)),
              clock_timestamp()
         FROM generate_series(1, 10000) n`,
        [
          configuration.account.account_id,
          obligation.reporting_obligation_id,
          configuration.delivery_config_id,
          configuration.delivery_config_version,
          obligation.period.start,
          obligation.period.end,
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
      await assert.rejects(
        () => store.createSnapshot(statusQuery),
        error => error.cause?.message === 'Reporting ledger snapshot exceeds the consumer status limit'
      );
      await assert.rejects(
        () => store.createSnapshot({ ...statusQuery, changes_after: snapshot.changesCheckpoint }),
        error => error.cause?.message === 'Reporting ledger snapshot exceeds the consumer status projection limit'
      );
    });
  }
);
