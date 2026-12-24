'use strict';

const assert = require('node:assert/strict');
const { before, describe, test } = require('node:test');
const { gunzipSync, gzipSync } = require('node:zlib');
const writtenBy037 = require('./fixtures/reporting-snapshot-0.3.7.json');
const {
  GZIP_FORMAT,
  MiB,
  SHARDS_FORMAT,
  deflateRepeated,
  plain,
  skip,
  snapshotDatabase,
  unavailable,
} = require('./helpers/reporting-snapshot-accounts.js');

function inflate(data) {
  assert.equal(data.storageFormat, GZIP_FORMAT);
  return JSON.parse(gunzipSync(Buffer.from(data.payload, 'base64')).toString('utf8'));
}

describe('compressed reporting status snapshots', { skip, timeout: 600_000 }, () => {
  const database = snapshotDatabase('adcp_snapshot_compression');
  const { seedAccount, statusReader, otherProcess, storedSnapshot, replaceStored } = database;
  let pool;
  let store;

  before(() => {
    ({ pool, store } = database);
  });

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
