/**
 * `expected_at` plus `automated_recovery_window_seconds` is the consumer-status deadline: the latest a
 * buyer may post a current status, not the earliest it may read. Against the PostgreSQL store, a
 * revision the seller lists before that deadline is read and acknowledged on the next reconcile, a
 * restatement is read when listed, and a period with no revision is reported missing only once its
 * deadline has passed.
 *
 * REPORTING_LEDGER_PG_URL=postgres://localhost/test npm test --workspace=@adcp/reporting-storage -- test/reporting-consumer-early-read-pg.test.js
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
const SLA_SECONDS = 3_600;
// The buyer's recovery-window pin. The store dates `ledger_as_of` from the database clock, so the
// periods are chosen relative to the wall clock: the latest period (A) ended 2 to 26 hours ago and
// its deadline is still ahead, while the one before it (B) ended a day earlier and its deadline has
// passed.
const RECOVERY_SECONDS = 25 * 3_600;

describe(
  'reporting consumer reads a listed revision before the consumer-status deadline (PostgreSQL)',
  { skip: !DATABASE_URL && 'PostgreSQL URL not set' },
  () => {
    const schema = `adcp_reporting_early_read_${process.pid}`;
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

    test('received and its restatement post when listed; revision_missing waits for the deadline', async () => {
      const ledger = require('./helpers/ledger.js');
      const sourceApi = require('@adcp/sdk/reporting/source');
      const { reconcileReporting } = require('@adcp/sdk/reporting/consumer');
      const store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
      const request = sourceApi.redactedReportingSourceRequestV1();

      const wallClock = Date.now();
      const midnight = Date.UTC(
        new Date(wallClock).getUTCFullYear(),
        new Date(wallClock).getUTCMonth(),
        new Date(wallClock).getUTCDate()
      );
      // Two hours of headroom, so A's first publication and its restatement are both in the past.
      const endA = wallClock - midnight >= 2 * HOUR ? midnight : midnight - DAY;
      const endB = endA - DAY;
      const anchor = endB - DAY;

      let rows = [{ media_buy_id: 'fixture-media-buy', impressions: 3, spend: '1.2500' }];
      let unpublishedObligationId;
      const source = sourceApi.createInlineReportingSourceExecutor((_request, context) => {
        if (context.reporting_obligation_id === unpublishedObligationId) {
          throw new sourceApi.ReportingSourceNotReadyError();
        }
        return rows;
      }, sourceApi.redactedReportingSourceOfferingV1);
      const producer = ledger.createReportingProducer({
        store,
        source,
        offerings: [sourceApi.redactedReportingSourceOfferingV1],
        contact: { name: 'Reporting operations' },
      });
      const installed = await producer.installConfiguration({
        account: request.account,
        sourceScope: request.sourceScope,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        offeringId: request.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: 'UTC',
        schedule: {
          anchor: new Date(anchor).toISOString(),
          periodMilliseconds: DAY,
          deliverySlaMilliseconds: SLA_SECONDS * 1_000,
          recoveryWindowMilliseconds: RECOVERY_SECONDS * 1_000,
          restatementMilliseconds: [2 * HOUR],
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      });
      await pool.query(`UPDATE adcp_reporting_configurations SET data = $2::jsonb WHERE configuration_id = $1`, [
        installed.configurationId,
        JSON.stringify({ ...installed, installedAt: new Date(anchor).toISOString() }),
      ]);

      const planned = await producer.planObligations(new Date(endA).toISOString());
      const obligationA = planned.find(item => Date.parse(item.period.end) === endA);
      const obligationB = planned.find(item => Date.parse(item.period.end) === endB);
      assert.ok(obligationA && obligationB);
      // B's source never becomes ready, so B never has a revision.
      unpublishedObligationId = obligationB.reporting_obligation_id;

      const context = { account: { account_id: request.account.account_id }, sessionKey: 'early-read-buyer' };
      const resolveConsumerId = ctx => `session:${ctx.sessionKey}`;
      const getReportingStatus = ledger.createReportingStatusHandler(store, { resolveConsumerId });
      const getMediaBuyDelivery = ledger.createReportingDeliveryHandler(store);
      const syncReportingStatus = ledger.createSyncReportingStatusHandler(store, { resolveConsumerId });
      const reads = [];
      const posted = [];
      const client = {
        getReportingStatus: params => getReportingStatus(params, context),
        getMediaBuyDelivery: params => {
          reads.push(params.reporting_revision_id);
          return getMediaBuyDelivery(params, context);
        },
        syncReportingStatus: async params => {
          const response = await syncReportingStatus(params, context);
          posted.push(...params.statuses);
          return response;
        },
        syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
      };
      const expectedFor = obligation => ({
        deliveryConfigId: request.delivery_config_id,
        deliveryConfigVersion: request.delivery_config_version,
        reportDefinitionId: request.report_definition_id,
        feedPurpose: 'analytics',
        reportingProfile: request.contract.reportingProfile,
        mediaBuyIds: [...request.coverage.mediaBuyIds],
        destinationRef: undefined,
        deliveryMethod: undefined,
        requiredFinality: 'snapshot',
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
        periodStart: obligation.period.start,
        periodEnd: obligation.period.end,
        deliverySlaSeconds: SLA_SECONDS,
        automatedRecoveryWindowSeconds: RECOVERY_SECONDS,
      });
      const expected = [expectedFor(obligationA), expectedFor(obligationB)];
      // Named, so the store answers for both periods whatever the time of day.
      const reconcile = () =>
        reconcileReporting({
          client,
          request: {
            account: request.account,
            period: { start: obligationB.period.start, end: obligationA.period.end },
          },
          expectedPeriods: expected,
          now: new Date(),
          inspect: async () => ({ rowCount: 0, controlTotals: [] }),
        });
      const planFor = (result, obligation) =>
        result.consumerStatuses.find(plan => plan.period.start === obligation.period.start);

      // Nothing published. B's deadline has passed, so it is reported missing; A's has not.
      const unpublished = await reconcile();
      assert.deepEqual(unpublished.failedConsumerStatuses, []);
      assert.equal(planFor(unpublished, obligationA).consumerStatus, 'revision_missing');
      assert.equal(planFor(unpublished, obligationA).overdue, false);
      assert.equal(planFor(unpublished, obligationB).overdue, true);
      assert.deepEqual(
        unpublished.postedConsumerStatuses.map(plan => [plan.period.start, plan.consumerStatus]),
        [[obligationB.period.start, 'revision_missing']]
      );
      assert.deepEqual(reads, []);

      // A is published at its expected_at. The next reconcile reads it and acknowledges it, a day
      // before its deadline.
      const first = await producer.runWorker({ now: () => new Date(endA + HOUR), maxIterations: 4 });
      assert.equal(first.revisionsCommitted, 1);
      const [revision] = await store.listRevisions(obligationA.reporting_obligation_id);
      const published = await reconcile();
      assert.deepEqual(published.failedConsumerStatuses, []);
      assert.equal(planFor(published, obligationA).overdue, false);
      assert.deepEqual(
        published.postedConsumerStatuses.map(plan => [plan.consumerStatus, plan.reportingRevisionId]),
        [['received', revision.reporting_revision_id]]
      );
      const received = published.postedConsumerStatuses[0];
      assert.equal(received.observedRevisionContentSha256, revision.wireRevision.revision_content_sha256);
      assert.equal(planFor(published, obligationB).suppressed, 'unchanged');

      // Said once, it stays said.
      const again = await reconcile();
      assert.deepEqual(again.postedConsumerStatuses, []);
      assert.equal(planFor(again, obligationA).suppressed, 'unchanged');
      assert.equal(planFor(again, obligationB).suppressed, 'unchanged');

      // The seller restates A. The restatement is read when listed and supersedes the received.
      rows = [{ media_buy_id: 'fixture-media-buy', impressions: 5, spend: '2.0000' }];
      const restatement = await producer.runWorker({ now: () => new Date(endA + 2 * HOUR), maxIterations: 4 });
      assert.equal(restatement.revisionsCommitted, 1);
      const restated = (await store.listRevisions(obligationA.reporting_obligation_id)).at(-1);
      assert.notEqual(restated.reporting_revision_id, revision.reporting_revision_id);
      const restatedResult = await reconcile();
      assert.deepEqual(restatedResult.failedConsumerStatuses, []);
      assert.equal(restatedResult.postedConsumerStatuses.length, 1);
      const reread = restatedResult.postedConsumerStatuses[0];
      assert.equal(reread.consumerStatus, 'received');
      assert.equal(reread.reportingRevisionId, restated.reporting_revision_id);
      assert.equal(reread.observedRevisionContentSha256, restated.wireRevision.revision_content_sha256);
      assert.equal(
        reread.supersedesReportingStatusId,
        posted.find(item => item.reporting_revision_id)?.reporting_status_id
      );

      // The seller recorded every statement, one per change.
      assert.deepEqual(
        posted.map(item => [item.period.start, item.consumer_status, item.reporting_revision_id]),
        [
          [obligationB.period.start, 'revision_missing', undefined],
          [obligationA.period.start, 'received', revision.reporting_revision_id],
          [obligationA.period.start, 'received', restated.reporting_revision_id],
        ]
      );
    });
  }
);
