'use strict';

const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { randomUUID } = require('node:crypto');
const { before, after, describe, test } = require('node:test');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;

function deferred() {
  let resolve;
  const promise = new Promise(yes => {
    resolve = yes;
  });
  return { promise, resolve };
}

function configuration(account, id, family = id, version = 1) {
  const request = require('@adcp/sdk/reporting/source').redactedReportingSourceRequestV1();
  return {
    configurationId: id,
    account: { account_id: account },
    sourceScope: request.sourceScope,
    delivery_config_id: family,
    delivery_config_version: version,
    offeringId: 'offering',
    report_definition_id: request.report_definition_id,
    feedPurpose: 'analytics',
    requiredFinality: 'snapshot',
    requestedMetrics: request.requestedMetrics,
    requestedDimensions: request.requestedDimensions,
    constituents: request.coverage.constituents,
    mediaBuyIds: request.coverage.mediaBuyIds,
    sourceTimezone: 'UTC',
    schedule: {
      anchor: '2026-12-20T00:00:00.000Z',
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 86_400_000,
    },
    sourceSettings: request.sourceSettings,
    contract: request.contract,
    installedAt: '2026-12-20T00:00:00.000Z',
    semanticFingerprint: id,
  };
}

function request(accountId, deliveryConfigIds) {
  return { accountId, deliveryConfigIds, deadline: new Date(Date.now() + 10_000) };
}

function containsCompleteEffects(rows, effects) {
  if (!effects.records.length) return false;
  return effects.records.every(expected => {
    const matches = rows.filter(row => row.configuration_id === expected.configuration_id);
    return matches.length === 1 && isDeepStrictEqual(matches[0], expected);
  });
}

