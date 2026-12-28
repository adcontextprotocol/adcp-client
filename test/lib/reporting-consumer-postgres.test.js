/** PostgreSQL durability coverage for buyer-side Reliable Reporting state. */
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
// The status-loop file carries a PostgreSQL-gated suite, so the PostgreSQL job loads it through this file. The unit
// shards already run that file on its own; loading it here too would run it twice and record its timing in two
// shards, which fails the timing merge.
if (process.env.REPORTING_LEDGER_PG_URL) require('./reporting-buyer-consumer-status-loop.test.js');

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;

const pendingStatusKey = {
  consumerScope: 'seller.example|buyer-agent.example',
  accountId: 'account-1',
  deliveryConfigId: 'delivery-1',
  deliveryConfigVersion: 1,
  reportDefinitionId: 'report-1',
  periodStart: '2026-01-01T00:00:00.000Z',
  periodEnd: '2026-01-02T00:00:00.000Z',
};
const pendingStatus = {
  statement: { reporting_status_id: 'status-1', consumer_status: 'revision_missing' },
  claimFingerprint: 'b'.repeat(64),
};

test('classifies retryable PostgreSQL pending-status write failures and retains their cause', async t => {
  const { createPostgresReportingConsumerRuntimeV1 } = require('../../dist/lib/reporting/index.js');
  const failures = [
    { code: 'ECONNRESET', message: 'read ECONNRESET' },
    { code: '08006', message: 'connection failure' },
    { code: '57P01', message: 'terminating connection due to administrator command' },
    { code: '57014', message: 'canceling statement due to statement timeout' },
    { code: '55P03', message: 'canceling statement due to lock timeout' },
    { code: '40001', message: 'could not serialize access' },
    { code: '40P01', message: 'deadlock detected' },
    { name: 'TimeoutError', message: 'Query read timeout' },
    { message: 'Connection terminated unexpectedly' },
  ];
  for (const failure of failures) {
    await t.test(failure.code ?? failure.message, async () => {
      const cause = Object.assign(new Error(failure.message), failure);
      const runtime = createPostgresReportingConsumerRuntimeV1({
        db: {
          async query() {
            throw cause;
          },
        },
        namespace: 'buyer-test',
      });
      await assert.rejects(
        () => runtime.pendingConsumerStatusStore.put(pendingStatusKey, pendingStatus),
        error => {
          assert.equal(error.code, 'REPORTING_CONSUMER_POSTGRES_RETRYABLE');
          assert.equal(error.cause, cause);
          assert.match(error.message, /write pending consumer status failed/);
          return true;
        }
      );
    });
  }
});

test('keeps non-transient PostgreSQL failures distinct from retryable writes', async t => {
  const { createPostgresReportingConsumerRuntimeV1 } = require('../../dist/lib/reporting/index.js');
  for (const failure of [
    { code: '23505', message: 'duplicate key violates unique constraint' },
    { code: '57014', message: 'canceling statement due to user request' },
  ]) {
    await t.test(failure.code + ': ' + failure.message, async () => {
      const cause = Object.assign(new Error(failure.message), { code: failure.code });
      const runtime = createPostgresReportingConsumerRuntimeV1({
        db: {
          async query() {
            throw cause;
          },
        },
        namespace: 'buyer-test',
      });
      await assert.rejects(
        () => runtime.pendingConsumerStatusStore.put(pendingStatusKey, pendingStatus),
        error => {
          assert.equal(error.code, undefined);
          assert.equal(error.cause, cause);
          assert.match(error.message, /write pending consumer status failed/);
          return true;
        }
      );
    });
  }
});

