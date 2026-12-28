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

function obligation(configurationValue, suffix, periodOrdinal = 0) {
  const start = new Date(
    Date.parse(configurationValue.schedule.anchor) + periodOrdinal * configurationValue.schedule.periodMilliseconds
  ).toISOString();
  const end = new Date(Date.parse(start) + configurationValue.schedule.periodMilliseconds).toISOString();
  return {
    reporting_obligation_id: `${configurationValue.configurationId}-${suffix}`,
    configurationId: configurationValue.configurationId,
    account: configurationValue.account,
    sourceScope: configurationValue.sourceScope,
    delivery_config_id: configurationValue.delivery_config_id,
    delivery_config_version: configurationValue.delivery_config_version,
    periodOrdinal,
    offeringId: configurationValue.offeringId,
    report_definition_id: configurationValue.report_definition_id,
    feedPurpose: configurationValue.feedPurpose,
    requiredFinality: configurationValue.requiredFinality,
    period: { start, end, sourceTimezone: configurationValue.sourceTimezone },
    schedule: configurationValue.schedule,
    scopeResolvedAt: end,
    coverage: {
      status: 'full',
      evaluatedAt: end,
      mediaBuyIds: configurationValue.mediaBuyIds,
      fullyCoveredMediaBuyIds: configurationValue.mediaBuyIds,
      partiallyCoveredMediaBuyIds: [],
      unsupportedMediaBuyIds: [],
      unknownMediaBuyIds: [],
    },
    requestedMetrics: configurationValue.requestedMetrics,
    requestedDimensions: configurationValue.requestedDimensions,
    constituents: configurationValue.constituents,
    mediaBuyIds: configurationValue.mediaBuyIds,
    sourceSettings: configurationValue.sourceSettings,
    contract: configurationValue.contract,
    expectedAt: end,
    recoveryDeadlineAt: end,
    publicationOffsets: [],
    state: 'pending',
    nextAttemptAt: end,
    attemptCount: 0,
    semanticFingerprint: `${configurationValue.semanticFingerprint}-${suffix}`,
    createdAt: end,
  };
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

  test('retains a durable absent-family fence when the separate projection transaction fails', async () => {
    const account = randomUUID();
    const input = configuration(account, randomUUID());
    await pool.query(
      `CREATE TABLE IF NOT EXISTS app_route_acceptances (
         projection_id TEXT PRIMARY KEY,
         state TEXT NOT NULL,
         fence_revision TEXT
       )`
    );
    const accepted = await pool.connect();
    let authorization;
    try {
      await accepted.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        accepted,
        { accounts: [{ accountId: account, deliveryConfigIds: [input.delivery_config_id] }] },
        async scope => {
          await accepted.query(`INSERT INTO app_route_acceptances (projection_id, state) VALUES ($1, 'pending')`, [
            'absent-projection',
          ]);
          const fence = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'absent-projection',
            families: [{ deliveryConfigId: input.delivery_config_id }],
          });
          authorization = {
            accountId: account,
            projectionId: 'absent-projection',
            fenceRevision: fence.fenceRevision,
          };
          await accepted.query('UPDATE app_route_acceptances SET fence_revision = $2 WHERE projection_id = $1', [
            'absent-projection',
            fence.fenceRevision,
          ]);
        }
      );
      await accepted.query('COMMIT');
    } finally {
      accepted.release();
    }

    const readback = await pool.connect();
    try {
      await readback.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        readback,
        { accounts: [{ accountId: account, deliveryConfigIds: [input.delivery_config_id] }] },
        async scope => {
          const replay = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'absent-projection',
            families: [{ deliveryConfigId: input.delivery_config_id }],
          });
          assert.equal(replay.inserted, false);
          assert.equal(replay.fenceRevision, authorization.fenceRevision);
        }
      );
      await readback.query('ROLLBACK');
    } finally {
      readback.release();
    }

    const conflict = await pool.connect();
    try {
      await conflict.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          conflict,
          { accounts: [{ accountId: account, deliveryConfigIds: [input.delivery_config_id] }] },
          scope =>
            scope.recordPlanningProjection({
              accountId: account,
              projectionId: 'absent-projection',
              families: [
                {
                  deliveryConfigId: input.delivery_config_id,
                  expectedConfigurationId: randomUUID(),
                },
              ],
            })
        ),
        error => error.code === 'REPORTING_CONFIGURATION_PLANNING_PROJECTION_CONFLICT'
      );
      await conflict.query('ROLLBACK');
    } finally {
      conflict.release();
    }

    const failed = await pool.connect();
    try {
      await failed.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          failed,
          { accounts: [{ accountId: account, deliveryConfigIds: [input.delivery_config_id] }] },
          async scope => {
            await failed.query(`SELECT projection_id FROM app_route_acceptances WHERE projection_id = $1 FOR UPDATE`, [
              'absent-projection',
            ]);
            await scope.putConfiguration(input, authorization);
            await failed.query(`UPDATE app_route_acceptances SET state = 'projected' WHERE projection_id = $1`, [
              'absent-projection',
            ]);
            await scope.completePlanningProjection(authorization);
            throw new Error('route projection failed');
          }
        ),
        /route projection failed/
      );
      await failed.query('ROLLBACK');
    } finally {
      failed.release();
    }
    assert.deepEqual(
      (await pool.query('SELECT state FROM app_route_acceptances WHERE projection_id = $1', ['absent-projection']))
        .rows,
      [{ state: 'pending' }]
    );
    assert.equal(
      (
        await pool.query('SELECT 1 FROM adcp_reporting_configuration_projection_fences WHERE projection_id = $1', [
          'absent-projection',
        ])
      ).rowCount,
      1
    );
    assert.deepEqual(await store.listConfigurations(account), []);

    const projected = await pool.connect();
    try {
      await projected.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        projected,
        { accounts: [{ accountId: account, deliveryConfigIds: [input.delivery_config_id] }] },
        async scope => {
          await projected.query(`SELECT projection_id FROM app_route_acceptances WHERE projection_id = $1 FOR UPDATE`, [
            'absent-projection',
          ]);
          await scope.putConfiguration(input, authorization);
          await projected.query(`UPDATE app_route_acceptances SET state = 'projected' WHERE projection_id = $1`, [
            'absent-projection',
          ]);
          assert.equal((await scope.completePlanningProjection(authorization)).removed, true);
        }
      );
      await projected.query('COMMIT');
    } finally {
      projected.release();
    }
    assert.deepEqual(
      (await pool.query('SELECT state FROM app_route_acceptances WHERE projection_id = $1', ['absent-projection']))
        .rows,
      [{ state: 'projected' }]
    );
    assert.equal((await store.putObligation(obligation(input, 'after-projection'))).inserted, true);
  });

  test('keeps a family paused across a successor until every pending projection completes', async () => {
    const account = randomUUID();
    const predecessor = configuration(account, randomUUID(), randomUUID());
    await store.putConfiguration(predecessor);
    const existing = obligation(predecessor, 'existing');
    await store.putObligation(existing);
    const transaction = await pool.connect();
    let first;
    let second;
    try {
      await transaction.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        transaction,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        async scope => {
          first = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'successor-first',
            families: [
              {
                deliveryConfigId: predecessor.delivery_config_id,
                expectedConfigurationId: predecessor.configurationId,
                expectedPlanningEnd: null,
              },
            ],
          });
          second = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'successor-second',
            families: [
              {
                deliveryConfigId: predecessor.delivery_config_id,
                expectedConfigurationId: predecessor.configurationId,
              },
            ],
          });
        }
      );
      await transaction.query('COMMIT');
    } finally {
      transaction.release();
    }
    const successor = {
      ...predecessor,
      configurationId: randomUUID(),
      delivery_config_version: 2,
      installedAt: '2026-12-21T00:00:00.000Z',
      semanticFingerprint: randomUUID(),
    };
    const projection = await pool.connect();
    try {
      await projection.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        projection,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        async scope => {
          const authorization = {
            accountId: account,
            projectionId: 'successor-first',
            fenceRevision: first.fenceRevision,
          };
          await scope.putConfiguration(successor, authorization);
          await scope.completePlanningProjection(authorization);
        }
      );
      await projection.query('COMMIT');
    } finally {
      projection.release();
    }
    assert.equal((await store.putObligation(existing)).inserted, false);
    await assert.rejects(store.putObligation(obligation(successor, 'blocked', 1)), {
      name: 'ReportingLedgerPlanningEndedError',
    });
    const completion = await pool.connect();
    try {
      await completion.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        completion,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        scope =>
          scope.completePlanningProjection({
            accountId: account,
            projectionId: 'successor-second',
            fenceRevision: second.fenceRevision,
          })
      );
      await completion.query('COMMIT');
    } finally {
      completion.release();
    }
    assert.equal((await store.putObligation(obligation(successor, 'resumed', 1))).inserted, true);
  });

  test('tightens a finite predecessor only under the projection generation and cap fences', async () => {
    const account = randomUUID();
    const predecessor = configuration(account, randomUUID(), randomUUID());
    const successor = {
      ...predecessor,
      configurationId: randomUUID(),
      delivery_config_version: 2,
      installedAt: '2026-12-23T00:00:00.000Z',
      semanticFingerprint: randomUUID(),
    };
    await store.putConfiguration(predecessor);
    await store.putConfiguration(successor);
    const accepted = await pool.connect();
    let authorization;
    try {
      await accepted.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        accepted,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        async scope => {
          const fence = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'predecessor-tightening',
            families: [
              {
                deliveryConfigId: predecessor.delivery_config_id,
                expectedConfigurationId: successor.configurationId,
              },
            ],
          });
          authorization = {
            accountId: account,
            projectionId: 'predecessor-tightening',
            fenceRevision: fence.fenceRevision,
          };
        }
      );
      await accepted.query('COMMIT');
    } finally {
      accepted.release();
    }
    const projected = await pool.connect();
    try {
      await projected.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        projected,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        async scope => {
          const first = await scope.tightenConfigurationPlanning({
            ...authorization,
            configurationId: predecessor.configurationId,
            expectedFamilyConfigurationId: successor.configurationId,
            expectedPlanningEnd: null,
            planningEnd: '2026-12-22T00:00:00.000Z',
          });
          assert.equal(first.outcome, 'recorded');
          const locked = (await scope.listConfigurations(account)).find(
            record => record.configuration_id === predecessor.configurationId
          );
          assert.equal(locked.planning_end, '2026-12-22T00:00:00.000Z');
          const retry = await scope.tightenConfigurationPlanning({
            ...authorization,
            configurationId: predecessor.configurationId,
            expectedFamilyConfigurationId: successor.configurationId,
            expectedPlanningEnd: locked.planning_end,
            planningEnd: '2026-12-22T00:00:00.000Z',
          });
          assert.equal(retry.outcome, 'unchanged');
          const second = await scope.tightenConfigurationPlanning({
            ...authorization,
            configurationId: predecessor.configurationId,
            expectedFamilyConfigurationId: successor.configurationId,
            expectedPlanningEnd: '2026-12-22T00:00:00.000Z',
            planningEnd: '2026-12-21T00:00:00.000Z',
          });
          assert.equal(second.configuration.planningEnd, '2026-12-21T00:00:00.000Z');
          await scope.completePlanningProjection(authorization);
        }
      );
      await projected.query('COMMIT');
    } finally {
      projected.release();
    }
  });

  test('refuses a rounded projection cap when imported storage retains greater precision', async () => {
    const account = randomUUID();
    const predecessor = configuration(account, randomUUID(), randomUUID());
    await store.putConfiguration(predecessor);
    await pool.query(
      `UPDATE adcp_reporting_configurations
          SET planning_end = $2::text::timestamptz,
              data = jsonb_set(data, '{planningEnd}', to_jsonb($2::text), true)
        WHERE configuration_id = $1`,
      [predecessor.configurationId, '2026-12-21T00:00:00.123456Z']
    );
    let authorization;
    const accepted = await pool.connect();
    try {
      await accepted.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        accepted,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        async scope => {
          const fence = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'microsecond-cap-import',
            families: [
              {
                deliveryConfigId: predecessor.delivery_config_id,
                expectedConfigurationId: predecessor.configurationId,
                expectedPlanningEnd: '2026-12-21T00:00:00.123Z',
              },
            ],
          });
          authorization = {
            accountId: account,
            projectionId: 'microsecond-cap-import',
            fenceRevision: fence.fenceRevision,
          };
        }
      );
      await accepted.query('COMMIT');
    } finally {
      accepted.release();
    }
    const successor = {
      ...predecessor,
      configurationId: randomUUID(),
      delivery_config_version: 2,
      installedAt: '2026-12-22T00:00:00.000Z',
      semanticFingerprint: randomUUID(),
    };
    const projected = await pool.connect();
    try {
      await projected.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          projected,
          { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
          scope => scope.putConfiguration(successor, authorization)
        ),
        /planning end storage is inconsistent/
      );
      await projected.query('ROLLBACK');
    } finally {
      projected.release();
    }
    assert.deepEqual(await store.listConfigurations(account), [
      { ...predecessor, planningEnd: '2026-12-21T00:00:00.123456Z' },
    ]);
  });

  test('serializes projection records and preserves mixed-case replay identity', async () => {
    const account = randomUUID();
    const families = ['family-a', 'Family-B'];
    const conflict = await pool.connect();
    try {
      await conflict.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          conflict,
          { accounts: [{ accountId: account, deliveryConfigIds: families }] },
          async scope => {
            const mutable = {
              accountId: account,
              projectionId: 'concurrent-family-projection',
              families: [{ deliveryConfigId: families[0] }],
            };
            const first = scope.recordPlanningProjection(mutable);
            mutable.families[0].deliveryConfigId = families[1];
            const second = scope.recordPlanningProjection({
              accountId: account,
              projectionId: 'concurrent-family-projection',
              families: [{ deliveryConfigId: families[1] }],
            });
            await Promise.all([first, second]);
          }
        ),
        error => error.code === 'REPORTING_CONFIGURATION_PLANNING_PROJECTION_CONFLICT'
      );
      await conflict.query('ROLLBACK');
    } finally {
      conflict.release();
    }
    assert.equal(
      (
        await pool.query(
          'SELECT 1 FROM adcp_reporting_configuration_projection_fences WHERE account_id = $1 AND projection_id = $2',
          [account, 'concurrent-family-projection']
        )
      ).rowCount,
      0
    );

    const recorded = await pool.connect();
    let authorization;
    try {
      await recorded.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        recorded,
        { accounts: [{ accountId: account, deliveryConfigIds: families }] },
        async scope => {
          const first = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'mixed-case-projection',
            families: families.map(deliveryConfigId => ({ deliveryConfigId })),
          });
          const replay = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'mixed-case-projection',
            families: [...families].reverse().map(deliveryConfigId => ({ deliveryConfigId })),
          });
          assert.equal(replay.inserted, false);
          assert.equal(replay.fenceRevision, first.fenceRevision);
          authorization = {
            accountId: account,
            projectionId: 'mixed-case-projection',
            fenceRevision: first.fenceRevision,
          };
        }
      );
      await recorded.query('COMMIT');
    } finally {
      recorded.release();
    }

    const dropped = await pool.connect();
    try {
      await dropped.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          dropped,
          { accounts: [{ accountId: account, deliveryConfigIds: families }] },
          async scope => {
            void scope.completePlanningProjection(authorization);
          }
        ),
        /completion result was not observed/
      );
      await dropped.query('ROLLBACK');
    } finally {
      dropped.release();
    }
    assert.equal(
      (
        await pool.query(
          'SELECT 1 FROM adcp_reporting_configuration_projection_fences WHERE account_id = $1 AND projection_id = $2',
          [account, 'mixed-case-projection']
        )
      ).rowCount,
      2
    );

    const caught = await pool.connect();
    try {
      await caught.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          caught,
          { accounts: [{ accountId: account, deliveryConfigIds: families }] },
          async scope => {
            await scope
              .completePlanningProjection({ ...authorization, fenceRevision: `sha256:${'0'.repeat(64)}` })
              .catch(() => undefined);
          }
        ),
        error => error.code === 'REPORTING_CONFIGURATION_PLANNING_PROJECTION_CONFLICT'
      );
      await caught.query('ROLLBACK');
    } finally {
      caught.release();
    }

    const detached = await pool.connect();
    try {
      await detached.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          detached,
          { accounts: [{ accountId: account, deliveryConfigIds: families }] },
          async scope => {
            void scope.completePlanningProjection(authorization).catch(() => undefined);
          }
        ),
        /completion result was not observed/
      );
      await detached.query('ROLLBACK');
    } finally {
      detached.release();
    }

    const completed = await pool.connect();
    try {
      await completed.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        completed,
        { accounts: [{ accountId: account, deliveryConfigIds: families }] },
        async scope => {
          assert.equal((await scope.completePlanningProjection(authorization)).removed, true);
        }
      );
      await completed.query('COMMIT');
    } finally {
      completed.release();
    }

    const missing = await pool.connect();
    try {
      await missing.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          missing,
          { accounts: [{ accountId: account, deliveryConfigIds: families }] },
          scope => scope.completePlanningProjection(authorization)
        ),
        error => error.code === 'REPORTING_CONFIGURATION_PLANNING_PROJECTION_CONFLICT'
      );
      await missing.query('ROLLBACK');
    } finally {
      missing.release();
    }
  });

  test('detaches ordinary obligation identity before waiting for its account lock', async () => {
    const account = randomUUID();
    const first = configuration(account, randomUUID(), randomUUID());
    const second = configuration(account, randomUUID(), randomUUID());
    await store.putConfiguration(first);
    await store.putConfiguration(second);
    const accepted = await pool.connect();
    try {
      await accepted.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        accepted,
        { accounts: [{ accountId: account, deliveryConfigIds: [second.delivery_config_id] }] },
        async scope => {
          await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'mutable-obligation-projection',
            families: [{ deliveryConfigId: second.delivery_config_id }],
          });
        }
      );
      await accepted.query('COMMIT');
    } finally {
      accepted.release();
    }
    const blocker = await pool.connect();
    const mutable = obligation(first, 'mutable');
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${account}`,
      ]);
      const insertion = store.putObligation(mutable);
      mutable.configurationId = second.configurationId;
      mutable.delivery_config_id = second.delivery_config_id;
      mutable.reporting_obligation_id = `${second.configurationId}-mutable`;
      mutable.semanticFingerprint = second.semanticFingerprint;
      await blocker.query('ROLLBACK');
      assert.equal((await insertion).inserted, true);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    assert.equal(
      (
        await store.findObligationByOrdinal({
          account_id: account,
          configurationId: first.configurationId,
          periodOrdinal: 0,
        })
      ).configurationId,
      first.configurationId
    );
    assert.equal(
      await store.findObligationByOrdinal({
        account_id: account,
        configurationId: second.configurationId,
        periodOrdinal: 0,
      }),
      null
    );
  });

  test('requires a fresh caller snapshot and rejects overlapping scopes on one client', async () => {
    const account = randomUUID();
    const family = randomUUID();
    const repeatable = await pool.connect();
    try {
      await repeatable.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          repeatable,
          { accounts: [{ accountId: account, deliveryConfigIds: [family] }] },
          async () => undefined
        ),
        /READ COMMITTED/
      );
      await repeatable.query('ROLLBACK');
    } finally {
      repeatable.release();
    }

    const client = await pool.connect();
    const entered = deferred();
    const release = deferred();
    try {
      await client.query('BEGIN');
      const first = store.withCallerConfigurationTransaction(
        client,
        { accounts: [{ accountId: account, deliveryConfigIds: [family] }] },
        async () => {
          entered.resolve();
          await release.promise;
        }
      );
      await entered.promise;
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          client,
          { accounts: [{ accountId: account, deliveryConfigIds: [family] }] },
          async () => undefined
        ),
        /Overlapping reporting configuration scopes/
      );
      release.resolve();
      await first;
      await client.query('ROLLBACK');
    } finally {
      release.resolve();
      client.release();
    }
  });

  test('rechecks a waited generation and rejects backdated projected successors', async () => {
    const account = randomUUID();
    const predecessor = configuration(account, randomUUID(), randomUUID());
    await store.putConfiguration(predecessor);
    const accepted = await pool.connect();
    let authorization;
    try {
      await accepted.query('BEGIN');
      await store.withCallerConfigurationTransaction(
        accepted,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        async scope => {
          const fence = await scope.recordPlanningProjection({
            accountId: account,
            projectionId: 'waited-generation',
            families: [
              {
                deliveryConfigId: predecessor.delivery_config_id,
                expectedConfigurationId: predecessor.configurationId,
              },
            ],
          });
          authorization = {
            accountId: account,
            projectionId: 'waited-generation',
            fenceRevision: fence.fenceRevision,
          };
        }
      );
      await accepted.query('COMMIT');
    } finally {
      accepted.release();
    }

    const backdated = {
      ...predecessor,
      configurationId: randomUUID(),
      delivery_config_version: 2,
      installedAt: '2026-12-19T00:00:00.000Z',
      semanticFingerprint: randomUUID(),
    };
    const projected = await pool.connect();
    try {
      await projected.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          projected,
          { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
          scope => scope.putConfiguration(backdated, authorization)
        ),
        /cannot regress/
      );
      await projected.query('ROLLBACK');
    } finally {
      projected.release();
    }

    await pool.query(
      `INSERT INTO adcp_reporting_configurations
         (configuration_id, account_id, delivery_config_id, delivery_config_version,
          semantic_fingerprint, data, created_at, history_start, planning_end, subscription_key)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp(), NULL, NULL, '')`,
      [
        backdated.configurationId,
        account,
        backdated.delivery_config_id,
        backdated.delivery_config_version,
        backdated.semanticFingerprint,
        JSON.stringify(backdated),
      ]
    );
    const skewed = await pool.connect();
    try {
      await skewed.query('BEGIN');
      await assert.rejects(
        store.withCallerConfigurationTransaction(
          skewed,
          { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
          scope =>
            scope.endConfigurationPlanning({
              ...authorization,
              configurationId: predecessor.configurationId,
              planningEnd: '2026-12-20T00:00:00.000Z',
            })
        ),
        error => error.code === 'REPORTING_CONFIGURATION_GENERATION_CHANGED'
      );
      await skewed.query('ROLLBACK');
    } finally {
      skewed.release();
    }
    await pool.query('DELETE FROM adcp_reporting_configurations WHERE configuration_id = $1', [
      backdated.configurationId,
    ]);

    const successor = {
      ...predecessor,
      configurationId: randomUUID(),
      delivery_config_version: 2,
      installedAt: '2026-12-21T00:00:00.000Z',
      semanticFingerprint: randomUUID(),
    };
    const holder = await pool.connect();
    const waiting = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${account}`,
      ]);
      await holder.query(
        `INSERT INTO adcp_reporting_configurations
           (configuration_id, account_id, delivery_config_id, delivery_config_version,
            semantic_fingerprint, data, created_at, history_start, planning_end, subscription_key)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp(), NULL, NULL, '')`,
        [
          successor.configurationId,
          account,
          successor.delivery_config_id,
          successor.delivery_config_version,
          successor.semanticFingerprint,
          JSON.stringify(successor),
        ]
      );
      await waiting.query('BEGIN');
      const operation = store.withCallerConfigurationTransaction(
        waiting,
        { accounts: [{ accountId: account, deliveryConfigIds: [predecessor.delivery_config_id] }] },
        scope =>
          scope.endConfigurationPlanning({
            ...authorization,
            configurationId: predecessor.configurationId,
            planningEnd: '2026-12-21T00:00:00.000Z',
          })
      );
      await new Promise(resolve => setImmediate(resolve));
      await holder.query('COMMIT');
      await assert.rejects(operation, error => error.code === 'REPORTING_CONFIGURATION_GENERATION_CHANGED');
      await waiting.query('ROLLBACK');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await waiting.query('ROLLBACK').catch(() => undefined);
      holder.release();
      waiting.release();
    }
  });
});
