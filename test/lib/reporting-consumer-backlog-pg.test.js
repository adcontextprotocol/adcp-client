const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');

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
  }
);