describe('Postgres reporting consumer runtime', { skip: !DATABASE_URL && 'PostgreSQL URL not set' }, () => {
  const schema = `adcp_reporting_consumer_${process.pid}`;
  let bootstrap;
  let pool;
  let reporting;
  let runtime;

  before(async () => {
    const { Pool } = require('pg');
    reporting = require('../../dist/lib/reporting/index.js');
    bootstrap = new Pool({ connectionString: DATABASE_URL });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });
    runtime = reporting.createPostgresReportingConsumerRuntimeV1({
      db: pool,
      namespace: 'buyer-production-v1',
    });
    await pool.query(runtime.migrations.persistence);
    await pool.query(runtime.migrations.persistence);
  });

  after(async () => {
    if (pool) await pool.end();
    if (bootstrap) {
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  test('probes every required durable table', async () => {
    await runtime.probe();
  });

  test('keeps the first immutable receipt checkpoint and replays it exactly', async () => {
    const key = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-1',
      reportingObligationId: 'obligation-1',
      reportingRevisionId: 'revision-1',
      reportingMaterializationId: 'materialization-1',
      destinationRef: 'warehouse-1',
    };
    const checkpoint = {
      receipt: {
        reporting_receipt_id: 'receipt-1',
        reporting_obligation_id: 'obligation-1',
        reporting_revision_id: 'revision-1',
        reporting_materialization_id: 'materialization-1',
        status: 'accepted',
      },
      receiptSyncIdempotencyKey: 'receipt-sync-key-0001',
      contextFingerprint: 'a'.repeat(64),
    };
    assert.equal(await runtime.checkpointStore.get(key), undefined);
    await runtime.checkpointStore.put(key, checkpoint);
    await runtime.checkpointStore.put(key, structuredClone(checkpoint));
    assert.deepEqual(await runtime.checkpointStore.get(key), checkpoint);
    await assert.rejects(
      () =>
        runtime.checkpointStore.put(key, {
          ...checkpoint,
          receiptSyncIdempotencyKey: 'different-sync-key-0002',
        }),
      error => error?.name === 'ReportingConsumerPersistenceConflictError'
    );

    const replacementKey = { ...key, contextFingerprint: `v2:${'d'.repeat(64)}` };
    const replacement = {
      ...checkpoint,
      receiptSyncIdempotencyKey: 'replacement-sync-key-0003',
      contextFingerprint: 'd'.repeat(64),
    };
    await runtime.checkpointStore.put(replacementKey, replacement);
    assert.deepEqual(await runtime.checkpointStore.get(replacementKey), replacement);

    const rows = await pool.query('SELECT key_sha256, value::text FROM adcp_reporting_consumer_checkpoints');
    assert.equal(rows.rows.length, 2);
    assert.match(rows.rows[0].key_sha256, /^[a-f0-9]{64}$/);
    assert.equal(
      rows.rows[0].value.includes(key.consumerScope),
      false,
      'seller/principal scope is indexed only by digest and never stored in the checkpoint body'
    );
  });

  test('keeps adjustment acknowledgements crash-safe and isolated by superseded leaf', async () => {
    const key = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-1',
      reportingAdjustmentId: 'adjustment-1',
      adjustsReportingRevisionId: 'revision-1',
      supersedesReportingReceiptId: 'rejected-receipt-1',
    };
    const checkpoint = {
      adjustmentReceipt: {
        reporting_receipt_id: 'adjustment-receipt-accepted-1',
        reporting_adjustment_id: 'adjustment-1',
        adjusts_reporting_revision_id: 'revision-1',
        supersedes_reporting_receipt_id: 'rejected-receipt-1',
        status: 'accepted',
        observed_adjustment_sha256: 'a'.repeat(64),
        observed_at: '2026-09-02T01:00:00Z',
      },
      receiptSyncIdempotencyKey: 'adjustment-sync-key-0001',
      contextFingerprint: 'b'.repeat(64),
    };

    assert.equal(await runtime.checkpointStore.getAdjustment(key), undefined);
    await runtime.checkpointStore.putAdjustment(key, checkpoint);
    await runtime.checkpointStore.putAdjustment(key, structuredClone(checkpoint));
    assert.deepEqual(await runtime.checkpointStore.getAdjustment(key), checkpoint);
    assert.equal(
      await runtime.checkpointStore.getAdjustment({
        ...key,
        supersedesReportingReceiptId: 'rejected-receipt-2',
      }),
      undefined
    );
    await assert.rejects(
      () =>
        runtime.checkpointStore.putAdjustment(key, {
          ...checkpoint,
          receiptSyncIdempotencyKey: 'different-adjustment-sync-key',
        }),
      error => error?.name === 'ReportingConsumerPersistenceConflictError'
    );
  });

  test('replaces an unconfirmed status claim and clears only after confirmation', async () => {
    const key = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-1',
      deliveryConfigId: 'delivery-1',
      deliveryConfigVersion: 1,
      reportDefinitionId: 'report-1',
      periodStart: '2026-01-01T00:00:00.000Z',
      periodEnd: '2026-01-02T00:00:00.000Z',
    };
    const first = {
      statement: { reporting_status_id: 'status-1', consumer_status: 'revision_missing' },
      claimFingerprint: 'b'.repeat(64),
    };
    const repaired = {
      statement: { reporting_status_id: 'status-2', consumer_status: 'received' },
      claimFingerprint: 'c'.repeat(64),
    };
    await runtime.pendingConsumerStatusStore.put(key, first);
    assert.deepEqual(await runtime.pendingConsumerStatusStore.get(key), first);
    assert.equal(
      await runtime.pendingConsumerStatusStore.get({
        ...key,
        consumerScope: 'other-seller.example|buyer-agent.example',
      }),
      undefined,
      'pending retries are isolated by authenticated seller/principal scope'
    );
    await runtime.pendingConsumerStatusStore.put(key, repaired);
    assert.deepEqual(await runtime.pendingConsumerStatusStore.get(key), repaired);
    await runtime.pendingConsumerStatusStore.clear(key);
    assert.equal(await runtime.pendingConsumerStatusStore.get(key), undefined);
  });

  test('advances opaque changes checkpoints with compare-and-set fencing', async () => {
    const key = { consumerScope: 'seller.example|buyer-agent.example', accountId: 'account-cursor' };
    assert.equal(await runtime.changesCheckpointStore.get(key), undefined);
    assert.equal(await runtime.changesCheckpointStore.compareAndSet(key, null, 'checkpoint-1'), 'applied');
    assert.deepEqual(await runtime.changesCheckpointStore.get(key), { checkpoint: 'checkpoint-1', generation: 1 });
    assert.equal(await runtime.changesCheckpointStore.compareAndSet(key, 'checkpoint-1', 'checkpoint-1'), 'unchanged');
    assert.deepEqual(await runtime.changesCheckpointStore.get(key), { checkpoint: 'checkpoint-1', generation: 1 });
    assert.equal(await runtime.changesCheckpointStore.compareAndSet(key, null, 'checkpoint-2'), 'conflict');
    assert.equal(await runtime.changesCheckpointStore.compareAndSet(key, 'checkpoint-1', 'checkpoint-2'), 'applied');
    assert.deepEqual(await runtime.changesCheckpointStore.get(key), { checkpoint: 'checkpoint-2', generation: 2 });
    assert.equal(await runtime.changesCheckpointStore.clear(key, 'checkpoint-stale'), false);
    assert.equal(await runtime.changesCheckpointStore.clear(key, 'checkpoint-2'), true);
    assert.equal(await runtime.changesCheckpointStore.get(key), undefined);
    const absent = { consumerScope: key.consumerScope, accountId: 'account-cursor-absent' };
    assert.equal(
      await runtime.changesCheckpointStore.compareAndSet(absent, 'checkpoint-never-written', 'checkpoint-2'),
      'conflict'
    );
    assert.equal(await runtime.changesCheckpointStore.get(absent), undefined);
  });

  test('fences concurrent buyer replicas with renewable per-account leases', async () => {
    const key = { consumerScope: 'seller.example|buyer-agent.example', accountId: 'account-lease' };
    const first = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-worker-one',
      leaseMilliseconds: 30_000,
    });
    assert.ok(first);
    assert.equal(
      await runtime.workLeases.claim({
        key,
        ownerToken: 'buyer-worker-two',
        leaseMilliseconds: 30_000,
      }),
      null
    );
    const renewed = await runtime.workLeases.renew(first, 30_000);
    assert.ok(renewed);
    const duplicateOwner = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-worker-one',
      leaseMilliseconds: 30_000,
    });
    assert.equal(duplicateOwner, null, 'a shared owner token cannot bypass mutual exclusion');
    assert.equal(await runtime.workLeases.release(first), true);
    const afterRelease = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-worker-two',
      leaseMilliseconds: 30_000,
    });
    assert.ok(afterRelease);
    assert.equal(afterRelease.generation, first.generation + 1, 'release must not reset the fencing generation');
    assert.equal(await runtime.workLeases.renew(first, 30_000), null, 'a released lease cannot renew its successor');
    assert.equal(await runtime.workLeases.release(first), false, 'a released lease cannot release its successor');
    assert.equal(
      await runtime.changesCheckpointStore.compareAndSet(key, null, 'stale-writer', first),
      'conflict',
      'an expired lease generation cannot initialize the cursor'
    );
    assert.equal(
      await runtime.changesCheckpointStore.compareAndSet(key, null, 'current-writer', afterRelease),
      'applied'
    );
  });

  test('fences pending status replacement and confirmation across lease takeover', async () => {
    const leaseKey = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-status-fence',
    };
    const statusKey = {
      ...leaseKey,
      deliveryConfigId: 'delivery-status-fence',
      deliveryConfigVersion: 1,
      reportDefinitionId: 'report-status-fence',
      periodStart: '2026-02-01T00:00:00.000Z',
      periodEnd: '2026-02-02T00:00:00.000Z',
    };
    const firstPending = {
      statement: { reporting_status_id: 'status-stale', consumer_status: 'revision_missing' },
      claimFingerprint: 'e'.repeat(64),
    };
    const successorPending = {
      statement: { reporting_status_id: 'status-current', consumer_status: 'received' },
      claimFingerprint: 'f'.repeat(64),
    };
    const firstLease = await runtime.workLeases.claim({
      key: leaseKey,
      ownerToken: 'buyer-status-worker-one',
      leaseMilliseconds: 30_000,
    });
    assert.ok(firstLease);
    await runtime.pendingConsumerStatusStore.put(statusKey, firstPending, firstLease);
    assert.equal(await runtime.workLeases.release(firstLease), true);
    const successorLease = await runtime.workLeases.claim({
      key: leaseKey,
      ownerToken: 'buyer-status-worker-two',
      leaseMilliseconds: 30_000,
    });
    assert.ok(successorLease);
    await runtime.pendingConsumerStatusStore.put(statusKey, successorPending, successorLease);

    await assert.rejects(
      () => runtime.pendingConsumerStatusStore.put(statusKey, firstPending, firstLease),
      error => error?.name === 'ReportingConsumerPersistenceConflictError'
    );
    await runtime.pendingConsumerStatusStore.clear(statusKey, firstPending, firstLease);
    assert.deepEqual(await runtime.pendingConsumerStatusStore.get(statusKey), successorPending);
    await runtime.pendingConsumerStatusStore.clear(statusKey, firstPending, successorLease);
    assert.deepEqual(
      await runtime.pendingConsumerStatusStore.get(statusKey),
      successorPending,
      'a current worker cannot clear a different exact retry statement'
    );
    await runtime.pendingConsumerStatusStore.clear(statusKey, successorPending, successorLease);
    assert.equal(await runtime.pendingConsumerStatusStore.get(statusKey), undefined);
  });

  test('persists revision read state and fences it across lease takeover', async () => {
    const key = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-revision-read-state',
    };
    const firstLease = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-revision-worker-one',
      leaseMilliseconds: 30_000,
    });
    assert.ok(firstLease);
    const saved = {
      revisionReadAfter: 'revision-settled',
      revisionReadNewest: 'revision-latest',
      revisionReadRotation: {
        phase: 5,
        unreadableAfter: { periodEnd: '2026-09-01T00:00:00.000Z', reportingRevisionId: 'revision-unreadable' },
        integrityAfter: { periodEnd: '2026-09-02T00:00:00.000Z', reportingRevisionId: 'revision-checked' },
      },
      retryRevisionId: 'revision-interrupted',
    };
    await runtime.revisionReadStateStore.put(key, saved, firstLease);
    assert.deepEqual(await runtime.revisionReadStateStore.get(key), saved);
    await assert.rejects(
      () => runtime.revisionReadStateStore.put(key, { revisionReadRotation: { phase: -1 } }, firstLease),
      { name: 'TypeError', message: 'revisionReadRotation.phase is invalid' }
    );
    assert.equal(await runtime.workLeases.release(firstLease), true);
    const successorLease = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-revision-worker-two',
      leaseMilliseconds: 30_000,
    });
    assert.ok(successorLease);
    await assert.rejects(
      () => runtime.revisionReadStateStore.put(key, { revisionReadAfter: 'revision-stale' }, firstLease),
      error => error?.name === 'ReportingConsumerPersistenceConflictError'
    );
    await runtime.revisionReadStateStore.put(key, { revisionReadAfter: 'revision-current' }, successorLease);
    assert.deepEqual(await runtime.revisionReadStateStore.get(key), {
      revisionReadAfter: 'revision-current',
    });
  });

  test('persists pending status progress and a ledger walk in one fenced turn', async () => {
    const key = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-combined-cursors',
    };
    const lease = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-combined-cursors',
      leaseMilliseconds: 30_000,
    });
    assert.ok(lease);
    const ledgerWalk = {
      requestSha256: 'a'.repeat(64),
      cursor: 'page-2',
      ledgerSnapshotId: 'snapshot-combined',
      ledgerAsOf: '2026-12-22T00:00:00.000Z',
      changesCheckpointPresent: true,
      accountId: key.accountId,
      scope: { all_accessible_media_buys: true },
      totalCountPresent: true,
      pageCount: 1,
      seenCursors: ['page-2'],
      obligations: [],
      revisions: [],
      materializations: [],
      receipts: [],
      adjustments: [],
      adjustmentReceipts: [],
      consumerStatuses: [],
    };
    const state = { pendingStatusCursor: 'b'.repeat(64), ledgerWalk };
    await runtime.revisionReadStateStore.put(key, state, lease);
    assert.deepEqual(await runtime.revisionReadStateStore.get(key), state);
    const continued = {
      pendingStatusCursor: 'c'.repeat(64),
      ledgerWalk: { ...ledgerWalk, cursor: 'page-3', pageCount: 2, seenCursors: ['page-2', 'page-3'] },
    };
    await runtime.revisionReadStateStore.put(key, continued, lease);
    assert.deepEqual(await runtime.revisionReadStateStore.get(key), continued);
    assert.equal(await runtime.workLeases.release(lease), true);
  });

  test('serializes a blocked pending write before lease takeover', async () => {
    const leaseKey = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-status-lock-order',
    };
    const statusKey = {
      ...leaseKey,
      deliveryConfigId: 'delivery-status-lock-order',
      deliveryConfigVersion: 1,
      reportDefinitionId: 'report-status-lock-order',
      periodStart: '2026-03-01T00:00:00.000Z',
      periodEnd: '2026-03-02T00:00:00.000Z',
    };
    const basePending = {
      statement: { reporting_status_id: 'status-lock-base', consumer_status: 'revision_missing' },
      claimFingerprint: '1'.repeat(64),
    };
    const stalePending = {
      statement: { reporting_status_id: 'status-lock-stale', consumer_status: 'unreadable' },
      claimFingerprint: '2'.repeat(64),
    };
    const successorPending = {
      statement: { reporting_status_id: 'status-lock-successor', consumer_status: 'received' },
      claimFingerprint: '3'.repeat(64),
    };
    const firstLease = await runtime.workLeases.claim({
      key: leaseKey,
      ownerToken: 'buyer-lock-worker-one',
      leaseMilliseconds: 1_000,
    });
    assert.ok(firstLease);
    await runtime.pendingConsumerStatusStore.put(statusKey, basePending, firstLease);

    const blocker = await pool.connect();
    let blockerOpen = false;
    try {
      await blocker.query('BEGIN');
      blockerOpen = true;
      await blocker.query(
        `SELECT 1 FROM adcp_reporting_consumer_statuses
          WHERE namespace = $1 AND value->'statement'->>'reporting_status_id' = $2
          FOR UPDATE`,
        ['buyer-production-v1', 'status-lock-base']
      );
      const staleWrite = runtime.pendingConsumerStatusStore.put(statusKey, stalePending, firstLease);
      await new Promise(resolve => setTimeout(resolve, 1_100));
      const successorClaim = runtime.workLeases.claim({
        key: leaseKey,
        ownerToken: 'buyer-lock-worker-two',
        leaseMilliseconds: 30_000,
      });
      const claimState = await Promise.race([
        successorClaim.then(() => 'claimed'),
        new Promise(resolve => setTimeout(() => resolve('blocked'), 100)),
      ]);
      assert.equal(
        claimState,
        'blocked',
        'the pending mutation must retain the lease-row lock until its status write commits'
      );
      await blocker.query('COMMIT');
      blockerOpen = false;
      await staleWrite;
      const successorLease = await successorClaim;
      assert.ok(successorLease);
      await runtime.pendingConsumerStatusStore.put(statusKey, successorPending, successorLease);
      assert.deepEqual(await runtime.pendingConsumerStatusStore.get(statusKey), successorPending);
    } finally {
      if (blockerOpen) await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  test('serializes a blocked cursor write before lease takeover', async () => {
    const key = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-cursor-lock-order',
    };
    const firstLease = await runtime.workLeases.claim({
      key,
      ownerToken: 'buyer-cursor-worker-one',
      leaseMilliseconds: 1_000,
    });
    assert.ok(firstLease);
    assert.equal(await runtime.changesCheckpointStore.compareAndSet(key, null, 'cursor-base', firstLease), 'applied');

    const blocker = await pool.connect();
    let blockerOpen = false;
    try {
      await blocker.query('BEGIN');
      blockerOpen = true;
      await blocker.query(
        `SELECT 1 FROM adcp_reporting_consumer_cursors
          WHERE namespace = $1 AND account_id = $2 FOR UPDATE`,
        ['buyer-production-v1', key.accountId]
      );
      const staleWrite = runtime.changesCheckpointStore.compareAndSet(key, 'cursor-base', 'cursor-old', firstLease);
      await new Promise(resolve => setTimeout(resolve, 1_100));
      const successorClaim = runtime.workLeases.claim({
        key,
        ownerToken: 'buyer-cursor-worker-two',
        leaseMilliseconds: 30_000,
      });
      const claimState = await Promise.race([
        successorClaim.then(() => 'claimed'),
        new Promise(resolve => setTimeout(() => resolve('blocked'), 100)),
      ]);
      assert.equal(claimState, 'blocked', 'cursor writes must hold the lease row before waiting on the cursor');
      await blocker.query('COMMIT');
      blockerOpen = false;
      assert.equal(await staleWrite, 'applied');
      const successorLease = await successorClaim;
      assert.ok(successorLease);
      assert.equal(
        await runtime.changesCheckpointStore.compareAndSet(key, 'cursor-old', 'cursor-new', successorLease),
        'applied'
      );
      assert.equal((await runtime.changesCheckpointStore.get(key)).checkpoint, 'cursor-new');
      assert.equal(await runtime.changesCheckpointStore.clear(key, 'cursor-new', firstLease), false);
    } finally {
      if (blockerOpen) await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  test('deduplicates processed notifications within authenticated scope', async () => {
    const identity = {
      consumerScope: 'seller.example|buyer-agent.example',
      accountId: 'account-notification',
      idempotencyKey: 'notification-key-0001',
      payloadSha256: 'd'.repeat(64),
    };
    assert.equal(await runtime.notifications.isProcessed(identity), false);
    await runtime.notifications.markProcessed(identity);
    await runtime.notifications.markProcessed(structuredClone(identity));
    assert.equal(await runtime.notifications.isProcessed(identity), true);
    assert.equal(
      await runtime.notifications.isProcessed({
        ...identity,
        consumerScope: 'other-seller.example|buyer-agent.example',
      }),
      false
    );
    await assert.rejects(
      () => runtime.notifications.isProcessed({ ...identity, payloadSha256: 'e'.repeat(64) }),
      error => error?.name === 'ReportingConsumerPersistenceConflictError'
    );
  });
});
const databaseUrl = process.env.REPORTING_LEDGER_PG_URL;
const accountId = 'large-account';
const consumerScope = 'seller.example|buyer-principal';
const key = { consumerScope, accountId };
const notification = {
  notification_type: 'reporting.ledger_changed',
  account_id: accountId,
  idempotency_key: 'large-ledger-notification-0001',
};

function ledgerPage(index, count, snapshot = 'large-snapshot') {
  return {
    status: 'completed',
    view: 'periods',
    ledger_snapshot_id: snapshot,
    ledger_as_of: '2026-12-22T00:00:00.000Z',
    changes_checkpoint: snapshot,
    account_id: accountId,
    scope: {
      period_start: '2026-01-01T00:00:00.000Z',
      period_end: '2027-01-01T00:00:00.000Z',
      all_accessible_media_buys: true,
      media_buy_ids: [],
      delivery_config_generations: [],
      feed_purposes: [],
      finality: [],
      scope_closed: true,
      coverage_complete: true,
    },
    periods: [],
    revisions: [],
    materializations: [],
    receipts: [],
    consumer_statuses: [],
    pagination: {
      total_count: 0,
      has_more: index + 1 < count,
      ...(index + 1 < count ? { cursor: String(index + 1) } : {}),
    },
  };
}

describe(
  'large reporting ledger with PostgreSQL consumer state',
  { skip: !databaseUrl && 'PostgreSQL URL not set' },
  () => {
    const schema = `adcp_reporting_backlog_${process.pid}`;
    let bootstrap;
    let pool;
    let reporting;
    let persistence;

    before(async () => {
      const { Pool } = require('pg');
      reporting = require('../../dist/lib/reporting/index.js');
      bootstrap = new Pool({ connectionString: databaseUrl });
      await bootstrap.query(`CREATE SCHEMA "${schema}"`);
      pool = new Pool({ connectionString: databaseUrl, options: `-c search_path="${schema}"` });
      persistence = reporting.createPostgresReportingConsumerRuntimeV1({ db: pool, namespace: 'backlog-test' });
      await pool.query(persistence.migrations.persistence);
    });

    after(async () => {
      if (pool) await pool.end();
      if (bootstrap) {
        await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await bootstrap.end();
      }
    });

    function consumer(client, ownerToken, maxLoadMs) {
      return reporting.createReliableReportingConsumerV1({
        accounts: [
          {
            ...key,
            reconciliation: {
              client,
              request: { account: { account_id: accountId } },
              expectedPeriods: [],
              inspect: async () => ({ rowCount: 0, controlTotals: [] }),
              ledgerLimits: { maxLoadMs },
            },
          },
        ],
        persistence,
        ownerToken,
        runOnStart: false,
      });
    }

    test('resumes 148 pages after a stopped worker and settles only after durable coverage', async t => {
      const wallStartedAt = performance.now();
      let now = Date.now();
      const startedAt = now;
      t.mock.method(Date, 'now', () => now);
      const cursors = [];
      const client = {
        async getReportingStatus({ pagination }) {
          const index = Number(pagination.cursor ?? 0);
          cursors.push(index);
          now += 2;
          return ledgerPage(index, 148);
        },
      };
      const identity = {
        ...key,
        idempotencyKey: notification.idempotency_key,
        payloadSha256: require('../../dist/lib/utils/jcs.js').canonicalJsonSha256(notification),
      };
      const first = consumer(client, 'backlog-first', 75);
      await assert.rejects(first.handleAuthenticatedNotification(notification, { consumerScope }), {
        code: 'LEDGER_LIMIT_EXCEEDED',
      });
      await first.stop();
      const saved = await persistence.revisionReadStateStore.get(key);
      assert.ok(saved.ledgerWalk.pageCount > 1);
      assert.ok(saved.ledgerWalk.pageCount < 148);
      assert.equal(await persistence.changesCheckpointStore.get(key), undefined);
      assert.equal(await persistence.notifications.isProcessed(identity), false);

      const resumedAt = saved.ledgerWalk.pageCount;
      const readCount = cursors.length;
      const second = consumer(client, 'backlog-second', 75);
      const result = await second.handleAuthenticatedNotification(notification, { consumerScope });
      await second.stop();
      assert.equal(result.state, 'reconciled');
      assert.equal(cursors[readCount], resumedAt);
      assert.equal((await persistence.changesCheckpointStore.get(key)).checkpoint, 'large-snapshot');
      assert.equal((await persistence.revisionReadStateStore.get(key)).ledgerWalk, undefined);
      assert.equal(await persistence.notifications.isProcessed(identity), true);
      assert.ok(cursors.length >= 148);
      process.stdout.write(
        `148-page PostgreSQL walk: ${cursors.length} page reads, ${now - startedAt} simulated ms, ${Math.round(performance.now() - wallStartedAt)} wall ms\n`
      );
    });

    test('discards an invalidated saved cursor and starts a fresh snapshot', async t => {
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      let invalidated = false;
      const cursors = [];
      const client = {
        async getReportingStatus({ pagination }) {
          cursors.push(pagination.cursor);
          now += 4;
          if (invalidated && pagination.cursor) {
            return { status: 'failed', errors: [{ code: 'CURSOR_SNAPSHOT_MISMATCH' }] };
          }
          return ledgerPage(
            Number(pagination.cursor ?? 0),
            invalidated ? 1 : 148,
            invalidated ? 'after-write' : 'before-write'
          );
        },
      };
      const first = consumer(client, 'invalidated-first', 10);
      await assert.rejects(first.runAccount(accountId), { code: 'LEDGER_LIMIT_EXCEEDED' });
      await first.stop();
      const saved = (await persistence.revisionReadStateStore.get(key)).ledgerWalk;
      assert.ok(saved);
      invalidated = true;
      const second = consumer(client, 'invalidated-second', 10);
      const result = await second.runAccount(accountId);
      await second.stop();
      assert.equal(result.state, 'reconciled');
      assert.equal(cursors.at(-2), saved.cursor);
      assert.equal(cursors.at(-1), undefined);
      assert.equal((await persistence.changesCheckpointStore.get(key)).checkpoint, 'after-write');
    });

    test('retains pending status progress with a validated walk across turns and restart', async t => {
      const account = { consumerScope, accountId: 'account-combined-runtime' };
      const periodStart = '2026-09-01T00:00:00.000Z';
      const periodEnd = '2026-09-02T00:00:00.000Z';
      const expected = {
        deliveryConfigId: 'delivery-combined',
        deliveryConfigVersion: 1,
        reportDefinitionId: 'report-combined',
        feedPurpose: 'analytics',
        reportingProfile: 'delivery',
        mediaBuyIds: ['buy-combined'],
        requiredFinality: 'snapshot',
        reconciliationMode: 'delivery_only',
        coverageRequirement: 'full',
        coverage: {
          status: 'full',
          media_buy_ids: ['buy-combined'],
          fully_covered_media_buy_ids: ['buy-combined'],
          partially_covered_media_buy_ids: [],
          unsupported_media_buy_ids: [],
          unknown_media_buy_ids: [],
          package_ids: [],
          covered_package_ids: [],
          unsupported_package_ids: [],
          unknown_package_ids: [],
        },
        reportDefinitionUri: 'https://contracts.example/reporting/combined',
        reportDefinitionSha256: 'b'.repeat(64),
        schemaVersion: '1.0.0',
        schemaUri: 'https://contracts.example/reporting/combined/schema',
        schemaSha256: 'c'.repeat(64),
        schemaDialect: 'https://json-schema.org/draft/2020-12/schema',
        schemaRefPolicy: 'local_fragment_only',
        verificationProfile: 'manifest_checksums',
        periodStart,
        periodEnd,
        deliverySlaSeconds: 3_600,
        automatedRecoveryWindowSeconds: 3_600,
      };
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const calls = [];
      const status = {
        reporting_status_id: 'unrelated-combined-status',
        account_id: account.accountId,
        delivery_config_id: 'other-delivery',
        delivery_config_version: 1,
        report_definition_id: 'other-report',
        period: { start: periodStart, end: periodEnd, source_timezone: 'UTC' },
        consumer_status: 'unreadable',
        reporting_revision_id: 'other-revision',
        status_as_of: periodEnd,
        recorded_at: periodEnd,
      };
      const client = {
        async getReportingStatus({ pagination }) {
          const index = Number(pagination.cursor ?? 0);
          calls.push(index);
          now += 4;
          return {
            ...ledgerPage(index, 6, 'combined-snapshot'),
            account_id: account.accountId,
            consumer_statuses: index === 5 ? [status] : [],
          };
        },
        async syncReportingStatus({ statuses }) {
          return {
            status: 'completed',
            results: statuses.map(entry => ({ result: 'recorded', reporting_status_id: entry.reporting_status_id })),
          };
        },
      };
      const pendingStore = persistence.pendingConsumerStatusStore;
      let seeded = false;
      const pendingConsumerStatusStore = {
        ...pendingStore,
        async findPending(keys, after, limit) {
          if (!seeded && keys.length) {
            seeded = true;
            await pendingStore.put(keys[0], {
              statement: { reporting_status_id: 'unrecorded-combined-status' },
              claimFingerprint: 'a'.repeat(64),
            });
          }
          return pendingStore.findPending(keys, after, limit);
        },
      };
      const create = (ownerToken, maxLoadMs, changesCheckpointStore = persistence.changesCheckpointStore) =>
        reporting.createReliableReportingConsumerV1({
          accounts: [
            {
              ...account,
              reconciliation: {
                client,
                request: { account: { account_id: account.accountId } },
                expectedPeriods: [expected],
                inspect: async () => ({ rowCount: 0, controlTotals: [] }),
                ledgerLimits: { maxLoadMs },
                now: new Date('2026-12-22T00:00:00.000Z'),
              },
            },
          ],
          persistence: { ...persistence, pendingConsumerStatusStore, changesCheckpointStore },
          ownerToken,
          runOnStart: false,
        });
      await persistence.changesCheckpointStore.compareAndSet(account, null, 'before-combined');
      const first = create('combined-first', 10);
      await assert.rejects(first.runAccount(account.accountId), { code: 'LEDGER_LIMIT_EXCEEDED' });
      await first.stop();
      const partial = await persistence.revisionReadStateStore.get(account);
      assert.ok(partial.ledgerWalk);
      assert.equal(partial.pendingStatusCursor, undefined);

      const secondReadStart = calls.length;
      const changesCheckpointStore = {
        ...persistence.changesCheckpointStore,
        async compareAndSet() {
          return 'conflict';
        },
      };
      const second = create('combined-second', 1_000, changesCheckpointStore);
      await assert.rejects(second.runAccount(account.accountId), { code: 'CHANGES_CHECKPOINT_CONFLICT' });
      await second.stop();
      const retained = await persistence.revisionReadStateStore.get(account);
      assert.ok(retained.ledgerWalk.validatedAgainst);
      assert.match(retained.pendingStatusCursor, /^[a-f0-9]{64}$/);
      assert.equal(calls[secondReadStart], Number(partial.ledgerWalk.cursor));
      assert.equal(
        await persistence.changesCheckpointStore.get(account).then(value => value.checkpoint),
        'before-combined'
      );

      const thirdReadStart = calls.length;
      const third = create('combined-third', 1_000);
      const result = await third.runAccount(account.accountId);
      await third.stop();
      assert.equal(result.state, 'reconciled');
      assert.equal((await persistence.changesCheckpointStore.get(account)).checkpoint, 'combined-snapshot');
      assert.equal(
        (await persistence.revisionReadStateStore.get(account)).pendingStatusCursor,
        retained.pendingStatusCursor
      );
      assert.equal((await persistence.revisionReadStateStore.get(account)).ledgerWalk, undefined);
      assert.equal(calls[thirdReadStart], Number(retained.ledgerWalk.cursor));
      assert.ok(calls.length >= 7);
    });
  }
);
