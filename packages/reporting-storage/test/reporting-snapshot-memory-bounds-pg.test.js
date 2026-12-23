'use strict';

const assert = require('node:assert/strict');
const { before, describe, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { gzipSync } = require('node:zlib');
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

describe('reporting snapshot memory bounds', { skip, timeout: 600_000 }, () => {
  const database = snapshotDatabase('adcp_snapshot_bounds');
  const { seedAccount, otherProcess, replaceStored } = database;
  let ledger;
  let pool;
  let store;

  before(() => {
    ({ ledger, pool, store } = database);
  });

  function expandedBytes(snapshot) {
    const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const members = Object.entries(snapshot).filter(([, value]) => value !== undefined);
    return members.reduce(
      (total, [name, value]) =>
        total +
        bytes(name) +
        1 +
        (Array.isArray(value)
          ? value.reduce((sum, item) => sum + bytes(item), 2 + Math.max(0, value.length - 1))
          : bytes(value)),
      2 + Math.max(0, members.length - 1)
    );
  }

  function gatedProcess() {
    let open;
    const gate = new Promise(resolve => {
      open = resolve;
    });
    const transactions = { active: 0, peak: 0, open: () => open() };
    const gatedPool = {
      query: (sql, values) => pool.query(sql, values),
      connect: async () => {
        const client = await pool.connect();
        let reading = false;
        return {
          query: async (sql, values) => {
            if (sql.startsWith('BEGIN ISOLATION LEVEL REPEATABLE READ')) {
              reading = true;
              transactions.active++;
              transactions.peak = Math.max(transactions.peak, transactions.active);
              await gate;
            }
            if (reading && (sql === 'COMMIT' || sql === 'ROLLBACK')) {
              reading = false;
              transactions.active--;
            }
            return client.query(sql, values);
          },
          release: error => client.release(error),
        };
      },
    };
    return {
      transactions,
      store: new ledger.PostgresReportingLedgerStore(gatedPool, { acknowledgeIsolatedDatabase: true }),
    };
  }

  async function settledWithin(promise, milliseconds) {
    let settled = false;
    const tracked = promise.finally(() => {
      settled = true;
    });
    tracked.catch(() => {});
    await delay(milliseconds);
    return settled;
  }

  test('a caller that leaves frees its place in the queue at once', async t => {
    const accounts = [];
    for (let index = 0; index < 3; index++) accounts.push(await seedAccount({ count: 3 }));
    const building = gatedProcess();
    t.after(building.transactions.open);
    const leaving = new AbortController();
    const gone = new Error('the caller went away');

    const first = building.store.createSnapshot(accounts[0].query);
    const left = building.store.createSnapshot(accounts[1].query, { signal: leaving.signal });
    const next = building.store.createSnapshot(accounts[2].query);
    await delay(300);
    leaving.abort(gone);
    assert.equal(await settledWithin(left, 100), true, 'a departed caller stayed in the queue');
    await assert.rejects(left, error => error === gone);

    building.transactions.open();
    await Promise.all([first, next]);
    assert.equal(building.transactions.peak, 1);
  });

  test('builds and cold loads a bounded number of snapshots at once', async t => {
    const { setReportingSnapshotConcurrency } = require('../dist/index.js');
    setReportingSnapshotConcurrency(2);
    t.after(() => setReportingSnapshotConcurrency(1));
    const accounts = [];
    for (let index = 0; index < 4; index++) accounts.push(await seedAccount({ count: 3 }));
    const held = await store.createSnapshot(accounts[0].query);

    const building = gatedProcess();
    t.after(building.transactions.open);
    const builds = accounts.map(seeded => building.store.createSnapshot(seeded.query));
    await delay(300);
    const cached = store.readSnapshotPage(held.snapshotId, accounts[0].accountId, undefined, 10);
    assert.equal(await settledWithin(cached, 200), true, 'a held snapshot waited for the budget');
    const cold = otherProcess().readSnapshotPage(held.snapshotId, accounts[0].accountId, undefined, 10);
    assert.equal(await settledWithin(cold, 200), false, 'a cold load ran beside two builds');
    building.transactions.open();
    const snapshots = await Promise.all(builds);
    assert.equal(building.transactions.peak, 2);
    assert.equal((await cold).totalCount, 3);

    const loading = gatedProcess();
    t.after(loading.transactions.open);
    const loads = accounts.map((seeded, index) =>
      loading.store.readSnapshotPage(snapshots[index].snapshotId, seeded.accountId, undefined, 10)
    );
    await delay(300);
    loading.transactions.open();
    await Promise.all(loads);
    assert.equal(loading.transactions.peak, 2);
  });

  test('never writes a snapshot that a cold reader would find too large', async () => {
    const seeded = await seedAccount({ count: 256 });
    const last = `${seeded.accountId}-255`;
    const pad = (length, only) =>
      pool.query(
        `UPDATE adcp_reporting_obligations
            SET data = jsonb_set(data, '{sourceSettings,evidence}', to_jsonb(obligation_id || repeat('x', $3::integer)))
          WHERE account_id = $1 AND ($2::text IS NULL OR obligation_id = $2)`,
        [seeded.accountId, only, length]
      );
    const startingLength = 1000;
    await pad(1_040_000, null);
    await pad(startingLength, last);
    const measured = expandedBytes(await store.createSnapshot(seeded.query));
    for (const margin of [200, 64 * 1024]) {
      await pad(startingLength + 256 * MiB - margin - measured, last);
      let written;
      try {
        written = await store.createSnapshot(seeded.query);
      } catch (error) {
        assert.equal(error.snapshotTooLarge, true, error.message);
        assert.equal(margin, 200);
        continue;
      }
      const page = await otherProcess().readSnapshotPage(written.snapshotId, seeded.accountId, undefined, 1);
      assert.equal(page.totalCount, 256);
    }
  });

  test('refuses a row holding more values than a snapshot may, before parsing it', async () => {
    const seeded = await seedAccount({ count: 3 });
    const emptyObjects = Buffer.from('{},'.repeat(MiB));
    const cold = snapshotId => otherProcess().readSnapshotPage(snapshotId, seeded.accountId, undefined, 1);

    const single = await store.createSnapshot(seeded.query);
    const { coverageOrdinals: _ordinals, ...rest } = plain(single);
    const prefix = `${JSON.stringify(rest).slice(0, -1)},"coverageOrdinals":[`;
    await replaceStored(single.snapshotId, await deflateRepeated(prefix, emptyObjects, 17, '{}]}'));
    await assert.rejects(() => cold(single.snapshotId), unavailable);

    const spread = await store.createSnapshot(seeded.query);
    const { coverageOrdinals: _spreadOrdinals, ...metadata } = plain(spread);
    const shard = await deflateRepeated('{"field":"coverageOrdinals","values":[', emptyObjects, 2, '{}]}');
    await replaceStored(
      spread.snapshotId,
      JSON.stringify({
        storageFormat: SHARDS_FORMAT,
        snapshot: metadata,
        shardCount: 12,
        fields: ['coverageOrdinals'],
      }),
      Array.from({ length: 12 }, () => shard)
    );
    await assert.rejects(() => cold(spread.snapshotId), unavailable);

    const templated = await store.createSnapshot(seeded.query);
    const { obligations: _obligations, ...snapshotMetadata } = plain(templated);
    const template = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`k${index}`, 0]));
    const compact = JSON.stringify({
      storageFormat: 'reporting-ledger-obligation-templates-v1',
      snapshot: snapshotMetadata,
      obligationTemplates: [template],
      obligations: Array.from({ length: 20_000 }, () => ({ templateIndex: 0, fields: {} })),
    });
    await replaceStored(
      templated.snapshotId,
      JSON.stringify({ storageFormat: GZIP_FORMAT, payload: gzipSync(compact).toString('base64') })
    );
    await assert.rejects(() => cold(templated.snapshotId), unavailable);
  });

  test('refuses to write a snapshot holding more values than a reader accepts', async () => {
    const seeded = await seedAccount({ count: 100 });
    await pool.query(
      `UPDATE adcp_reporting_obligations
          SET data = jsonb_set(data, '{sourceSettings,evidence}',
                to_jsonb(array_prepend(period_ordinal::integer, array_fill(0, ARRAY[200000]))))
        WHERE account_id = $1`,
      [seeded.accountId]
    );
    await assert.rejects(
      () => store.createSnapshot(seeded.query),
      error => error.snapshotTooLarge === true
    );
  });
});
