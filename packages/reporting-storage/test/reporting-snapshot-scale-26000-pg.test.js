'use strict';

const assert = require('node:assert/strict');
const { before, describe, test } = require('node:test');
const { MiB, skip, snapshotDatabase } = require('./helpers/reporting-snapshot-accounts.js');

describe('a 26,000-obligation reporting status snapshot', { skip, timeout: 600_000 }, () => {
  const database = snapshotDatabase('adcp_snapshot_target');
  const { seedAccount, statusReader, storedSnapshot, walk } = database;
  let ledger;
  let store;

  before(() => {
    ({ ledger, store } = database);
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
});