describe('configuration scope on PostgreSQL', { skip: !DATABASE_URL && 'PostgreSQL URL not set' }, () => {
  const schema = `configuration_scope_${randomUUID().replaceAll('-', '')}`;
  let bootstrap;
  let pool;
  let ledger;
  let store;

  before(async () => {
    const { Pool } = require('pg');
    ledger = require('./helpers/ledger.js');
    bootstrap = new Pool({ connectionString: DATABASE_URL });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"`, max: 6 });
    await pool.query(reportingLedgerMigrationForTest(ledger));
    store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
  });

  after(async () => {
    if (pool) await pool.end();
    if (bootstrap) {
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  test('uses one backend and transaction for reads, inserts, replay and final validation', async () => {
    const account = randomUUID();
    const input = configuration(account, randomUUID());
    const observations = [];
    let connections = 0;
    const observed = newReportingLedgerStoreForTest(
      ledger,
      {
        query() {
          throw new Error('Scope used pooled query');
        },
        async connect() {
          connections++;
          const client = await pool.connect();
          let transaction = false;
          return {
            async query(sql, values) {
              if (transaction && sql.includes('adcp_reporting_configurations')) {
                const identity = await client.query('SELECT pg_backend_pid() AS pid, txid_current()::text AS xid');
                observations.push(identity.rows[0]);
              }
              const result = await client.query(sql, values);
              if (sql === 'BEGIN') transaction = true;
              if (sql === 'COMMIT' || sql === 'ROLLBACK') transaction = false;
              return result;
            },
            release: error => client.release(error),
          };
        },
      },
      { acknowledgeIsolatedDatabase: true }
    );
    const result = await observed.withConfigurationScope(
      request(account, [input.delivery_config_id]),
      async scope => {
        assert.deepEqual(await scope.listConfigurations(), []);
        const first = await scope.putConfiguration(input);
        const replay = await scope.putConfiguration(input);
        assert.equal(first.inserted, true);
        assert.equal(replay.inserted, false);
        assert.deepEqual(first.record, replay.record);
        assert.match(first.record.created_at, /\.\d{6}Z$/);
        return first.record;
      },
      async (reader, effects) => {
        assert.deepEqual(await reader.listConfigurations(), effects.records);
      }
    );
    assert.equal(result.cleanup.outcome, 'released');
    assert.equal(connections, 1);
    assert.ok(observations.length >= 7);
    assert.equal(new Set(observations.map(value => `${value.pid}/${value.xid}`)).size, 1);
    const timestamp = await pool.query(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS value
       FROM adcp_reporting_configurations WHERE configuration_id = $1`,
      [input.configurationId]
    );
    assert.equal(result.value.created_at, timestamp.rows[0].value);
  });

  test('orders competing scopes and protects an empty family with account and family locks', async () => {
    const account = randomUUID();
    const family = randomUUID();
    const entered = deferred();
    const finish = deferred();
    const first = store.withConfigurationScope(
      request(account, [family]),
      async scope => {
        assert.deepEqual(await scope.listConfigurations(), []);
        entered.resolve();
        await finish.promise;
      },
      async () => undefined
    );
    await entered.promise;
    const probe = await pool.connect();
    try {
      await probe.query('BEGIN');
      const locks = await probe.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS account,
                pg_try_advisory_xact_lock(hashtextextended($2, 0)) AS family`,
        [`adcp-reporting-account:${account}`, `adcp-reporting-config:${account}:${family}`]
      );
      assert.deepEqual(locks.rows[0], { account: false, family: false });
      await probe.query('ROLLBACK');
      let secondEntered = false;
      const second = store.withConfigurationScope(
        request(account, [family]),
        async scope => {
          secondEntered = true;
          return scope.listConfigurations();
        },
        async () => undefined
      );
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(secondEntered, false);
      finish.resolve();
      await first;
      assert.deepEqual((await second).value, []);
    } finally {
      finish.resolve();
      await first;
      probe.release();
    }
  });

  test('rolls back every insertion when validation fails and preserves standalone semantics', async () => {
    const account = randomUUID();
    const a = configuration(account, randomUUID());
    const b = configuration(account, randomUUID());
    await assert.rejects(
      store.withConfigurationScope(
        request(account, [a.delivery_config_id, b.delivery_config_id]),
        async scope => {
          await scope.putConfiguration(a);
          await scope.putConfiguration(b);
        },
        async () => {
          throw new Error('validation refused');
        }
      ),
      /validation refused/
    );
    assert.deepEqual(await store.listConfigurations(account), []);
    const first = await store.putConfiguration(a);
    assert.deepEqual(Object.keys(first).sort(), ['inserted', 'value']);
    assert.equal(first.inserted, true);
    const replay = await store.putConfiguration({ ...a, offeringId: 'standalone fingerprint replay' });
    assert.equal(replay.inserted, false);
    assert.equal(replay.value.offeringId, a.offeringId);
    await assert.rejects(
      store.withConfigurationScope(
        request(account, [a.delivery_config_id]),
        scope => scope.putConfiguration({ ...a, offeringId: 'unequal content with equal fingerprint' }),
        async () => undefined
      ),
      /complete content/
    );
    await assert.rejects(
      store.withConfigurationScope(
        request(account, [a.delivery_config_id]),
        scope => scope.putConfiguration({ ...a, configurationId: randomUUID() }),
        async () => undefined
      ),
      /complete content/
    );
    const otherFamily = randomUUID();
    await assert.rejects(
      store.withConfigurationScope(
        request(account, [otherFamily]),
        scope => scope.putConfiguration({ ...a, delivery_config_id: otherFamily }),
        async () => undefined
      ),
      /complete content/
    );
    const successor = { ...a, configurationId: randomUUID(), delivery_config_version: 2 };
    await store.withConfigurationScope(
      request(account, [a.delivery_config_id]),
      scope => scope.putConfiguration(successor),
      async () => undefined
    );
    await assert.rejects(
      store.withConfigurationScope(
        request(account, [a.delivery_config_id]),
        scope => scope.putConfiguration(a),
        async () => undefined
      ),
      /cannot regress/
    );
  });

  test('unknown COMMIT recovery compares every exact effect and never recovers the provisional value', async () => {
    const account = randomUUID();
    const a = configuration(account, randomUUID());
    const b = configuration(account, randomUUID());
    await store.putConfiguration(a);
    let lost = false;
    const uncertain = newReportingLedgerStoreForTest(
      ledger,
      {
        query: (...args) => pool.query(...args),
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql, values) {
              const result = await client.query(sql, values);
              if (sql === 'COMMIT' && !lost) {
                lost = true;
                throw new Error('acknowledgement lost after actual PostgreSQL COMMIT');
              }
              return result;
            },
            release: error => client.release(error),
          };
        },
      },
      { acknowledgeIsolatedDatabase: true }
    );
    let manifest;
    await assert.rejects(
      uncertain.withConfigurationScope(
        request(account, [a.delivery_config_id, b.delivery_config_id]),
        async scope => {
          assert.equal((await scope.putConfiguration(a)).inserted, false);
          assert.equal((await scope.putConfiguration(b)).inserted, true);
          return { provisional: randomUUID() };
        },
        async () => undefined
      ),
      error => {
        assert.ok(error instanceof ledger.ReportingConfigurationCommitUnknownError);
        assert.equal('value' in error, false);
        manifest = error.effects;
        assert.equal(manifest.records.length, 2);
        return true;
      }
    );
    const inspect = () => {
      let finding;
      return store.withConfigurationScope(
        request(account, manifest.deliveryConfigIds),
        async reader => {
          finding = containsCompleteEffects(await reader.listConfigurations(), manifest);
          return finding;
        },
        async reader => {
          assert.equal(containsCompleteEffects(await reader.listConfigurations(), manifest), finding);
        }
      );
    };
    assert.equal((await inspect()).value, true);
    const unrelatedGeneration = configuration(account, randomUUID(), b.delivery_config_id, 2);
    await store.withConfigurationScope(
      request(account, [b.delivery_config_id]),
      scope => scope.putConfiguration(unrelatedGeneration),
      async () => undefined
    );
    assert.equal((await inspect()).value, true);
    await pool.query(
      "UPDATE adcp_reporting_configurations SET created_at = created_at + interval '1 microsecond' WHERE configuration_id = $1",
      [b.configurationId]
    );
    assert.equal((await inspect()).value, false);
    await pool.query('UPDATE adcp_reporting_configurations SET created_at = $2 WHERE configuration_id = $1', [
      b.configurationId,
      manifest.records.find(record => record.configuration_id === b.configurationId).created_at,
    ]);
    await pool.query(
      "UPDATE adcp_reporting_configurations SET data = jsonb_set(data, '{offeringId}', '\"changed\"'::jsonb) WHERE configuration_id = $1",
      [b.configurationId]
    );
    assert.equal((await inspect()).value, false);
    await pool.query('UPDATE adcp_reporting_configurations SET data = $2::jsonb WHERE configuration_id = $1', [
      b.configurationId,
      JSON.stringify(b),
    ]);
    await store.extendConfigurationHistory({
      configurationId: a.configurationId,
      historyStart: '2026-12-19T00:00:00.000Z',
      historyStartOrdinal: -1,
    });
    assert.equal((await inspect()).value, false);
    await pool.query(
      'UPDATE adcp_reporting_configurations SET data = $2::jsonb, history_start = NULL WHERE configuration_id = $1',
      [a.configurationId, JSON.stringify(a)]
    );
    await pool.query('DELETE FROM adcp_reporting_configurations WHERE configuration_id = $1', [b.configurationId]);
    assert.equal((await inspect()).value, false);
    await pool.query('DELETE FROM adcp_reporting_configurations WHERE account_id = $1', [account]);
    assert.equal((await inspect()).value, false);
    assert.equal(containsCompleteEffects([], { ...manifest, records: [] }), false);
  });

  test('treats an actual aborted-transaction COMMIT rollback tag as noncommit', async () => {
    const account = randomUUID();
    const input = configuration(account, randomUUID());
    const aborted = newReportingLedgerStoreForTest(
      ledger,
      {
        query: (...args) => pool.query(...args),
        async connect() {
          const client = await pool.connect();
          return {
            async query(sql, values) {
              if (sql === 'COMMIT') {
                await assert.rejects(client.query('SELECT 1 / 0'));
              }
              return client.query(sql, values);
            },
            release: error => client.release(error),
          };
        },
      },
      { acknowledgeIsolatedDatabase: true }
    );
    await assert.rejects(
      aborted.withConfigurationScope(
        request(account, [input.delivery_config_id]),
        scope => scope.putConfiguration(input),
        async () => undefined
      ),
      error => {
        assert.equal(error instanceof ledger.ReportingConfigurationCommitUnknownError, false);
        assert.match(error.message, /rolled back/);
        return true;
      }
    );
    assert.deepEqual(await store.listConfigurations(account), []);
  });
});
