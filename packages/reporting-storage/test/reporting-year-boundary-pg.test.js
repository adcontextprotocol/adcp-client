const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { Pool } = require('pg');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');

const databaseUrl = process.env.REPORTING_LEDGER_PG_URL;
const hour = 3_600_000;
const day = 86_400_000;

const cases = [
  {
    zone: 'America/New_York',
    start: '2025-12-31T05:00:00.000Z',
    end: '2026-01-01T05:00:00.000Z',
    next: '2026-01-02T05:00:00.000Z',
    pythonKey: '2025-12-31T00:00:00m0500_P1D',
  },
  {
    zone: 'Asia/Tokyo',
    start: '2025-12-30T15:00:00.000Z',
    end: '2025-12-31T15:00:00.000Z',
    next: '2026-01-01T15:00:00.000Z',
    pythonKey: '2025-12-31T00:00:00p0900_P1D',
  },
];

describe('reporting year boundary in PostgreSQL', { skip: !databaseUrl && 'PostgreSQL URL not set' }, () => {
  const schema = `adcp_reporting_year_boundary_${process.pid}`;
  let bootstrap;
  let pool;
  let ledger;
  let sourceApi;
  let consumer;

  before(async () => {
    ledger = require('./helpers/ledger.js');
    sourceApi = require('@adcp/sdk/reporting/source');
    bootstrap = new Pool({ connectionString: databaseUrl });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path="${schema}"` });
    await pool.query(reportingLedgerMigrationForTest(ledger));
    consumer = require('@adcp/sdk/reporting/consumer');
    await pool.query(consumer.REPORTING_CONSUMER_POSTGRES_MIGRATION);
  });

  after(async () => {
    await pool?.end();
    if (bootstrap) {
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  for (const boundary of cases) {
    test(`${boundary.zone} daily periods keep local day, stable identities, and correction history`, async () => {
      const request = sourceApi.redactedReportingSourceRequestV1();
      const offering = structuredClone(sourceApi.redactedReportingSourceOfferingV1);
      const { cadence, ...base } = offering;
      const officialOffering = {
        ...base,
        offeringId: `year-boundary-${boundary.zone.replace('/', '-')}`,
        sourceTimezone: { ...base.sourceTimezone, ianaTimezone: boundary.zone },
        publicationClass: 'AUTHORITATIVE',
        revisionSemantics: 'official_with_declared_correction_policy',
        finalization: {
          schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
          expectedAvailabilityLag: 'PT0S',
          worstCaseAvailabilityLag: 'PT1H',
          triggerSupport: cadence.triggerSupport,
          correctionWindow: 'P3D',
          correctionPolicy: 'immutable_correction',
        },
      };
      const seen = [];
      let impressions = 3;
      const inlineSource = sourceApi.createInlineReportingSourceExecutor((slice, context) => {
        return {
          reporting_period: { start: slice.start_date, end: slice.end_date },
          currency: context.sourceSettings.currency,
          reporting_rows: [{ media_buy_id: request.coverage.mediaBuyIds[0], impressions, spend: '1.2500' }],
          is_final: true,
        };
      }, officialOffering);
      const source = {
        ...inlineSource,
        execute: async (input, options) => {
          seen.push(structuredClone(input.period));
          return inlineSource.execute(input, options);
        },
      };
      const store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
      const producer = ledger.createReportingProducer({
        store,
        source,
        offerings: [officialOffering],
        contact: { name: 'Reporting operations' },
      });
      const accountId = `year-boundary-${boundary.zone.replace('/', '-')}`;
      const configuration = await producer.installConfiguration({
        account: { account_id: accountId },
        sourceScope: request.sourceScope,
        delivery_config_id: `year-boundary-${boundary.zone.replace('/', '-')}`,
        delivery_config_version: 1,
        offeringId: officialOffering.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'billing',
        requiredFinality: 'official',
        finalityPolicy: {
          policyId: 'year-boundary-source-final',
          basis: 'source_final',
          sourceSignal: 'get_media_buy_delivery.is_final',
        },
        canonicalization: {
          id: 'year-boundary-rows',
          uri: request.contract.schemaUri,
          sha256: request.contract.schemaSha256,
          primaryKeys: ['media_buy_id'],
        },
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: boundary.zone,
        schedule: {
          anchor: boundary.start,
          alignment: 'source_timezone',
          periodTimezone: boundary.zone,
          periodDuration: 'P1D',
          periodMilliseconds: day,
          deliverySlaMilliseconds: hour,
          recoveryWindowMilliseconds: 3 * day,
          officialAfterMilliseconds: 0,
          restatementMilliseconds: [2 * hour],
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      });
      await pool.query('UPDATE adcp_reporting_configurations SET data = $2::jsonb WHERE configuration_id = $1', [
        configuration.configurationId,
        JSON.stringify({ ...configuration, installedAt: boundary.start }),
      ]);

      const [december] = await producer.planObligations(boundary.end, { account_id: accountId });
      assert.ok(december);
      assert.deepEqual(december.period, {
        start: boundary.start,
        end: boundary.end,
        sourceTimezone: boundary.zone,
      });
      assert.equal(december.expectedAt, new Date(Date.parse(boundary.end) + hour).toISOString());
      assert.equal(ledger.reportingPeriodDate(december.period.start, boundary.zone), boundary.pythonKey.slice(0, 10));
      const lease = await store.claimObligation({
        owner: accountId,
        now: december.expectedAt,
        leaseMilliseconds: 60_000,
      });
      assert.equal(lease.obligation.reporting_obligation_id, december.reporting_obligation_id);
      await store.releaseObligationLease(lease);
      const replay = await producer.planObligations(boundary.end, { account_id: accountId });
      assert.deepEqual(replay, []);
      assert.equal(
        (await store.getObligation(december.reporting_obligation_id)).reporting_obligation_id,
        december.reporting_obligation_id
      );

      const beforeDue = await producer.runWorker({
        now: () => new Date(Date.parse(boundary.end) + 30 * 60_000),
        maxIterations: 1,
        account_id: accountId,
      });
      assert.equal(beforeDue.claimed, 0);

      const first = await producer.runWorker({
        now: () => new Date(Date.parse(boundary.end) + hour),
        maxIterations: 1,
        account_id: accountId,
      });
      assert.equal(first.revisionsCommitted, 1, JSON.stringify(first));
      assert.equal(seen[0].sourceLocalDate, '2025-12-31');
      assert.equal(seen[0].start, boundary.start);
      assert.equal(seen[0].periodKey, 'period-0');
      const objectKey = require('@adcp/reporting-storage').renderReportingRowObjectKeyV1({
        template: require('@adcp/reporting-storage').REPORTING_ROW_DEFAULT_KEY_TEMPLATE,
        prefix: 'adcp-rows',
        namespaceKey: 'n'.repeat(64),
        accountId,
        rowSetId: 'revision-year-boundary',
        finality: 'official',
        contentSha256: 'c'.repeat(64),
        chunkIndex: 0,
        compression: 'gzip',
        periodStart: boundary.start,
        sourceTimezone: boundary.zone,
      });
      assert.ok(objectKey.includes('/2025-12-31/'));
      const revisions = await store.listRevisions(december.reporting_obligation_id);
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0].finality, 'official');
      assert.equal(
        (
          await producer.runWorker({
            now: () => new Date(Date.parse(boundary.end) + hour),
            maxIterations: 1,
            account_id: accountId,
          })
        ).revisionsCommitted,
        0
      );
      assert.equal(
        (await store.listRevisions(december.reporting_obligation_id))[0].reporting_revision_id,
        revisions[0].reporting_revision_id
      );

      const context = { account: { account_id: accountId }, consumer: accountId };
      const syncStatus = ledger.createSyncReportingStatusHandler(store, {
        resolveConsumerId: value => value.consumer,
      });
      const status = {
        reporting_status_id: `status-${accountId}`,
        delivery_config_id: december.delivery_config_id,
        delivery_config_version: december.delivery_config_version,
        report_definition_id: december.report_definition_id,
        period: {
          start: december.period.start,
          end: december.period.end,
          source_timezone: boundary.zone,
        },
        consumer_status: 'received',
        status_as_of: new Date().toISOString(),
        reporting_obligation_id: december.reporting_obligation_id,
        reporting_revision_id: revisions[0].reporting_revision_id,
        observed_revision_content_sha256: revisions[0].wireRevision.revision_content_sha256,
      };
      const batch = { account: context.account, idempotency_key: `status-batch-${accountId}`, statuses: [status] };
      const recorded = await syncStatus(batch, context);
      assert.equal(recorded.results[0].result, 'recorded', JSON.stringify(recorded));
      assert.deepEqual(await syncStatus(batch, context), recorded);

      const runtime = consumer.createPostgresReportingConsumerRuntimeV1({ db: pool, namespace: accountId });
      const key = {
        consumerScope: accountId,
        accountId,
        reportingObligationId: december.reporting_obligation_id,
        reportingRevisionId: revisions[0].reporting_revision_id,
        reportingMaterializationId: `materialization-${accountId}`,
        destinationRef: `destination-${accountId}`,
      };
      const checkpoint = {
        receipt: {
          reporting_receipt_id: `receipt-${accountId}`,
          reporting_obligation_id: december.reporting_obligation_id,
          reporting_revision_id: revisions[0].reporting_revision_id,
          reporting_materialization_id: key.reportingMaterializationId,
          status: 'accepted',
        },
        receiptSyncIdempotencyKey: `receipt-batch-${accountId}`,
        contextFingerprint: 'a'.repeat(64),
      };
      await runtime.checkpointStore.put(key, checkpoint);
      const reopened = consumer.createPostgresReportingConsumerRuntimeV1({ db: pool, namespace: accountId });
      assert.deepEqual(await reopened.checkpointStore.get(key), checkpoint);
      await reopened.checkpointStore.put(key, checkpoint);
      assert.equal(
        (
          await pool.query(
            'SELECT count(*)::int AS count FROM adcp_reporting_consumer_checkpoints WHERE namespace = $1',
            [accountId]
          )
        ).rows[0].count,
        1
      );

      impressions = 5;
      await producer.runWorker({
        now: () => new Date(Date.parse(boundary.end) + 2 * hour),
        maxIterations: 1,
        account_id: accountId,
      });
      const adjustments = await store.listAdjustments(december.reporting_obligation_id);
      assert.equal(adjustments.length, 1);
      assert.equal((await store.listRevisions(december.reporting_obligation_id)).length, 1);

      const [january] = await producer.planObligations(boundary.next, { account_id: accountId });
      assert.ok(january);
      assert.equal(january.period.start, boundary.end);
      assert.equal(ledger.reportingPeriodDate(january.period.start, boundary.zone), '2026-01-01');
      assert.notEqual(january.reporting_obligation_id, december.reporting_obligation_id);
    });
  }
});
