const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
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
    const firstEnd = end - 99 * hour;
    const fixture = await createRowStorageFixture({
      store,
      now: firstEnd,
      periodEnd: new Date(firstEnd).toISOString(),
    });
    const { configuration, lease, revision } = fixture;
    // 76 configurations with 100 hourly periods and one with 99. Keep the walk on a single account.
    for (let i = 1; i <= 76; i++) {
      await store.putConfiguration({
        ...configuration,
        configurationId: `cfg_${i}`,
        delivery_config_id: `delivery_${i}`,
        semanticFingerprint: `configuration_${i}`,
        ...(i === 76 ? { supersededAt: new Date(end - hour).toISOString() } : {}),
      });
    }

    const obligations = await pool.query(
      `WITH periods AS (
         SELECT o.data, c.configuration_id, c.account_id, c.delivery_config_id,
                n % 100 AS ordinal, 'robl_size_' || n AS id,
                period_start + (n % 100) * interval '1 hour' AS starts,
                period_end + (n % 100) * interval '1 hour' AS ends
           FROM adcp_reporting_obligations o CROSS JOIN generate_series(1, 7698) n
           JOIN adcp_reporting_configurations c
             ON c.configuration_id = CASE WHEN n < 100 THEN o.configuration_id ELSE 'cfg_' || (n / 100) END
          WHERE obligation_id = $1
       )
       INSERT INTO adcp_reporting_obligations
         (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
          next_attempt_at, state, semantic_fingerprint, data, created_at)
       SELECT id, configuration_id, account_id, ordinal, starts, ends, ends, 'pending', id,
              data || jsonb_build_object(
                'configurationId', configuration_id, 'delivery_config_id', delivery_config_id,
                'reporting_obligation_id', id, 'periodOrdinal', ordinal, 'semanticFingerprint', id,
                'period', jsonb_build_object('start', starts, 'end', ends, 'sourceTimezone', 'UTC'),
                'expectedAt', ends, 'recoveryDeadlineAt', ends + interval '1 hour',
                'scopeResolvedAt', ends, 'nextAttemptAt', ends, 'createdAt', ends
              ), ends
         FROM periods`,
      [fixture.obligation.reporting_obligation_id]
    );
    assert.equal(obligations.rowCount, 7_698);

    for (let ordinal = 0; ordinal < 4; ordinal++) {
      const held =
        ordinal === 0
          ? lease
          : await store.claimObligation({
              owner: 'snapshot-test',
              reporting_obligation_id: `robl_size_${ordinal}`,
              now: new Date(end).toISOString(),
              leaseMilliseconds: 60_000,
            });
      const { period, reporting_obligation_id } = held.obligation;
      const record = revision(`rrev_size_${ordinal}`, 1, [{ ordinal }], {
        reporting_obligation_id,
        observedAt: period.end,
        dataThrough: period.end,
        sourceReadCutoffAt: period.end,
        createdAt: period.end,
      });
      record.wireRevision.period = { start: period.start, end: period.end, source_timezone: 'UTC' };
      await store.commitRevision(record, held);
    }

    // Two periods just before installation have statements but no corresponding obligation.
    const statuses = await pool.query(
      `WITH statements AS (
         SELECT n AS status_number, configuration_id, obligation_id, period_start, period_end
           FROM generate_series(4, 2492) n JOIN adcp_reporting_obligations ON obligation_id = 'robl_size_' || n
         UNION ALL
         SELECT n, $1::text, NULL, $2::timestamptz + n * interval '1 hour', $2::timestamptz + (n+1) * interval '1 hour'
           FROM generate_series(-2, -1) n
       )
       INSERT INTO adcp_reporting_consumer_statuses
         (account_id, consumer_id, consumer_status_id, chain_key, obligation_id, semantic_fingerprint, data, created_at)
       SELECT c.account_id, 'buyer', 'status_' || status_number, 'chain_' || status_number, obligation_id,
              'fingerprint_' || status_number, jsonb_strip_nulls(jsonb_build_object(
                'account_id', c.account_id, 'consumerId', 'buyer', 'reporting_status_id', 'status_' || status_number,
                'delivery_config_id', c.delivery_config_id, 'delivery_config_version', c.delivery_config_version,
                'report_definition_id', c.data->'report_definition_id', 'reporting_obligation_id', obligation_id,
                'period', jsonb_build_object('start', period_start, 'end', period_end, 'source_timezone', 'UTC'),
                'consumer_status', CASE WHEN obligation_id IS NULL THEN 'obligation_missing' ELSE 'revision_missing' END,
                'status_as_of', period_end, 'recorded_at', period_end
              )), period_end
         FROM statements JOIN adcp_reporting_configurations c USING (configuration_id)`,
      [configuration.configurationId, configuration.schedule.anchor]
    );
    assert.equal(statuses.rowCount, 2_491);

    const read = ledger.createReportingStatusHandler(store, { resolveConsumerId: () => 'buyer' });
    const { account } = configuration;
    const period = { start: new Date(firstEnd - 3 * hour).toISOString(), end: new Date(end).toISOString() };
    const query = { account, view: 'periods', period };
    const expected = new Set([
      fixture.obligation.reporting_obligation_id,
      ...Array.from({ length: 7698 }, (_, i) => `robl_size_${i + 1}`),
      ...Array.from({ length: 4 }, (_, i) => `rrev_size_${i}`),
      ...Array.from({ length: 2489 }, (_, i) => `status_${i + 4}`),
      'status_-2',
      'status_-1',
    ]);
    const started = performance.now();
    let snapshotId;
    let checkpoint;
    let cursor;
    let pages = 0;
    let statusOnlyPages = 0;
    const missing = [];
    do {
      const page = await read(
        { ...query, pagination: { max_results: 100, ...(cursor ? { cursor } : {}) } },
        { account }
      );
      snapshotId ??= page.ledger_snapshot_id;
      checkpoint ??= page.changes_checkpoint;
      assert.ok(snapshotId && checkpoint);
      assert.equal(page.ledger_snapshot_id, snapshotId);
      assert.equal(page.changes_checkpoint, checkpoint);
      assert.equal(page.pagination.total_count, 10_194);
      assert.equal(page.adjustments.length, 0);
      if (!page.periods.length && page.consumer_statuses.length) statusOnlyPages++;
      for (const status of page.consumer_statuses) {
        if (status.consumer_status === 'obligation_missing') {
          assert.equal(status.reporting_obligation_id, undefined);
          missing.push(status.reporting_status_id);
        }
      }
      const ids = [
        ...page.periods.map(row => row.reporting_obligation_id),
        ...page.revisions.map(row => row.reporting_revision_id),
        ...page.consumer_statuses.map(row => row.reporting_status_id),
      ];
      assert.ok(ids.length > 0);
      for (const id of ids) assert.ok(expected.delete(id), `Unexpected or repeated item: ${id}`);
      cursor = page.pagination.cursor;
      assert.equal(Boolean(cursor), page.pagination.has_more);
      pages++;
    } while (cursor);
    const elapsed = Math.round(performance.now() - started);
    assert.equal(expected.size, 0);
    assert.ok(statusOnlyPages > 0);
    assert.deepEqual(missing.sort(), ['status_-1', 'status_-2']);
    const delta = await read({ ...query, changes_after: checkpoint }, { account });
    assert.equal(delta.pagination.total_count, 0);
    const summary = await read({ account, view: 'summary', period }, { account });
    assert.equal(summary.obligation_counts.total, 7699);

    const stored = await pool.query(
      `SELECT byte_count, data->>'payload' AS payload FROM adcp_reporting_snapshots WHERE snapshot_id = $1`,
      [snapshotId]
    );
    const first = await store.readSnapshotPage(snapshotId, account.account_id, undefined, 1);
    const expanded = Buffer.byteLength(JSON.stringify(first.snapshot));
    const gzipBytes = stored.rows[0].payload ? Buffer.byteLength(stored.rows[0].payload, 'base64') : undefined;
    t.diagnostic(
      `${pages} pages in ${elapsed} ms, ${stored.rows[0].byte_count} stored bytes, ${expanded} expanded bytes${gzipBytes ? `, ${gzipBytes} gzip bytes` : ''}`
    );

    await t.test('rejects 10,001 revisions rather than returning a truncated page', async () => {
      await pool.query(
        `INSERT INTO adcp_reporting_revisions
           (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
         SELECT 'overflow_' || n, $1, n, 'snapshot', 'snapshot', repeat('a', 64), '{}'::jsonb, clock_timestamp()
           FROM generate_series(2, 9998) n`,
        [fixture.obligation.reporting_obligation_id]
      );
      await assert.rejects(
        () => read(query, { account }),
        error => error.cause?.message === 'Reporting ledger snapshot exceeds the revision limit'
      );
    });

    await t.test('rejects a stored snapshot over 8 MiB even with few items', async () => {
      // Use incompressible evidence and a period outside the revision overflow above.
      await pool.query(
        `UPDATE adcp_reporting_configurations
            SET data = jsonb_set(data, '{sourceScope,evidence}', to_jsonb($2::text))
          WHERE configuration_id = $1`,
        [configuration.configurationId, randomBytes(7 * 1024 * 1024).toString('base64')]
      );
      const lastHour = { start: new Date(end - hour).toISOString(), end: period.end };
      await assert.rejects(
        () => read({ ...query, period: lastHour }, { account }),
        error => (error.cause ?? error).message === 'Reporting ledger snapshot exceeds the byte limit'
      );
    });
  }
);
