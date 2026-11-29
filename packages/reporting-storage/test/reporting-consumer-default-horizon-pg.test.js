/**
 * A status read that names no `period` answers the seller's status retention, so a buyer that
 * names none still reads an overdue daily period from the PostgreSQL store.
 *
 * REPORTING_LEDGER_PG_URL=postgres://localhost/test npm test --workspace=@adcp/reporting-storage -- test/reporting-consumer-default-horizon-pg.test.js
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
// Longer than a day, so a period is owed only once it ended more than 24 hours ago.
const RECOVERY_SECONDS = 25 * 3_600;

describe(
  'reporting consumer against the PostgreSQL default horizon',
  { skip: !DATABASE_URL && 'PostgreSQL URL not set' },
  () => {
    const schema = `adcp_reporting_default_horizon_${process.pid}`;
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

    test('a daily obligation that ended over 25 hours ago is read and acknowledged received with no request.period', async () => {
      const ledger = require('./helpers/ledger.js');
      const sourceApi = require('@adcp/sdk/reporting/source');
      const { reconcileReporting } = require('@adcp/sdk/reporting/consumer');
      const store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
      const request = sourceApi.redactedReportingSourceRequestV1();
      const source = sourceApi.createInlineReportingSourceExecutor(
        () => [{ media_buy_id: 'fixture-media-buy', impressions: 3, spend: '1.2500' }],
        sourceApi.redactedReportingSourceOfferingV1
      );
      const producer = ledger.createReportingProducer({
        store,
        source,
        offerings: [sourceApi.redactedReportingSourceOfferingV1],
        contact: { name: 'Reporting operations' },
      });
      const wallClock = new Date();
      const anchor = Date.UTC(wallClock.getUTCFullYear(), wallClock.getUTCMonth(), wallClock.getUTCDate() - 3);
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
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      });
      await pool.query(`UPDATE adcp_reporting_configurations SET data = $2::jsonb WHERE configuration_id = $1`, [
        installed.configurationId,
        JSON.stringify({ ...installed, installedAt: new Date(anchor).toISOString() }),
      ]);

      // The first day is published two hours after it closes; later days are owed but unpublished.
      const [first] = await producer.planObligations(new Date(anchor + DAY).toISOString());
      assert.ok(first);
      const committed = await producer.runWorker({ now: () => new Date(anchor + DAY + 2 * HOUR), maxIterations: 2 });
      assert.equal(committed.revisionsCommitted, 1);
      const [revision] = await store.listRevisions(first.reporting_obligation_id);
      await producer.planObligations(new Date().toISOString());

      const context = { account: { account_id: request.account.account_id }, sessionKey: 'default-horizon-buyer' };
      const resolveConsumerId = ctx => `session:${ctx.sessionKey}`;
      const getReportingStatus = ledger.createReportingStatusHandler(store, {
        resolveConsumerId,
        statusRetentionDays: 30,
      });
      const getMediaBuyDelivery = ledger.createReportingDeliveryHandler(store);
      const syncReportingStatus = ledger.createSyncReportingStatusHandler(store, { resolveConsumerId });
      const sent = [];
      const client = {
        getReportingStatus: params => {
          sent.push(params);
          return getReportingStatus(params, context);
        },
        getMediaBuyDelivery: params => getMediaBuyDelivery(params, context),
        syncReportingStatus: params => syncReportingStatus(params, context),
        syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
      };
      const expected = {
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
        periodStart: first.period.start,
        periodEnd: first.period.end,
        deliverySlaSeconds: SLA_SECONDS,
        automatedRecoveryWindowSeconds: RECOVERY_SECONDS,
      };
      const now = new Date();
      assert.ok(now.getTime() >= Date.parse(first.period.end) + 25 * HOUR, 'the period ended over 25 hours ago');
      const reconcile = requestOverrides =>
        reconcileReporting({
          client,
          request: { account: request.account, ...requestOverrides },
          expectedPeriods: [expected],
          now,
          inspect: async () => ({ rowCount: 0, controlTotals: [] }),
        });

      // No period: the buyer sends what it always sent, and the seller answers its status
      // retention, from the generation's activation to ledger_as_of, so the overdue period is in it.
      const result = await reconcile({});
      const periodReads = sent.filter(item => item.view === 'periods');
      assert.ok(periodReads.length > 0);
      assert.ok(periodReads.every(item => item.period === undefined));
      assert.equal(result.ledger.scope.period_start, new Date(anchor).toISOString());
      assert.equal(result.ledger.scope.period_end, result.ledger.ledgerAsOf);
      assert.deepEqual(result.missingExpectedPeriods, []);
      assert.deepEqual(result.failedConsumerStatuses, []);
      assert.equal(result.postedConsumerStatuses.length, 1);
      const received = result.postedConsumerStatuses[0];
      assert.equal(received.consumerStatus, 'received');
      assert.equal(received.reportingRevisionId, revision.reporting_revision_id);
      assert.equal(received.observedRevisionContentSha256, revision.wireRevision.revision_content_sha256);

      // The seller recorded it: the next run has nothing new to say.
      const again = await reconcile({});
      assert.deepEqual(again.postedConsumerStatuses, []);
      assert.equal(again.consumerStatuses[0].suppressed, 'unchanged');

      // A named period that does not contain the expected one is no evidence it is missing.
      const lastDay = { start: new Date(now.getTime() - DAY).toISOString(), end: now.toISOString() };
      const unanswered = await reconcile({ period: lastDay });
      assert.equal(unanswered.consumerStatuses[0].suppressed, 'outside_answered_scope');
      assert.deepEqual(unanswered.missingExpectedPeriods, []);
      assert.deepEqual(unanswered.postedConsumerStatuses, []);
    });
  }
);
