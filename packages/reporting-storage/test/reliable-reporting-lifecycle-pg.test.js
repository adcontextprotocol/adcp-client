const assert = require('node:assert/strict');
const { reportingLedgerMigrationForTest } = require('./helpers/reporting-row-storage-mode.js');
const { createHash } = require('node:crypto');
const { after, before, describe, test } = require('node:test');

const DATABASE_URL = process.env.REPORTING_LIFECYCLE_PG_URL;

describe('reliable reporting lifecycle reference', { skip: !DATABASE_URL && 'PostgreSQL URL not set' }, () => {
  const schema = `adcp_reporting_lifecycle_${process.pid}`;
  let bootstrap;
  let pool;
  let ledger;
  let sourceApi;
  let reference;
  let request;

  before(async () => {
    const { Pool } = require('pg');
    ledger = require('./helpers/ledger.js');
    sourceApi = require('@adcp/sdk/reporting/source');
    const { createReportingLifecycleReference } = require('../examples/reliable-reporting-lifecycle/index.js');
    bootstrap = new Pool({ connectionString: DATABASE_URL });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });
    await pool.query(reportingLedgerMigrationForTest(ledger));
    reference = createReportingLifecycleReference({ pool });
    request = sourceApi.redactedReportingSourceRequestV1();
  });

  after(async () => {
    if (pool) await pool.end();
    if (bootstrap) {
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  async function waitForBlockedSessions(holder, expected) {
    const {
      rows: [{ pid }],
    } = await holder.query('SELECT pg_backend_pid() AS pid');
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline) {
      const waiting = await pool.query(
        'SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [pid]
      );
      if (waiting.rows[0].count >= expected) return;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail(`expected ${expected} sessions to wait on the account lock`);
  }

  test('drives waiting, delayed, action-required, zero, restatement, and exact buyer reconciliation', async () => {
    const day = 86_400_000;
    const now = new Date();
    const anchorMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 3);
    const anchor = new Date(anchorMs).toISOString();
    const capabilities = reference.server[Symbol.for('@adcp/client.capabilities')];
    assert.ok(capabilities.compliance_testing.scenarios.includes('reporting_core_lifecycle_probe'));
    const configuration = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: reference.source.offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor,
        periodMilliseconds: day,
        deliverySlaMilliseconds: day,
        recoveryWindowMilliseconds: 2 * day,
        restatementMilliseconds: [3 * day],
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    const installed = await reference.producer.installConfiguration(configuration);
    await backdateConfiguration(pool, installed, anchor);
    const [first] = await reference.producer.planObligations(new Date(anchorMs + day).toISOString());
    assert.ok(first, 'period close freezes an obligation');
    assert.equal(
      ledger.projectReportingObligationHealthV1(first, [], new Date(anchorMs + day).toISOString()).health,
      'waiting'
    );
    assert.equal(
      ledger.projectReportingObligationHealthV1(first, [], new Date(anchorMs + 2 * day).toISOString()).health,
      'delayed'
    );
    assert.equal(
      ledger.projectReportingObligationHealthV1(first, [], new Date(anchorMs + 4 * day + 1).toISOString()).health,
      'action_required'
    );

    reference.source.notReady();
    const notReady = await reference.controls.reportingCoreLifecycleProbe({
      source: 'not-ready',
      run_worker: true,
      worker_options: {
        now: new Date(anchorMs + 2 * day).toISOString(),
        maxIterations: 1,
        retryDelayMilliseconds: 100,
      },
    });
    assert.equal(notReady.simulated.worker.notReady, 1, JSON.stringify(notReady));
    reference.source.ready();
    const published = await reference.producer.runWorker({
      now: () => new Date(anchorMs + 2 * day + 500),
      maxIterations: 1,
    });
    assert.equal(published.revisionsCommitted, 1, JSON.stringify({ published, source: reference.source.state }));
    const firstRevisions = await reference.store.listRevisions(first.reporting_obligation_id);
    assert.equal(
      ledger.projectReportingObligationHealthV1(first, firstRevisions, new Date(anchorMs + 2 * day + 500).toISOString())
        .health,
      'complete'
    );
    assert.equal(
      ledger.projectReportingObligationHealthV1(
        first,
        firstRevisions,
        new Date(anchorMs + 2 * day + 500).toISOString(),
        false
      ).health,
      'healthy'
    );

    const [second] = await reference.producer.planObligations(new Date(anchorMs + 2 * day).toISOString());
    assert.ok(second, 'the next closed period is planned');
    reference.source.zero();
    assert.equal(
      (
        await reference.producer.runWorker({
          now: () => new Date(anchorMs + 3 * day),
          maxIterations: 1,
        })
      ).revisionsCommitted,
      1
    );
    const zeroRevision = (await reference.store.listRevisions(second.reporting_obligation_id))[0];
    assert.equal(zeroRevision.binding.rowCount, 0, '[] is a real, bound zero-row period');

    reference.source.restate([{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 12, spend: '1.20' }]);
    await reference.producer.runWorker({ now: () => new Date(anchorMs + 4 * day), maxIterations: 1 });
    const restated = await reference.store.listRevisions(first.reporting_obligation_id);
    assert.equal(restated.length, 2);
    assert.equal(restated[1].supersedes_reporting_revision_id, restated[0].reporting_revision_id);

    const context = { account: { account_id: request.account.account_id }, sessionKey: 'lifecycle-reference-buyer' };
    const exact = await reference.getMediaBuyDelivery(
      { account: request.account, reporting_revision_id: restated[1].reporting_revision_id },
      context
    );
    const bytes = Buffer.from(
      sourceApi.canonicalJsonV1({
        reporting_revision_id: restated[1].reporting_revision_id,
        row_count: exact.reporting_rows.length,
        control_totals: exact.reporting_revision.control_totals,
        reporting_rows: exact.reporting_rows,
      })
    );
    assert.equal(createHash('sha256').update(bytes).digest('hex'), exact.reporting_revision_binding.content_sha256);

    const [missing] = await reference.producer.planObligations(new Date(anchorMs + 3 * day).toISOString());
    assert.ok(missing);
    assert.deepEqual(await reference.store.listRevisions(missing.reporting_obligation_id), []);
    assert.equal(
      ledger.projectReportingObligationHealthV1(missing, [], new Date(anchorMs + 7 * day + 1).toISOString()).health,
      'action_required'
    );

    const { reconcileReporting } = require('@adcp/sdk/reporting/consumer');
    const buyer = await reconcileReporting({
      client: {
        getReportingStatus: input => reference.getReportingStatus(input, context),
        syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
      },
      request: { account: request.account, period: { start: first.period.start, end: first.period.end } },
      expectedPeriods: [],
      now: new Date(),
      inspect: async () => ({
        rowCount: 0,
        controlTotals: [],
        consumerCommitRef: 'lifecycle-reference-buyer',
      }),
    });
    assert.equal(buyer.ledger.obligations.length, 1, 'buyer loaded the exact seller obligation');
    assert.equal(buyer.ledger.revisions.length, 2, 'buyer loaded the immutable Core revision chain');
    assert.ok(
      !buyer.obligations[0].reasons.includes('MISSING_CURRENT_REVISION'),
      'buyer joined the Core revision without requiring a managed materialization'
    );

    const {
      createReportingLifecycleReference,
      createSimulatedReportingSource,
    } = require('../examples/reliable-reporting-lifecycle/index.js');
    const { cadence, ...offeringBase } = sourceApi.redactedReportingSourceOfferingV1;
    const authoritativeOffering = {
      ...offeringBase,
      offeringId: 'fixture-authoritative-lifecycle',
      publicationClass: 'AUTHORITATIVE',
      revisionSemantics: 'official_with_declared_correction_policy',
      finalization: {
        schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT0S',
        worstCaseAvailabilityLag: 'P1D',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P1D',
        correctionPolicy: 'immutable_correction',
      },
    };
    const officialSource = createSimulatedReportingSource({ offering: authoritativeOffering });
    officialSource.finalize();
    const officialReference = createReportingLifecycleReference({ pool, source: officialSource });
    const officialAccount = { account_id: 'fixture-official-account' };
    const officialAnchorMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
    const installedOfficial = await officialReference.producer.installConfiguration({
      ...configuration,
      account: officialAccount,
      delivery_config_id: 'fixture-official-delivery',
      delivery_config_version: 1,
      offeringId: authoritativeOffering.offeringId,
      feedPurpose: 'billing',
      requiredFinality: 'official',
      finalityPolicy: {
        policyId: 'fixture-source-final',
        basis: 'source_final',
        sourceSignal: 'get_media_buy_delivery.is_final',
      },
      canonicalization: {
        id: 'fixture-canonical-rows',
        uri: request.contract.schemaUri,
        sha256: request.contract.schemaSha256,
        primaryKeys: ['media_buy_id'],
      },
      schedule: {
        anchor: new Date(officialAnchorMs).toISOString(),
        periodMilliseconds: day,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 3 * day,
        officialAfterMilliseconds: 0,
        restatementMilliseconds: [2 * day],
      },
    });
    await backdateConfiguration(pool, installedOfficial, new Date(officialAnchorMs).toISOString());
    const [officialObligation] = await officialReference.producer.planObligations(
      new Date(officialAnchorMs + day).toISOString(),
      { account_id: officialAccount.account_id }
    );
    assert.equal(
      (
        await officialReference.producer.runWorker({
          now: () => new Date(officialAnchorMs + day),
          maxIterations: 1,
          account_id: officialAccount.account_id,
        })
      ).revisionsCommitted,
      1
    );
    officialSource.restate([{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 11, spend: '1.10' }]);
    await officialReference.producer.runWorker({
      now: () => new Date(officialAnchorMs + 3 * day),
      maxIterations: 1,
      account_id: officialAccount.account_id,
    });
    const officialRevisions = await officialReference.store.listRevisions(officialObligation.reporting_obligation_id);
    const adjustments = await officialReference.store.listAdjustments(officialObligation.reporting_obligation_id);
    assert.equal(officialRevisions.length, 1);
    assert.equal(officialRevisions[0].finality, 'official');
    assert.equal(adjustments.length, 1);
  });

  test('persists planning bounds and fences new obligations without rewriting replayed debt', async () => {
    const day = 86_400_000;
    const now = new Date();
    const anchorMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 4);
    const anchor = new Date(anchorMs).toISOString();
    const account = { account_id: 'planning-end-pg-account' };
    const input = {
      account,
      sourceScope: request.sourceScope,
      delivery_config_id: 'planning-end-pg-delivery',
      delivery_config_version: 1,
      offeringId: reference.source.offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor,
        periodMilliseconds: day,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: day,
        restatementMilliseconds: [2 * day],
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    const installed = await reference.producer.installConfiguration(input);
    await backdateConfiguration(pool, installed, anchor);
    const obligations = await reference.producer.planObligations(new Date(anchorMs + 3 * day).toISOString(), {
      account_id: account.account_id,
    });
    const beyond = obligations.find(value => value.period.start === new Date(anchorMs + day).toISOString());
    assert.ok(beyond);
    const future = {
      ...beyond,
      reporting_obligation_id: 'planning-end-pg-future-obligation',
      periodOrdinal: beyond.periodOrdinal + 2,
      period: {
        ...beyond.period,
        start: new Date(Date.parse(beyond.period.start) + 2 * day).toISOString(),
        end: new Date(Date.parse(beyond.period.end) + 2 * day).toISOString(),
      },
    };

    const planningEnd = new Date(anchorMs + day).toISOString();
    const holder = await pool.connect();
    let cutoffPending;
    let insertPending;
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${account.account_id}`,
      ]);
      cutoffPending = reference.producer.endConfigurationPlanning({
        account_id: account.account_id,
        configurationId: installed.configurationId,
        planningEnd,
      });
      await waitForBlockedSessions(holder, 1);
      insertPending = reference.store.putObligation(future).then(
        value => ({ value }),
        error => ({ error })
      );
      await waitForBlockedSessions(holder, 2);
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${account.account_id}`,
      ]);
      holder.release();
    }
    const recorded = await cutoffPending;
    const insertResult = await insertPending;
    assert.equal(insertResult.error?.name, 'ReportingLedgerPlanningEndedError');
    assert.equal(recorded.outcome, 'recorded');
    assert.equal(recorded.configuration.semanticFingerprint, installed.semanticFingerprint);
    assert.equal(recorded.configuration.installedAt, anchor);
    const replayedConfiguration = await reference.producer.installConfiguration(input);
    assert.equal(replayedConfiguration.planningEnd, planningEnd);
    assert.equal(replayedConfiguration.semanticFingerprint, installed.semanticFingerprint);
    assert.equal((await reference.store.putObligation(beyond)).inserted, false);
    const storedPlanningEnd = await pool.query(
      `SELECT planning_end = (data->>'planningEnd')::timestamptz AS consistent
         FROM adcp_reporting_configurations WHERE configuration_id = $1`,
      [installed.configurationId]
    );
    assert.deepEqual(storedPlanningEnd.rows, [{ consistent: true }]);
    await assert.rejects(
      pool.query(
        `UPDATE adcp_reporting_configurations SET data = jsonb_set(data, '{planningEnd}', 'null'::jsonb)
          WHERE configuration_id = $1`,
        [installed.configurationId]
      ),
      error => error.code === '23514'
    );
    await assert.rejects(
      pool.query(
        `UPDATE adcp_reporting_configurations SET data = data - 'planningEnd'
          WHERE configuration_id = $1`,
        [installed.configurationId]
      ),
      error => error.code === '23514'
    );
    await assert.rejects(
      reference.store.endConfigurationPlanning({
        account_id: account.account_id,
        configurationId: installed.configurationId,
        planningEnd: planningEnd.replace('.000Z', '.0000Z'),
      }),
      /millisecond precision/
    );

    const recovered = await reference.producer.runWorker({
      now: () => new Date(anchorMs + 3 * day + 1),
      maxIterations: 10,
      account_id: account.account_id,
    });
    assert.equal(recovered.failed, 0);
    assert.equal((await reference.store.listRevisions(beyond.reporting_obligation_id)).length, 1);
    reference.source.restate([{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 9, spend: '0.90' }]);
    const restated = await reference.producer.runWorker({
      now: () => new Date(anchorMs + 5 * day),
      maxIterations: 20,
      account_id: account.account_id,
    });
    assert.equal(restated.failed, 0);
    assert.equal((await reference.store.listRevisions(beyond.reporting_obligation_id)).length, 2);

    await assert.rejects(reference.store.putObligation(future), { name: 'ReportingLedgerPlanningEndedError' });
    assert.deepEqual(
      await reference.producer.planObligations(new Date(anchorMs + 6 * day).toISOString(), {
        account_id: account.account_id,
      }),
      []
    );
    assert.equal(
      (
        await reference.producer.endConfigurationPlanning({
          account_id: account.account_id,
          configurationId: installed.configurationId,
          planningEnd,
        })
      ).outcome,
      'unchanged'
    );
    await assert.rejects(
      reference.producer.endConfigurationPlanning({
        account_id: account.account_id,
        configurationId: installed.configurationId,
        planningEnd: new Date(anchorMs + 2 * day).toISOString(),
      }),
      error => error.code === 'REPORTING_CONFIGURATION_PLANNING_END_CONFLICT'
    );

    const successor = await reference.producer.installConfiguration({ ...input, delivery_config_version: 2 });
    const unchanged = await reference.producer.endConfigurationPlanning({
      account_id: account.account_id,
      configurationId: installed.configurationId,
      planningEnd,
    });
    assert.equal(unchanged.outcome, 'unchanged');
    assert.equal(successor.planningEnd, undefined);

    const active = await reference.producer.installConfiguration({
      ...input,
      delivery_config_id: 'planning-end-pg-active',
      delivery_config_version: 1,
    });
    await reference.producer.installConfiguration({
      ...input,
      delivery_config_id: 'planning-end-pg-active',
      delivery_config_version: 2,
    });
    await assert.rejects(
      reference.producer.endConfigurationPlanning({
        account_id: account.account_id,
        configurationId: active.configurationId,
        planningEnd,
      }),
      error => error.code === 'REPORTING_CONFIGURATION_GENERATION_CHANGED'
    );

    const raceInput = {
      ...input,
      delivery_config_id: 'planning-projection-race',
      delivery_config_version: 1,
    };
    const raceConfiguration = await reference.producer.installConfiguration(raceInput);
    await backdateConfiguration(pool, raceConfiguration, anchor);
    const [raceExisting] = await reference.producer.planObligations(new Date(anchorMs + 2 * day).toISOString(), {
      account_id: account.account_id,
      configurationId: raceConfiguration.configurationId,
      maxObligations: 1,
    });
    const raceCandidate = {
      ...raceExisting,
      reporting_obligation_id: 'planning-projection-race-candidate',
      periodOrdinal: raceExisting.periodOrdinal + 4,
      period: {
        ...raceExisting.period,
        start: new Date(Date.parse(raceExisting.period.start) + 4 * day).toISOString(),
        end: new Date(Date.parse(raceExisting.period.end) + 4 * day).toISOString(),
      },
      semanticFingerprint: `sha256:${createHash('sha256').update('planning-projection-race').digest('hex')}`,
    };
    const raceHolder = await pool.connect();
    const projectionClient = await pool.connect();
    let projectionPending;
    let raceInsertPending;
    try {
      await raceHolder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${account.account_id}`,
      ]);
      await projectionClient.query('BEGIN');
      projectionPending = reference.store
        .withCallerConfigurationTransaction(
          projectionClient,
          {
            accounts: [{ accountId: account.account_id, deliveryConfigIds: [raceConfiguration.delivery_config_id] }],
          },
          scope =>
            scope.recordPlanningProjection({
              accountId: account.account_id,
              projectionId: 'planning-projection-race',
              families: [
                {
                  deliveryConfigId: raceConfiguration.delivery_config_id,
                  expectedConfigurationId: raceConfiguration.configurationId,
                  expectedPlanningEnd: null,
                },
              ],
            })
        )
        .then(async value => {
          await projectionClient.query('COMMIT');
          return value;
        });
      await waitForBlockedSessions(raceHolder, 1);
      raceInsertPending = reference.store.putObligation(raceCandidate).then(
        value => ({ value }),
        error => ({ error })
      );
      await waitForBlockedSessions(raceHolder, 2);
    } finally {
      await raceHolder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${account.account_id}`,
      ]);
      raceHolder.release();
    }
    await projectionPending;
    const raceInsertResult = await raceInsertPending;
    projectionClient.release();
    assert.equal(raceInsertResult.error?.name, 'ReportingLedgerPlanningEndedError');
  });
});

async function backdateConfiguration(pool, configuration, installedAt) {
  const data = { ...configuration, installedAt };
  await pool.query(
    `UPDATE adcp_reporting_configurations
        SET data = $2::jsonb
      WHERE configuration_id = $1`,
    [configuration.configurationId, JSON.stringify(data)]
  );
}
