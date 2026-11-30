/**
 * A provisional (snapshot) feed and an official feed for the same account, report, media buys and period,
 * against the PostgreSQL store. Each obligation reads and acknowledges its own revision, the snapshot
 * obligation's `received` is never superseded by `revision_missing` once the official close publishes, and
 * the exact-revision reader is told which obligation each read is for.
 *
 * REPORTING_LEDGER_PG_URL=postgres://localhost/test npm test --workspace=@adcp/reporting-storage -- test/reporting-consumer-finality-siblings-pg.test.js
 */
const assert = require('node:assert/strict');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');
const { after, before, describe, test } = require('node:test');

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const RECOVERY_SECONDS = 3_600;
const SNAPSHOT_SLA_SECONDS = 3_600;
const OFFICIAL_SLA_SECONDS = 6 * 3_600;
const FINALITY_POLICY = { policyId: 'fixture-source-final', basis: 'source_final' };

describe(
  'snapshot and official obligations for one slice (PostgreSQL)',
  { skip: !DATABASE_URL && 'PostgreSQL URL not set' },
  () => {
    const schema = `adcp_reporting_finality_siblings_${process.pid}`;
    let bootstrapPool;
    let pool;

    before(async () => {
      const { Pool } = require('pg');
      const ledger = require('./helpers/ledger.js');
      bootstrapPool = new Pool({ connectionString: DATABASE_URL });
      await bootstrapPool.query(`CREATE SCHEMA "${schema}"`);
      pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });
      await pool.query(reportingLedgerMigrationForTest(ledger));
    });

    after(async () => {
      if (pool) await pool.end();
      if (bootstrapPool) {
        await bootstrapPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await bootstrapPool.end();
      }
    });

    test('each obligation reads and acknowledges its own revision', async () => {
      const ledger = require('./helpers/ledger.js');
      const sourceApi = require('@adcp/sdk/reporting/source');
      const { reconcileReporting } = require('@adcp/sdk/reporting/consumer');
      const store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
      const request = sourceApi.redactedReportingSourceRequestV1();

      // The store dates `ledger_as_of` from the database clock, so the period is placed against the wall
      // clock: it ended at least nine hours ago, so both feeds' consumer-status deadlines have passed.
      const wallClock = Date.now();
      const midnight = Date.UTC(
        new Date(wallClock).getUTCFullYear(),
        new Date(wallClock).getUTCMonth(),
        new Date(wallClock).getUTCDate()
      );
      const end = wallClock - midnight >= 9 * HOUR ? midnight : midnight - DAY;
      const anchor = end - DAY;

      const snapshotOffering = sourceApi.redactedReportingSourceOfferingV1;
      const { cadence, ...base } = structuredClone(snapshotOffering);
      const officialOffering = {
        ...base,
        offeringId: 'fixture-daily-official',
        publicationClass: 'AUTHORITATIVE',
        revisionSemantics: 'official_with_declared_correction_policy',
        finalization: {
          schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
          expectedAvailabilityLag: 'PT0S',
          worstCaseAvailabilityLag: 'PT6H',
          triggerSupport: cadence.triggerSupport,
          correctionWindow: 'P3D',
          correctionPolicy: 'immutable_correction',
        },
      };
      const snapshotProducer = ledger.createReportingProducer({
        store,
        source: sourceApi.createInlineReportingSourceExecutor(
          () => [{ media_buy_id: 'fixture-media-buy', impressions: 3, spend: '1.2500' }],
          snapshotOffering
        ),
        offerings: [snapshotOffering],
        contact: { name: 'Reporting operations' },
      });
      const officialProducer = ledger.createReportingProducer({
        store,
        source: sourceApi.createInlineReportingSourceExecutor(
          (slice, context) => ({
            reporting_period: { start: slice.start_date, end: slice.end_date },
            currency: context.sourceSettings.currency,
            reporting_rows: [{ media_buy_id: 'fixture-media-buy', impressions: 4, spend: '1.5000' }],
            is_final: true,
          }),
          officialOffering
        ),
        offerings: [officialOffering],
        contact: { name: 'Reporting operations' },
      });
      const generation = (deliveryConfigId, slaSeconds) => ({
        account: request.account,
        sourceScope: request.sourceScope,
        delivery_config_id: deliveryConfigId,
        delivery_config_version: 1,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'analytics',
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: 'UTC',
        schedule: {
          anchor: new Date(anchor).toISOString(),
          periodMilliseconds: DAY,
          deliverySlaMilliseconds: slaSeconds * 1_000,
          recoveryWindowMilliseconds: RECOVERY_SECONDS * 1_000,
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      });
      const installed = [
        await snapshotProducer.installConfiguration({
          ...generation('pacing-snapshot', SNAPSHOT_SLA_SECONDS),
          offeringId: snapshotOffering.offeringId,
          requiredFinality: 'snapshot',
        }),
        await officialProducer.installConfiguration({
          ...generation('billing-official', OFFICIAL_SLA_SECONDS),
          offeringId: officialOffering.offeringId,
          requiredFinality: 'official',
          finalityPolicy: { ...FINALITY_POLICY, sourceSignal: 'get_media_buy_delivery.is_final' },
        }),
      ];
      for (const configuration of installed) {
        await pool.query(`UPDATE adcp_reporting_configurations SET data = $2::jsonb WHERE configuration_id = $1`, [
          configuration.configurationId,
          JSON.stringify({ ...configuration, installedAt: new Date(anchor).toISOString() }),
        ]);
      }

      const planned = await snapshotProducer.planObligations(new Date(end).toISOString());
      const snapshotObligation = planned.find(item => item.delivery_config_id === 'pacing-snapshot');
      const officialObligation = planned.find(item => item.delivery_config_id === 'billing-official');
      assert.ok(snapshotObligation && officialObligation);

      const context = { account: { account_id: request.account.account_id }, sessionKey: 'siblings-buyer' };
      const resolveConsumerId = ctx => `session:${ctx.sessionKey}`;
      const getReportingStatus = ledger.createReportingStatusHandler(store, { resolveConsumerId });
      const getMediaBuyDelivery = ledger.createReportingDeliveryHandler(store);
      const syncReportingStatus = ledger.createSyncReportingStatusHandler(store, { resolveConsumerId });
      const reads = [];
      const posted = [];
      const client = {
        getReportingStatus: params => getReportingStatus(params, context),
        getMediaBuyDelivery: (params, options) => {
          reads.push([params.reporting_revision_id, options?.reportingObligation]);
          return getMediaBuyDelivery(params, context);
        },
        syncReportingStatus: async params => {
          const response = await syncReportingStatus(params, context);
          posted.push(...params.statuses);
          return response;
        },
        syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
      };
      const expectedFor = (deliveryConfigId, overrides) => ({
        deliveryConfigId,
        deliveryConfigVersion: 1,
        reportDefinitionId: request.report_definition_id,
        feedPurpose: 'analytics',
        reportingProfile: request.contract.reportingProfile,
        mediaBuyIds: [...request.coverage.mediaBuyIds],
        destinationRef: undefined,
        deliveryMethod: undefined,
        reconciliationMode: 'delivery_only',
        coverageRequirement: 'full',
        coverage: {
          status: 'full',
          media_buy_ids: [...request.coverage.mediaBuyIds],
          fully_covered_media_buy_ids: [...request.coverage.mediaBuyIds],
          partially_covered_media_buy_ids: [],
          unsupported_media_buy_ids: [],
          unknown_media_buy_ids: [],
          package_ids: [],
          covered_package_ids: [],
          unsupported_package_ids: [],
          unknown_package_ids: [],
        },
        reportDefinitionUri: request.contract.reportDefinitionUri,
        reportDefinitionSha256: request.contract.reportDefinitionSha256,
        schemaVersion: request.contract.schemaVersion,
        schemaUri: request.contract.schemaUri,
        schemaSha256: request.contract.schemaSha256,
        schemaDialect: request.contract.schemaDialect,
        schemaRefPolicy: request.contract.schemaRefPolicy,
        verificationProfile: 'manifest_checksums',
        periodStart: snapshotObligation.period.start,
        periodEnd: snapshotObligation.period.end,
        automatedRecoveryWindowSeconds: RECOVERY_SECONDS,
        ...overrides,
      });
      const expected = [
        expectedFor('pacing-snapshot', { requiredFinality: 'snapshot', deliverySlaSeconds: SNAPSHOT_SLA_SECONDS }),
        expectedFor('billing-official', {
          requiredFinality: 'official',
          deliverySlaSeconds: OFFICIAL_SLA_SECONDS,
          officialFinality: FINALITY_POLICY,
        }),
      ];
      const reconcile = () =>
        reconcileReporting({
          client,
          request: {
            account: request.account,
            period: { start: snapshotObligation.period.start, end: snapshotObligation.period.end },
          },
          expectedPeriods: expected,
          now: new Date(),
          inspect: async () => ({ rowCount: 0, controlTotals: [] }),
        });
      const planFor = (result, deliveryConfigId) =>
        result.consumerStatuses.find(plan => plan.deliveryConfigId === deliveryConfigId);

      // The pacing feed publishes; the official close has not.
      assert.equal(
        (await snapshotProducer.runWorker({ now: () => new Date(end + HOUR), maxIterations: 2 })).revisionsCommitted,
        1
      );
      const [snapshotRevision] = await store.listRevisions(snapshotObligation.reporting_obligation_id);
      const first = await reconcile();
      assert.deepEqual(first.failedConsumerStatuses, []);
      assert.deepEqual(
        first.postedConsumerStatuses
          .map(plan => [plan.deliveryConfigId, plan.consumerStatus, plan.reportingRevisionId])
          .sort(),
        [
          // Past its deadline with no official revision: that one really is missing.
          ['billing-official', 'revision_missing', undefined],
          ['pacing-snapshot', 'received', snapshotRevision.reporting_revision_id],
        ]
      );

      // The official close publishes.
      assert.equal(
        (await officialProducer.runWorker({ now: () => new Date(end + 7 * HOUR), maxIterations: 2 }))
          .revisionsCommitted,
        1
      );
      const [officialRevision] = await store.listRevisions(officialObligation.reporting_obligation_id);
      assert.equal(officialRevision.finality, 'official');
      reads.length = 0;
      const second = await reconcile();
      assert.deepEqual(second.failedConsumerStatuses, []);
      assert.equal(second.ledger.revisions.length, 2);
      assert.equal(planFor(second, 'pacing-snapshot').consumerStatus, 'received');
      assert.equal(planFor(second, 'pacing-snapshot').reportingRevisionId, snapshotRevision.reporting_revision_id);
      assert.equal(planFor(second, 'pacing-snapshot').suppressed, 'unchanged');
      assert.deepEqual(
        second.postedConsumerStatuses.map(plan => [
          plan.deliveryConfigId,
          plan.consumerStatus,
          plan.reportingRevisionId,
        ]),
        [['billing-official', 'received', officialRevision.reporting_revision_id]]
      );
      for (const result of second.obligations) {
        assert.ok(!result.reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE'), result.reportingObligationId);
        assert.ok(!result.reasons.includes('EXPECTED_FINALITY_POLICY_MISMATCH'), result.reportingObligationId);
      }
      const obligationRef = obligation => ({
        reportingObligationId: obligation.reporting_obligation_id,
        deliveryConfigId: obligation.delivery_config_id,
        deliveryConfigVersion: 1,
      });
      assert.deepEqual(
        [...reads].sort((left, right) => left[0].localeCompare(right[0])),
        [
          [snapshotRevision.reporting_revision_id, obligationRef(snapshotObligation)],
          [officialRevision.reporting_revision_id, obligationRef(officialObligation)],
        ].sort((left, right) => left[0].localeCompare(right[0]))
      );

      // Nothing more to say, and the snapshot chain never went back to revision_missing.
      const third = await reconcile();
      assert.deepEqual(third.postedConsumerStatuses, []);
      assert.deepEqual(
        posted
          .filter(item => item.delivery_config_id === 'pacing-snapshot')
          .map(item => [item.consumer_status, item.reporting_revision_id]),
        [['received', snapshotRevision.reporting_revision_id]]
      );
    });
  }
);
