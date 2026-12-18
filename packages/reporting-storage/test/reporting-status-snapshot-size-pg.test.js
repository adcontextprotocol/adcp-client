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
  'get_reporting_status pages 7,699 obligations, four revisions and 2,491 consumer statuses on one account',
  { skip: !connectionString && 'PostgreSQL URL not set' },
  async t => {
    const ledger = require('./helpers/ledger.js');
    const schema = `adcp_reporting_status_size_${process.pid}`;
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

    const hour = 3_600_000;
    const end = Math.floor(Date.now() / hour) * hour;
    const firstEnd = end - 7_698 * hour;
    const fixture = await createRowStorageFixture({
      store,
      now: firstEnd,
      periodEnd: new Date(firstEnd).toISOString(),
    });
    const { configuration, lease, revision } = fixture;
    for (let n = 1; n <= 4; n++) {
      await store.commitRevision(
        revision(
          `rrev_size_${n}`,
          n,
          [{ ordinal: n }],
          n > 1 ? { supersedes_reporting_revision_id: `rrev_size_${n - 1}` } : {}
        ),
        lease
      );
    }

    // Expand the first hourly obligation in bulk. Each missing-revision statement names a distinct later period.
    const obligations = await pool.query(
      `WITH periods AS (
         SELECT o.*, n, 'robl_size_' || n AS id, period_start + n * interval '1 hour' AS starts,
                period_end + n * interval '1 hour' AS ends
           FROM adcp_reporting_obligations o CROSS JOIN generate_series(1, 7698) n
          WHERE obligation_id = $1
       )
       INSERT INTO adcp_reporting_obligations
         (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
          next_attempt_at, state, semantic_fingerprint, data, created_at)
       SELECT id, configuration_id, account_id, n, starts, ends, ends, 'pending', id,
              data || jsonb_build_object(
                'reporting_obligation_id', id, 'periodOrdinal', n, 'semanticFingerprint', id,
                'period', jsonb_build_object('start', starts, 'end', ends, 'sourceTimezone', 'UTC'),
                'expectedAt', ends, 'recoveryDeadlineAt', ends + interval '1 hour',
                'scopeResolvedAt', ends, 'nextAttemptAt', ends, 'createdAt', ends
              ), ends
         FROM periods`,
      [fixture.obligation.reporting_obligation_id]
    );
    assert.equal(obligations.rowCount, 7_698);

    const statuses = await pool.query(
      `INSERT INTO adcp_reporting_consumer_statuses
         (account_id, consumer_id, consumer_status_id, chain_key, obligation_id, semantic_fingerprint, data, created_at)
       SELECT account_id, 'buyer', 'status_' || period_ordinal, obligation_id, obligation_id, obligation_id,
              jsonb_build_object(
                'account_id', account_id, 'consumerId', 'buyer', 'reporting_status_id', 'status_' || period_ordinal,
                'delivery_config_id', data->'delivery_config_id', 'delivery_config_version', data->'delivery_config_version',
                'report_definition_id', data->'report_definition_id', 'reporting_obligation_id', obligation_id,
                'period', jsonb_build_object('start', period_start, 'end', period_end, 'source_timezone', 'UTC'),
                'consumer_status', 'revision_missing', 'status_as_of', period_end, 'recorded_at', period_end
              ), period_end
         FROM adcp_reporting_obligations WHERE configuration_id = $1 AND period_ordinal BETWEEN 1 AND 2491`,
      [configuration.configurationId]
    );
    assert.equal(statuses.rowCount, 2_491);

    const read = ledger.createReportingStatusHandler(store, { resolveConsumerId: () => 'buyer' });
    const { account } = configuration;
    // The last 194 periods add obligations only. Both windows include all revisions and consumer statements.
    for (const [until, total] of [
      [end - 194 * hour, 10_000],
      [end, 10_194],
    ]) {
      const page = await read(
        {
          account,
          view: 'periods',
          period: { start: configuration.schedule.anchor, end: new Date(until).toISOString() },
          pagination: { max_results: 10 },
        },
        { account }
      );
      assert.equal(page.pagination.total_count, total);
      assert.equal(page.pagination.has_more, true);
      assert.equal(page.revisions.length, 4);
      assert.equal(page.periods[1].current_consumer_status_id, 'status_1');
    }
  }
);
