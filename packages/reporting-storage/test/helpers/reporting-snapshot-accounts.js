'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before } = require('node:test');
const { createGzip } = require('node:zlib');
const { Pool } = require('pg');
const { reportingLedgerMigrationForTest } = require('./reporting-row-storage-mode.js');

const databaseUrl = process.env.REPORTING_LEDGER_PG_URL;
const skip = !databaseUrl && 'PostgreSQL URL not set';
const MiB = 1024 * 1024;
const PERIOD_MILLISECONDS = 300_000;
const GZIP_FORMAT = 'reporting-ledger-gzip-base64-v1';
const SHARDS_FORMAT = 'reporting-ledger-shards-v1';

async function deflateRepeated(prefix, filler, repeats, suffix) {
  const gzip = createGzip();
  const chunks = [];
  gzip.on('data', chunk => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    gzip.on('end', resolve);
    gzip.on('error', reject);
  });
  gzip.write(prefix);
  for (let index = 0; index < repeats; index++) {
    if (!gzip.write(filler)) await new Promise(resolve => gzip.once('drain', resolve));
  }
  gzip.end(suffix);
  await finished;
  return JSON.stringify({ storageFormat: GZIP_FORMAT, payload: Buffer.concat(chunks).toString('base64') });
}

const unavailable = error => error.name === 'ReportingLedgerSnapshotUnavailableError';
const plain = value => JSON.parse(JSON.stringify(value));

