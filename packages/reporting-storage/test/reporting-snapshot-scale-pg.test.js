'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { GZIP_FORMAT, skip, snapshotDatabase } = require('./helpers/reporting-snapshot-accounts.js');

describe('large compressed reporting status snapshots', { skip, timeout: 600_000 }, () => {
  const database = snapshotDatabase('adcp_snapshot_scale');
  const { seedAccount, statusReader, storedSnapshot, walk } = database;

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

  test('refuses an account over the expanded limit without affecting another account', async () => {
    const oversized = await seedAccount({ count: 300, constituentPadding: 900 * 1024 });
    const neighbour = await seedAccount({ count: 150 });
    const refused = await statusReader(oversized)();
    const served = await statusReader(neighbour)();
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
});
