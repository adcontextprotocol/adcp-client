'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, describe, test } = require('node:test');
const { createGzip, gunzipSync, gzipSync } = require('node:zlib');
const { Pool } = require('pg');
const { reportingLedgerMigrationForTest } = require('./helpers/reporting-row-storage-mode.js');
const writtenBy037 = require('./fixtures/reporting-snapshot-0.3.7.json');

const databaseUrl = process.env.REPORTING_LEDGER_PG_URL;
const skip = !databaseUrl && 'PostgreSQL URL not set';
const schema = `adcp_snapshot_compression_${process.pid}`;
const MiB = 1024 * 1024;
const PERIOD_MILLISECONDS = 300_000;
const GZIP_FORMAT = 'reporting-ledger-gzip-base64-v1';
const SHARDS_FORMAT = 'reporting-ledger-shards-v1';

function inflate(data) {
  assert.equal(data.storageFormat, GZIP_FORMAT);
  return JSON.parse(gunzipSync(Buffer.from(data.payload, 'base64')).toString('utf8'));
}

function deflate(content) {
  return JSON.stringify({ storageFormat: GZIP_FORMAT, payload: gzipSync(content).toString('base64') });
}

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

describe('compressed reporting status snapshots', { skip, timeout: 600_000 }, () => {
  let bootstrap;
  let pool;
  let store;
  let ledger;
  let request;

  before(async () => {
    ledger = require('./helpers/ledger.js');
    request = require('@adcp/sdk/reporting/source').redactedReportingSourceRequestV1();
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
    await store.putObligation(obligation);
    const padding = 'p'.repeat(constituentPadding);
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
    if (constituentPadding) {
      await pool.query(
        `UPDATE adcp_reporting_obligations
            SET data = jsonb_set(data, '{sourceSettings,padding}', to_jsonb($2::text))
          WHERE account_id = $1`,
        [accountId, padding]
      );
    }
    if (uniqueHexCharacters) {
      await pool.query(
        `UPDATE adcp_reporting_obligations o
            SET data = jsonb_set(o.data, '{sourceSettings,evidence}', to_jsonb(
                  (SELECT string_agg(md5(random()::text || o.obligation_id || part), '')
                     FROM generate_series(1, $2::integer / 32) part)))
          WHERE o.account_id = $1`,
        [accountId, uniqueHexCharacters]
      );
    }
    if (issueCount) {
      await pool.query(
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
    await pool.query('ANALYZE');
    const period = { start: anchor, end };
    return {
      accountId,
      account: configuration.account,
      period,
      query: { account_id: accountId, view: 'periods', period },
      count,
    };
  }

  function statusReader(seeded, ledgerStore = store) {
    const handler = ledger.createReportingStatusHandler(ledgerStore);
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
        return pool.query(sql, values);
      },
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql, values) => {
            record(sql);
            return client.query(sql, values);
          },
          release: error => client.release(error),
        };
      },
    };
    return new ledger.PostgresReportingLedgerStore(recordingPool, { acknowledgeIsolatedDatabase: true });
  }

  async function storedSnapshot(snapshotId) {
    const root = await pool.query(
      `SELECT data, byte_count::float8 AS byte_count FROM adcp_reporting_snapshots WHERE snapshot_id = $1`,
      [snapshotId]
    );
    const shards = await pool.query(
      `SELECT ordinal, data, byte_count::float8 AS byte_count FROM adcp_reporting_snapshot_shards
        WHERE snapshot_id = $1 ORDER BY ordinal`,
      [snapshotId]
    );
    return { root: root.rows[0], shards: shards.rows };
  }

  async function replaceStored(snapshotId, root, shards = []) {
    await pool.query('UPDATE adcp_reporting_snapshots SET data = $2::jsonb WHERE snapshot_id = $1', [snapshotId, root]);
    await pool.query('DELETE FROM adcp_reporting_snapshot_shards WHERE snapshot_id = $1', [snapshotId]);
    for (const [ordinal, data] of shards.entries()) {
      await pool.query(
        `INSERT INTO adcp_reporting_snapshot_shards (snapshot_id, ordinal, data, byte_count)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [snapshotId, ordinal, data, Buffer.byteLength(data, 'utf8')]
      );
    }
  }

  test('a 5,500-obligation account reads four times inside snapshot retention', async t => {
    const seeded = await seedAccount({ count: 5_500, constituentCount: 9 });
    const read = statusReader(seeded);
    const snapshotIds = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await read();
      assert.equal(response.status, 'completed', response.errors?.[0]?.message);
      assert.equal(response.pagination.total_count, seeded.count);
      snapshotIds.push(response.ledger_snapshot_id);
    }
    let counted = 0;
    for (const snapshotId of snapshotIds) {
      const stored = await storedSnapshot(snapshotId);
      assert.equal(stored.root.data.storageFormat, GZIP_FORMAT);
      assert.equal(stored.shards.length, 0);
      assert.equal(stored.root.byte_count, Buffer.byteLength(JSON.stringify(stored.root.data), 'utf8'));
      counted += stored.root.byte_count;
    }
    t.diagnostic(`four snapshots count ${counted} stored bytes`);
    assert.ok(counted < 16 * MiB, `four snapshots count ${counted} bytes`);
  });

  test('a process reads a stored snapshot at most once while it walks the pages', async () => {
    const seeded = await seedAccount({ count: 350 });
    let contentReads = 0;
    const record = sql => {
      if (/^\s*SELECT[\s\S]*\bdata\b[\s\S]*FROM adcp_reporting_snapshot/.test(sql)) contentReads++;
    };
    const walkFrom = async (ledgerStore, first) => {
      const read = statusReader(seeded, ledgerStore);
      const seen = [];
      let response = first;
      while (true) {
        assert.equal(response.status, 'completed', response.errors?.[0]?.message);
        seen.push(...response.periods.map(period => period.reporting_obligation_id));
        if (!response.pagination.cursor) return seen;
        response = await read(response.pagination.cursor);
      }
    };

    const author = otherProcess(record);
    const first = await statusReader(seeded, author)();
    assert.equal(new Set(await walkFrom(author, first)).size, seeded.count);
    assert.equal(contentReads, 0);

    assert.equal(new Set(await walkFrom(otherProcess(record), first)).size, seeded.count);
    assert.equal(contentReads, 1);
  });

  test('a held snapshot stays private to its account and ends with its retention', async () => {
    const seeded = await seedAccount({ count: 3 });
    const other = await seedAccount({ count: 3 });
    const expiring = await store.createSnapshot(seeded.query);
    const deleted = await store.createSnapshot(seeded.query);
    for (const { snapshotId } of [expiring, deleted]) {
      const page = await store.readSnapshotPage(snapshotId, seeded.accountId, undefined, 1);
      await assert.rejects(() => store.readSnapshotPage(snapshotId, other.accountId, undefined, 1), unavailable);
      await assert.rejects(() => store.readSnapshotPage(snapshotId, other.accountId, page.nextCursor, 1), unavailable);
    }
    await pool.query(
      `UPDATE adcp_reporting_snapshots SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE snapshot_id = $1`,
      [expiring.snapshotId]
    );
    await assert.rejects(
      () => store.readSnapshotPage(expiring.snapshotId, seeded.accountId, undefined, 1),
      unavailable
    );
    await pool.query('DELETE FROM adcp_reporting_snapshots WHERE snapshot_id = $1', [deleted.snapshotId]);
    await assert.rejects(() => store.readSnapshotPage(deleted.snapshotId, seeded.accountId, undefined, 1), unavailable);
  });

  test('a caller cannot change what a later page sees', async () => {
    const seeded = await seedAccount({ count: 3 });
    const snapshot = await store.createSnapshot(seeded.query);
    const first = await store.readSnapshotPage(snapshot.snapshotId, seeded.accountId, undefined, 3);
    first.snapshot.obligations.reverse();
    first.snapshot.obligations.length = 1;
    assert.throws(() => {
      first.obligations[0].state = 'satisfied';
    }, TypeError);
    const again = await store.readSnapshotPage(snapshot.snapshotId, seeded.accountId, undefined, 3);
    assert.deepEqual(plain(again.obligations), plain(snapshot.obligations));
  });

  test('reads a row and cursor written by reporting-storage 0.3.7', async () => {
    await pool.query(
      `INSERT INTO adcp_reporting_snapshots
         (snapshot_id, account_id, query_fingerprint, data, byte_count, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, clock_timestamp() + INTERVAL '15 minutes')`,
      [
        writtenBy037.snapshotId,
        writtenBy037.accountId,
        writtenBy037.queryFingerprint,
        JSON.stringify(writtenBy037.data),
        writtenBy037.byteCount,
      ]
    );
    const first = await store.readSnapshotPage(writtenBy037.snapshotId, writtenBy037.accountId, undefined, 2);
    assert.deepEqual(plain(first.snapshot), writtenBy037.expandedSnapshot);
    assert.deepEqual(
      first.obligations.map(value => value.reporting_obligation_id),
      writtenBy037.firstPageObligationIds
    );
    const second = await store.readSnapshotPage(
      writtenBy037.snapshotId,
      writtenBy037.accountId,
      writtenBy037.cursor,
      2
    );
    assert.deepEqual(
      second.obligations.map(value => value.reporting_obligation_id),
      writtenBy037.secondPageObligationIds
    );
  });

  test('reads rows written without compression, whole and sharded', async () => {
    const seeded = await seedAccount({ count: 5 });
    const whole = await store.createSnapshot(seeded.query);
    const uncompressed = inflate((await storedSnapshot(whole.snapshotId)).root.data);
    await replaceStored(whole.snapshotId, JSON.stringify(uncompressed));
    const wholePage = await otherProcess().readSnapshotPage(whole.snapshotId, seeded.accountId, undefined, 500);
    assert.deepEqual(plain(wholePage.snapshot), plain(whole));

    const sharded = await store.createSnapshot(seeded.query);
    const { obligations, issues, ...metadata } = plain(sharded);
    await replaceStored(
      sharded.snapshotId,
      JSON.stringify({
        storageFormat: SHARDS_FORMAT,
        snapshot: metadata,
        shardCount: 2,
        fields: ['obligations', 'issues'],
      }),
      [
        JSON.stringify({ field: 'obligations', values: obligations.slice(0, 2) }),
        JSON.stringify({ field: 'obligations', values: obligations.slice(2) }),
      ]
    );
    assert.equal(issues.length, 0);
    const shardedPage = await otherProcess().readSnapshotPage(sharded.snapshotId, seeded.accountId, undefined, 500);
    assert.deepEqual(plain(shardedPage.snapshot), plain(sharded));
  });

  test('a corrupt compressed row ends the walk so the reader starts again', async () => {
    const seeded = await seedAccount({ count: 150 });
    const read = statusReader(seeded);
    for (const damage of [
      () => Buffer.from('not a gzip stream').toString('base64'),
      payload => payload.slice(0, Math.floor(payload.length / 2)),
      () => gzipSync('{"truncated":').toString('base64'),
      () => gzipSync('null').toString('base64'),
      () => 42,
    ]) {
      const snapshot = await store.createSnapshot(seeded.query);
      const { root } = await storedSnapshot(snapshot.snapshotId);
      await replaceStored(
        snapshot.snapshotId,
        JSON.stringify({ storageFormat: GZIP_FORMAT, payload: damage(root.data.payload) })
      );
      await assert.rejects(
        () => otherProcess().readSnapshotPage(snapshot.snapshotId, seeded.accountId, undefined, 1),
        unavailable
      );
    }
    const restarted = await read();
    assert.equal(restarted.status, 'completed');
    assert.equal(restarted.pagination.total_count, seeded.count);
  });

  test('refuses rows that expand past the limit while they are still being expanded', async () => {
    const seeded = await seedAccount({ count: 3 });
    const bomb = await store.createSnapshot(seeded.query);
    await replaceStored(bomb.snapshotId, await deflateRepeated('"', Buffer.alloc(MiB, 'x'), 1024, '"'));
    const baseline = process.memoryUsage().arrayBuffers;
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    }, 1);
    try {
      await assert.rejects(
        () => otherProcess().readSnapshotPage(bomb.snapshotId, seeded.accountId, undefined, 1),
        unavailable
      );
    } finally {
      clearInterval(sampler);
    }
    assert.ok(peak - baseline < 400 * MiB, `decompression held ${peak - baseline} bytes`);

    const spread = await store.createSnapshot(seeded.query);
    const { obligations: _obligations, ...metadata } = plain(spread);
    const shard = await deflateRepeated('{"field":"obligations","values":["', Buffer.alloc(MiB, 'x'), 7, '"]}');
    await replaceStored(
      spread.snapshotId,
      JSON.stringify({ storageFormat: SHARDS_FORMAT, snapshot: metadata, shardCount: 40, fields: ['obligations'] }),
      Array.from({ length: 40 }, () => shard)
    );
    let shardReads = 0;
    const counting = otherProcess(sql => {
      if (/FROM adcp_reporting_snapshot_shards/.test(sql)) shardReads++;
    });
    await assert.rejects(
      () => counting.readSnapshotPage(spread.snapshotId, seeded.accountId, undefined, 1),
      unavailable
    );
    assert.ok(shardReads < 40, `${shardReads} shards were read past the expanded limit`);
  });

  test('refuses a stored row larger than the per-row limit', async () => {
    const seeded = await seedAccount({ count: 3 });
    const oversized = await store.createSnapshot(seeded.query);
    await replaceStored(
      oversized.snapshotId,
      JSON.stringify({ storageFormat: GZIP_FORMAT, payload: 'A'.repeat(12 * MiB) })
    );
    await assert.rejects(
      () => otherProcess().readSnapshotPage(oversized.snapshotId, seeded.accountId, undefined, 1),
      unavailable
    );
    const bloated = await store.createSnapshot(seeded.query);
    await replaceStored(bloated.snapshotId, JSON.stringify({ padding: 'x'.repeat(17 * MiB) }));
    await assert.rejects(
      () => otherProcess().readSnapshotPage(bloated.snapshotId, seeded.accountId, undefined, 1),
      unavailable
    );
  });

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

  function assertRepeatedValuesAreShared(snapshot) {
    const [first, second] = snapshot.obligations;
    assert.equal(first.constituents, second.constituents);
    assert.equal(first.coverage.mediaBuyIds, second.coverage.mediaBuyIds);
    assert.equal(first.coverage.mediaBuyIds, second.mediaBuyIds);
    assert.notEqual(first.period, second.period);
  }

  test('holds values that obligations repeat once, however the snapshot was stored', async () => {
    const seeded = await seedAccount({ count: 3 });
    const snapshot = await store.createSnapshot(seeded.query);
    assertRepeatedValuesAreShared(snapshot);
    assert.throws(() => {
      snapshot.obligations[0].coverage.mediaBuyIds.push('another');
    }, TypeError);
    const page = await otherProcess().readSnapshotPage(snapshot.snapshotId, seeded.accountId, undefined, 1);
    assertRepeatedValuesAreShared(page.snapshot);

    const sharded = await store.createSnapshot(seeded.query);
    const { obligations, ...metadata } = plain(sharded);
    await replaceStored(
      sharded.snapshotId,
      JSON.stringify({ storageFormat: SHARDS_FORMAT, snapshot: metadata, shardCount: 3, fields: ['obligations'] }),
      obligations.map(value => JSON.stringify({ field: 'obligations', values: [value] }))
    );
    const shardedPage = await otherProcess().readSnapshotPage(sharded.snapshotId, seeded.accountId, undefined, 1);
    assertRepeatedValuesAreShared(shardedPage.snapshot);
  });

  test('pages a 17,400-obligation account twice inside snapshot retention', async t => {
    const seeded = await seedAccount({ count: 17_400, issueCount: 17_700, constituentCount: 9 });
    const read = statusReader(seeded);
    for (let attempt = 0; attempt < 2; attempt++) {
      const [first, second] = await walk(read, 2);
      assert.equal(first.pagination.total_count, seeded.count);
      assert.equal(second.periods.length, 100);
      const stored = await storedSnapshot(first.ledger_snapshot_id);
      assert.equal(stored.root.data.storageFormat, GZIP_FORMAT);
      t.diagnostic(`17,400 obligations count ${stored.root.byte_count} stored bytes`);
    }
  });

  test('pages and incrementally re-reads a 26,000-obligation account', async t => {
    const seeded = await seedAccount({ count: 26_000, issueCount: 26_000, constituentCount: 9 });
    const read = statusReader(seeded);
    const [first, second] = await walk(read, 2);
    assert.equal(first.pagination.total_count, seeded.count);
    assert.equal(second.periods.length, 100);
    const { root } = await storedSnapshot(first.ledger_snapshot_id);
    assert.ok(root.byte_count < 16 * MiB, `${root.byte_count} stored bytes`);
    t.diagnostic(`26,000 obligations count ${root.byte_count} stored bytes`);
    const handler = ledger.createReportingStatusHandler(store);
    const changes = await handler(
      {
        account: seeded.account,
        view: 'periods',
        period: seeded.period,
        changes_after: first.changes_checkpoint,
        pagination: { max_results: 100 },
      },
      { account: seeded.account }
    );
    assert.equal(changes.status, 'completed', changes.errors?.[0]?.message);
  });

  test('refuses an account over the expanded limit without affecting another account', async () => {
    const oversized = await seedAccount({ count: 300, constituentPadding: 900 * 1024 });
    const neighbour = await seedAccount({ count: 150 });
    const [refused, served] = await Promise.all([statusReader(oversized)(), statusReader(neighbour)()]);
    assert.equal(refused.status, 'failed');
    assert.deepEqual(refused.errors, [
      {
        code: 'REPORTING_LEDGER_CAPACITY_EXCEEDED',
        message: 'Reporting status is too large to read at once. Request a shorter period or a narrower scope.',
        recovery: 'correctable',
      },
    ]);
    assert.equal(served.status, 'completed', served.errors?.[0]?.message);
    assert.equal(served.pagination.total_count, neighbour.count);
    const [next] = await walk(() => statusReader(neighbour)(served.pagination.cursor), 1);
    assert.equal(next.periods.length, 50);
  });

  test('a snapshot too large for one compressed row is stored as compressed shards', async () => {
    const seeded = await seedAccount({ count: 2_000, uniqueHexCharacters: 8 * 1024 });
    const snapshot = await store.createSnapshot(seeded.query);
    const stored = await storedSnapshot(snapshot.snapshotId);
    assert.equal(stored.root.data.storageFormat, SHARDS_FORMAT);
    assert.ok(stored.shards.length > 1);
    assert.equal(stored.shards.length, stored.root.data.shardCount);
    for (const shard of stored.shards) {
      assert.equal(shard.data.storageFormat, GZIP_FORMAT);
      assert.equal(shard.byte_count, Buffer.byteLength(JSON.stringify(shard.data), 'utf8'));
      assert.ok(shard.byte_count <= 8 * MiB);
    }
    assert.equal(
      stored.root.byte_count,
      stored.shards.reduce(
        (total, shard) => total + shard.byte_count,
        Buffer.byteLength(JSON.stringify(stored.root.data), 'utf8')
      )
    );
    const page = await otherProcess().readSnapshotPage(snapshot.snapshotId, seeded.accountId, undefined, 500);
    assert.deepEqual(plain(page.snapshot), plain(snapshot));
  });
});