function snapshotDatabase(name) {
  const schema = `${name}_${process.pid}`;
  const database = {};
  let bootstrap;
  let request;

  before(async () => {
    database.ledger = require('./ledger.js');
    request = require('@adcp/sdk/reporting/source').redactedReportingSourceRequestV1();
    bootstrap = new Pool({ connectionString: databaseUrl });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    database.pool = new Pool({ connectionString: databaseUrl, options: `-c search_path="${schema}"` });
    await database.pool.query(reportingLedgerMigrationForTest(database.ledger));
    database.store = new database.ledger.PostgresReportingLedgerStore(database.pool, {
      acknowledgeIsolatedDatabase: true,
    });
  });

  after(async () => {
    if (database.pool) await database.pool.end();
    if (bootstrap) {
      await bootstrap.query(`DROP SCHEMA "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  async function seedAccount({
    count,
    issueCount = 0,
    constituentCount = 1,
    constituentPadding = 0,
    uniqueHexCharacters = 0,
  }) {
    const accountId = `compression-${randomUUID()}`;
    const configurationId = `configuration-${accountId}`;
    const anchor = new Date(Date.now() - count * PERIOD_MILLISECONDS - 60_000).toISOString();
    const end = new Date(Date.parse(anchor) + count * PERIOD_MILLISECONDS).toISOString();
    const firstEnd = new Date(Date.parse(anchor) + PERIOD_MILLISECONDS).toISOString();
    const constituents = Array.from({ length: constituentCount }, (_, index) => ({
      ...request.coverage.constituents[0],
      constituentId: `constituent-${index}-${randomUUID()}`,
      mediaBuyId: `media-buy-${index}-${randomUUID()}`,
    }));
    const mediaBuyIds = constituents.map(value => value.mediaBuyId);
    const schedule = {
      anchor,
      periodMilliseconds: PERIOD_MILLISECONDS,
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
      constituents,
      mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule,
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      installedAt: anchor,
      semanticFingerprint: configurationId,
    };
    await database.store.putConfiguration(configuration);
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
      period: { start: anchor, end: firstEnd, sourceTimezone: 'UTC' },
      schedule,
      scopeResolvedAt: firstEnd,
      coverage: {
        status: 'full',
        evaluatedAt: anchor,
        mediaBuyIds,
        fullyCoveredMediaBuyIds: mediaBuyIds,
        partiallyCoveredMediaBuyIds: [],
        unsupportedMediaBuyIds: [],
        unknownMediaBuyIds: [],
      },
      requestedMetrics: configuration.requestedMetrics,
      requestedDimensions: configuration.requestedDimensions,
      constituents,
      mediaBuyIds,
      sourceSettings: configuration.sourceSettings,
      contract: configuration.contract,
      expectedAt: firstEnd,
      recoveryDeadlineAt: new Date(Date.parse(firstEnd) + 3_600_000).toISOString(),
      publicationOffsets: [],
      state: 'pending',
      nextAttemptAt: '2099-01-01T00:00:00.000Z',
      attemptCount: 0,
      semanticFingerprint: `${accountId}-0`,
      createdAt: anchor,
    };
    await database.store.putObligation(obligation);
    const padding = 'p'.repeat(constituentPadding);
    await database.pool.query(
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
    if (constituentPadding) {
      await database.pool.query(
        `UPDATE adcp_reporting_obligations
            SET data = jsonb_set(data, '{sourceSettings,padding}', to_jsonb($2::text))
          WHERE account_id = $1`,
        [accountId, padding]
      );
    }
    if (uniqueHexCharacters) {
      await database.pool.query(
        `UPDATE adcp_reporting_obligations o
            SET data = jsonb_set(o.data, '{sourceSettings,evidence}', to_jsonb(
                  (SELECT string_agg(md5(random()::text || o.obligation_id || part), '')
                     FROM generate_series(1, $2::integer / 32) part)))
          WHERE o.account_id = $1`,
        [accountId, uniqueHexCharacters]
      );
    }
    if (issueCount) {
      await database.pool.query(
        `INSERT INTO adcp_reporting_issues (issue_id, obligation_id, data, observed_at)
         SELECT $1 || '-issue-' || n, $1 || '-' || (n % $4::integer),
                jsonb_build_object(
                  'issueId', $1 || '-issue-' || n,
                  'reporting_obligation_id', $1 || '-' || (n % $4::integer),
                  'code', CASE WHEN n < $4::integer THEN 'REPORT_OVERDUE' ELSE 'SOURCE_UNAVAILABLE' END,
                  'severity', 'action_required',
                  'responsibleParty', 'seller',
                  'recommendedAction', 'contact_seller',
                  'detail', jsonb_build_object('evidence', md5(random()::text)),
                  'openedAt', $2::text),
                $2::timestamptz
           FROM generate_series(0, $3::integer - 1) n`,
        [accountId, anchor, issueCount, count]
      );
    }
    await database.pool.query('ANALYZE');
    const period = { start: anchor, end };
    return {
      accountId,
      account: configuration.account,
      period,
      query: { account_id: accountId, view: 'periods', period },
      count,
    };
  }

  function statusReader(seeded, ledgerStore = database.store) {
    const handler = database.ledger.createReportingStatusHandler(ledgerStore);
    return cursor =>
      handler(
        {
          account: seeded.account,
          view: 'periods',
          period: seeded.period,
          pagination: { max_results: 100, ...(cursor ? { cursor } : {}) },
        },
        { account: seeded.account }
      );
  }

  function otherProcess(record = () => {}) {
    const recordingPool = {
      query: (sql, values) => {
        record(sql);
        return database.pool.query(sql, values);
      },
      connect: async () => {
        const client = await database.pool.connect();
        return {
          query: (sql, values) => {
            record(sql);
            return client.query(sql, values);
          },
          release: error => client.release(error),
        };
      },
    };
    return new database.ledger.PostgresReportingLedgerStore(recordingPool, { acknowledgeIsolatedDatabase: true });
  }

  async function storedSnapshot(snapshotId) {
    const root = await database.pool.query(
      `SELECT data, byte_count::float8 AS byte_count FROM adcp_reporting_snapshots WHERE snapshot_id = $1`,
      [snapshotId]
    );
    const shards = await database.pool.query(
      `SELECT ordinal, data, byte_count::float8 AS byte_count FROM adcp_reporting_snapshot_shards
        WHERE snapshot_id = $1 ORDER BY ordinal`,
      [snapshotId]
    );
    return { root: root.rows[0], shards: shards.rows };
  }

  async function replaceStored(snapshotId, root, shards = []) {
    await database.pool.query('UPDATE adcp_reporting_snapshots SET data = $2::jsonb WHERE snapshot_id = $1', [
      snapshotId,
      root,
    ]);
    await database.pool.query('DELETE FROM adcp_reporting_snapshot_shards WHERE snapshot_id = $1', [snapshotId]);
    for (const [ordinal, data] of shards.entries()) {
      await database.pool.query(
        `INSERT INTO adcp_reporting_snapshot_shards (snapshot_id, ordinal, data, byte_count)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [snapshotId, ordinal, data, Buffer.byteLength(data, 'utf8')]
      );
    }
  }
  async function walk(read, pages) {
    const responses = [];
    let cursor;
    do {
      const response = await read(cursor);
      assert.equal(response.status, 'completed', response.errors?.[0]?.message);
      responses.push(response);
      cursor = response.pagination.cursor;
    } while (cursor && responses.length < pages);
    return responses;
  }

  return Object.assign(database, {
    seedAccount,
    statusReader,
    otherProcess,
    storedSnapshot,
    replaceStored,
    walk,
  });
}

module.exports = {
  GZIP_FORMAT,
  MiB,
  SHARDS_FORMAT,
  deflateRepeated,
  plain,
  skip,
  snapshotDatabase,
  unavailable,
};
