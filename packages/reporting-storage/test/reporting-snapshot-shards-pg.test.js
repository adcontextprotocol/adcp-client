const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const { Pool } = require('pg');
const { reportingLedgerMigrationForTest } = require('./helpers/reporting-row-storage-mode.js');

const databaseUrl = process.env.REPORTING_LEDGER_PG_URL;
const schema = `adcp_snapshot_shards_${process.pid}`;
let bootstrap;
let pool;
let store;
let ledger;

before(async () => {
  if (!databaseUrl) return;
  ledger = require('./helpers/ledger.js');
  bootstrap = new Pool({ connectionString: databaseUrl });
  await bootstrap.query(`CREATE SCHEMA "${schema}"`);
  pool = new Pool({ connectionString: databaseUrl, options: `-c search_path="${schema}"` });
  await pool.query(reportingLedgerMigrationForTest(ledger));
  store = new ledger.PostgresReportingLedgerStore(pool, { acknowledgeIsolatedDatabase: true });
});

after(async () => {
  if (pool) await pool.end();
  if (bootstrap) {
    await bootstrap.query(`DROP SCHEMA "${schema}" CASCADE`);
    await bootstrap.end();
  }
});

test(
  'large issue and obligation snapshots stay stable through consumer pagination and replay',
  {
    skip: !databaseUrl && 'PostgreSQL URL not set',
    timeout: 600_000,
  },
  async t => {
    const source = require('@adcp/sdk/reporting/source');
    const { loadReportingLedger } = require('@adcp/sdk');
    const request = source.redactedReportingSourceRequestV1();
    const accountId = `shards-${randomUUID()}`;
    const configurationId = `configuration-${randomUUID()}`;
    const periodMilliseconds = 300_000;
    const count = 10_002;
    const anchor = new Date(Date.now() - count * periodMilliseconds - 60_000).toISOString();
    const periodEnd = new Date(Date.parse(anchor) + count * periodMilliseconds).toISOString();
    const schedule = {
      anchor,
      periodMilliseconds,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 3_600_000,
    };
    const configuration = {
      configurationId,
      account: { account_id: accountId },
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule,
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      installedAt: anchor,
      semanticFingerprint: configurationId,
    };
    await store.putConfiguration(configuration);
    const obligation = {
      reporting_obligation_id: `${accountId}-0`,
      configurationId,
      account: configuration.account,
      sourceScope: configuration.sourceScope,
      delivery_config_id: configuration.delivery_config_id,
      delivery_config_version: configuration.delivery_config_version,
      periodOrdinal: 0,
      offeringId: configuration.offeringId,
      report_definition_id: configuration.report_definition_id,
      feedPurpose: configuration.feedPurpose,
      requiredFinality: configuration.requiredFinality,
      period: {
        start: anchor,
        end: new Date(Date.parse(anchor) + periodMilliseconds).toISOString(),
        sourceTimezone: 'UTC',
      },
      schedule,
      scopeResolvedAt: new Date(Date.parse(anchor) + periodMilliseconds).toISOString(),
      coverage: {
        status: 'full',
        evaluatedAt: anchor,
        mediaBuyIds: request.coverage.mediaBuyIds,
        fullyCoveredMediaBuyIds: request.coverage.mediaBuyIds,
        partiallyCoveredMediaBuyIds: [],
        unsupportedMediaBuyIds: [],
        unknownMediaBuyIds: [],
      },
      requestedMetrics: configuration.requestedMetrics,
      requestedDimensions: configuration.requestedDimensions,
      constituents: configuration.constituents,
      mediaBuyIds: configuration.mediaBuyIds,
      sourceSettings: configuration.sourceSettings,
      contract: configuration.contract,
      expectedAt: new Date(Date.parse(anchor) + periodMilliseconds).toISOString(),
      recoveryDeadlineAt: new Date(Date.parse(anchor) + periodMilliseconds + 3_600_000).toISOString(),
      publicationOffsets: [],
      state: 'pending',
      nextAttemptAt: '2099-01-01T00:00:00.000Z',
      attemptCount: 0,
      semanticFingerprint: `${accountId}-0`,
      createdAt: anchor,
    };
    await store.putObligation(obligation);
    await pool.query(
      `INSERT INTO adcp_reporting_obligations
       (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
        next_attempt_at, state, semantic_fingerprint, data, created_at)
     SELECT $1 || '-' || ordinal, $2, $1, ordinal,
            $3::timestamptz + ordinal * INTERVAL '5 minutes',
            $3::timestamptz + (ordinal + 1) * INTERVAL '5 minutes',
            '2099-01-01T00:00:00Z', 'pending', $1 || '-' || ordinal,
            $4::jsonb || jsonb_build_object(
              'reporting_obligation_id', $1 || '-' || ordinal,
              'periodOrdinal', ordinal,
              'period', jsonb_build_object(
                'start', to_char($3::timestamptz + ordinal * INTERVAL '5 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'end', to_char($3::timestamptz + (ordinal + 1) * INTERVAL '5 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                'sourceTimezone', 'UTC'),
              'semanticFingerprint', $1 || '-' || ordinal),
            clock_timestamp()
       FROM generate_series(1, $5::integer - 1) ordinal`,
      [accountId, configurationId, anchor, JSON.stringify(obligation), count]
    );
    await pool.query(
      `INSERT INTO adcp_reporting_issues (issue_id, obligation_id, data, observed_at)
     SELECT $1 || '-issue-' || ordinal, $1 || '-' || ordinal,
            jsonb_build_object(
              'issueId', $1 || '-issue-' || ordinal,
              'reporting_obligation_id', $1 || '-' || ordinal,
              'code', 'REPORT_OVERDUE',
              'severity', 'action_required',
              'responsibleParty', 'seller',
              'recommendedAction', 'contact_seller',
              'detail', jsonb_build_object('evidence', $4::text),
              'openedAt', $2::text),
            $2::timestamptz
       FROM generate_series(0, $3::integer - 1) ordinal`,
      [accountId, anchor, count, 'e'.repeat(1024)]
    );
    const query = { account_id: accountId, view: 'periods', period: { start: anchor, end: periodEnd } };
    const snapshot = await store.createSnapshot(query);
    assert.equal(snapshot.obligations.length, count);
    assert.equal(snapshot.issues.length, count);
    const root = await pool.query('SELECT data, byte_count FROM adcp_reporting_snapshots WHERE snapshot_id = $1', [
      snapshot.snapshotId,
    ]);
    assert.equal(root.rows[0].data.storageFormat, 'reporting-ledger-shards-v1');
    const shards = await pool.query(
      'SELECT ordinal, byte_count FROM adcp_reporting_snapshot_shards WHERE snapshot_id = $1 ORDER BY ordinal',
      [snapshot.snapshotId]
    );
    assert.ok(shards.rows.length > 1);
    assert.ok(shards.rows.every(shard => Number(shard.byte_count) <= 8 * 1024 * 1024));
    assert.ok(Number(root.rows[0].byte_count) <= 128 * 1024 * 1024);
    const first = await store.readSnapshotPage(snapshot.snapshotId, accountId, undefined, 500);
    const handler = ledger.createReportingStatusHandler(store);
    const statusRequest = {
      account: configuration.account,
      view: 'periods',
      period: query.period,
      pagination: { max_results: 100 },
    };
    const firstStatus = await handler(statusRequest, { account: configuration.account });
    await pool.query('DELETE FROM adcp_reporting_issues WHERE issue_id = $1', [`${accountId}-issue-100`]);
    const replay = await store.readSnapshotPage(snapshot.snapshotId, accountId, undefined, 500);
    assert.deepEqual(replay, first);
    const nextRequest = { ...statusRequest, pagination: { max_results: 100, cursor: firstStatus.pagination.cursor } };
    const nextStatus = await handler(nextRequest, { account: configuration.account });
    assert.deepEqual(await handler(nextRequest, { account: configuration.account }), nextStatus);
    assert.equal(nextStatus.ledger_snapshot_id, firstStatus.ledger_snapshot_id);
    assert.equal(nextStatus.ledger_as_of, firstStatus.ledger_as_of);
    assert.equal(nextStatus.pagination.total_count, firstStatus.pagination.total_count);
    assert.ok(nextStatus.periods.some(item => item.issues.some(issue => issue.issue_id === `${accountId}-issue-100`)));
    const client = {
      getReportingStatus: request => handler(request, { account: configuration.account }),
    };
    const loaded = await loadReportingLedger(client, { account: configuration.account, period: query.period }, 0, {
      maxLoadMs: 600_000,
    });
    assert.equal(loaded.obligations.length, count);
    assert.equal(
      loaded.obligations.filter(item =>
        item.issues.some(
          issue => issue.issue_id === `${accountId}-issue-${item.reporting_obligation_id.split('-').at(-1)}`
        )
      ).length,
      count - 1
    );
    await pool.query('DELETE FROM adcp_reporting_snapshots WHERE account_id = $1', [accountId]);
    await pool.query(
      `UPDATE adcp_reporting_configurations
        SET data = jsonb_set(data, '{sourceScope,shardEvidence}', to_jsonb($2::text))
      WHERE configuration_id = $1`,
      [configurationId, 'b'.repeat(8 * 1024 * 1024 - 16_384)]
    );
    const nearLimit = await store.createSnapshot(query);
    const nearLimitShards = await pool.query(
      'SELECT byte_count FROM adcp_reporting_snapshot_shards WHERE snapshot_id = $1',
      [nearLimit.snapshotId]
    );
    assert.ok(nearLimitShards.rows.some(shard => Number(shard.byte_count) > 8 * 1024 * 1024 - 32_768));
    await pool.query(
      `UPDATE adcp_reporting_configurations
        SET data = jsonb_set(data, '{sourceScope,shardEvidence}', to_jsonb($2::text))
      WHERE configuration_id = $1`,
      [configurationId, 'b'.repeat(8 * 1024 * 1024)]
    );
    await assert.rejects(() => store.createSnapshot(query), /snapshot exceeds the byte limit/);
    await pool.query(
      `UPDATE adcp_reporting_configurations
        SET data = data #- '{sourceScope,shardEvidence}'
        WHERE configuration_id = $1`,
      [configurationId]
    );
    let largestResultBytes = 0;
    const measuredPool = {
      query: (...args) => pool.query(...args),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (...args) => {
            const result = await client.query(...args);
            if (args[0].includes('SELECT data FROM adcp_reporting_')) {
              largestResultBytes = Math.max(largestResultBytes, Buffer.byteLength(JSON.stringify(result.rows), 'utf8'));
            }
            return result;
          },
          release: error => client.release(error),
        };
      },
    };
    const measuredStore = new ledger.PostgresReportingLedgerStore(measuredPool, { acknowledgeIsolatedDatabase: true });
    const assertBoundedOverflow = async source => {
      largestResultBytes = 0;
      const baseline = process.memoryUsage().heapUsed;
      let peak = baseline;
      const sampler = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().heapUsed);
      }, 5);
      try {
        await assert.rejects(
          () => measuredStore.createSnapshot(query),
          error => {
            const cause = error.cause ?? error;
            assert.equal(cause.message, 'Reporting ledger snapshot exceeds the expanded byte limit');
            return true;
          }
        );
      } finally {
        clearInterval(sampler);
      }
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      assert.ok(largestResultBytes <= 8 * 1024 * 1024, `${source} result held ${largestResultBytes} bytes`);
      assert.ok(peak - baseline <= 384 * 1024 * 1024, `${source} heap grew ${peak - baseline} bytes`);
      process.stdout.write(
        `${source} overflow: largest result ${largestResultBytes} bytes; peak heap growth ${peak - baseline} bytes\n`
      );
    };
    await t.test('obligation fetch rejects a source above 128 MiB with bounded memory', async () => {
      await pool.query(
        `UPDATE adcp_reporting_obligations
          SET data = data || jsonb_build_object('oversizedEvidence', repeat('o', 1048576))
          WHERE obligation_id = ANY($1::text[])`,
        [Array.from({ length: 160 }, (_, index) => `${accountId}-${index}`)]
      );
      try {
        await assertBoundedOverflow('obligation');
      } finally {
        await pool.query(
          `UPDATE adcp_reporting_obligations
            SET data = data - 'oversizedEvidence'
            WHERE obligation_id = ANY($1::text[])`,
          [Array.from({ length: 160 }, (_, index) => `${accountId}-${index}`)]
        );
      }
    });
    await t.test('issue fetch rejects a source above 128 MiB with bounded memory', async () => {
      await pool.query(
        `UPDATE adcp_reporting_issues
          SET data = jsonb_set(data, '{detail,evidence}', to_jsonb(repeat('i', 1048576)))
          WHERE issue_id = ANY($1::text[])`,
        [Array.from({ length: 160 }, (_, index) => `${accountId}-issue-${index}`)]
      );
      await assertBoundedOverflow('issue');
    });
  }
);
