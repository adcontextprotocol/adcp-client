const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Pool } = require('pg');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');

process.env.NODE_ENV = 'test';

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;
const DAY = 86_400_000;
const RECOVERY_SECONDS = 3_600;
const RECORD_COUNT = 150;
const INTERRUPT_AFTER = 80;
const ACCOUNT_ID = 'ledger-resume-account';
const CONSUMER_SCOPE = 'ledger-resume-seller|buyer-principal';

test(
  'buyer worker resumes a PostgreSQL seller ledger across an HTTP deadline without replay',
  {
    skip: !DATABASE_URL && 'PostgreSQL URL not set',
    timeout: 120_000,
  },
  async t => {
    const sdk = require('@adcp/sdk');
    const reporting = require('@adcp/sdk/reporting/consumer');
    const { createReliableReportingService } = require('@adcp/sdk/reporting/service');
    const {
      redactedReportingSourceOfferingV1,
      redactedReportingSourceRequestV1,
    } = require('@adcp/sdk/reporting/source');
    const { createAdcpServerFromPlatform } = require('@adcp/sdk/server');
    const ledger = require('./helpers/ledger.js');
    const schema = `adcp_reporting_resume_${process.pid}`;
    const buyerSchema = `adcp_reporting_resume_buyer_${process.pid}`;
    const bootstrap = new Pool({ connectionString: DATABASE_URL });
    let pool;
    let buyerPool;
    let server;
    let mcp;
    let worker;
    let resumedWorker;
    let run = 1;
    let delayNextPage = false;
    try {
      await bootstrap.query(`CREATE SCHEMA "${schema}"`);
      await bootstrap.query(`CREATE SCHEMA "${buyerSchema}"`);
      pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });
      buyerPool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${buyerSchema}"` });
      await pool.query(reportingLedgerMigrationForTest(ledger));
      await pool.query(ledger.REPORTING_LEDGER_CHANGES_MIGRATION);

      const persistence = reporting.createPostgresReportingConsumerRuntimeV1({
        db: buyerPool,
        namespace: 'ledger-resume-buyer',
      });
      await buyerPool.query(persistence.migrations.persistence);
      const store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
      const pageStore = new Proxy(store, {
        get(target, property) {
          if (property === 'readSnapshotPage') {
            return async (snapshotId, accountId, cursor, limit) => {
              if (run === 1 && delayNextPage) {
                delayNextPage = false;
                await new Promise(resolve => setTimeout(resolve, 1_200));
              }
              return target.readSnapshotPage(snapshotId, accountId, cursor, Math.min(limit, 1));
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const request = redactedReportingSourceRequestV1();
      const offering = structuredClone(redactedReportingSourceOfferingV1);
      offering.retentionDays = 365;
      offering.cadence = {
        ...offering.cadence,
        expectedAvailabilityLag: 'PT0S',
        worstCaseAvailabilityLag: 'PT0S',
      };
      const deliveryOffering = {
        offering_id: offering.offeringId,
        feed_purpose: 'analytics',
        report_definition_id: offering.contract.report_definition_id,
        report_definition_uri: offering.contract.reportDefinitionUri,
        report_definition_sha256: offering.contract.reportDefinitionSha256,
        reporting_profile: {
          id: offering.contract.reportingProfile,
          version: offering.contract.schemaVersion,
          schema_uri: offering.contract.schemaUri,
          schema_sha256: offering.contract.schemaSha256,
          schema_dialect: offering.contract.schemaDialect,
          schema_ref_policy: offering.contract.schemaRefPolicy,
          grain: offering.grain,
          primary_keys: ['media_buy_id'],
        },
        schedule: {
          period_duration: 'P1D',
          alignment: 'source_timezone',
          period_timezone_policy: 'fixed',
          period_timezone: 'UTC',
          delivery_sla: 'PT0S',
        },
        supported_finality: ['snapshot'],
        reconciliation_mode: 'delivery_only',
      };
      const service = createReliableReportingService({
        store: pageStore,
        adapters: {
          fixture: {
            sourceOffering: offering,
            deliveryOffering,
            fetchSlice: slice => ({
              reporting_period: { start: slice.start_date, end: slice.end_date },
              currency: 'USD',
              reporting_rows: [],
            }),
          },
        },
        contact: { name: 'Reporting operations', email: 'reporting@example.com' },
        automatedRecoveryWindowSeconds: RECOVERY_SECONDS,
        statusRetentionDays: 365,
        resolveSource: () => ({
          adapterId: 'fixture',
          sourceScope: request.sourceScope,
          sourceTimezone: 'UTC',
        }),
        resolveCurrency: () => 'USD',
        resolveCoverage: () => ({ constituents: request.coverage.constituents }),
        resolveConsumerId: () => 'buyer-principal',
      });

      const lastDueEnd = Math.floor((Date.now() - RECOVERY_SECONDS * 1000) / DAY) * DAY;
      const anchor = new Date(lastDueEnd - RECORD_COUNT * DAY).toISOString();
      const account = { account_id: ACCOUNT_ID };
      await service.producer.installConfiguration(
        {
          account,
          sourceScope: request.sourceScope,
          delivery_config_id: request.delivery_config_id,
          delivery_config_version: request.delivery_config_version,
          offeringId: offering.offeringId,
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
            periodMilliseconds: DAY,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: RECOVERY_SECONDS * 1000,
          },
          sourceSettings: request.sourceSettings,
          contract: request.contract,
        },
        { historyStart: anchor }
      );
      const obligations = await service.producer.planObligations(new Date(lastDueEnd + 1).toISOString(), {
        account_id: ACCOUNT_ID,
        maxObligations: RECORD_COUNT,
      });
      assert.equal(obligations.length, RECORD_COUNT);

      const platform = service.install({
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => (ref?.account_id === ACCOUNT_ID ? { id: ACCOUNT_ID, ctx_metadata: {} } : null),
          upsert: async () => [],
        },
      });
      server = sdk.serve(
        () =>
          createAdcpServerFromPlatform(platform, {
            name: 'ledger-resume-seller',
            version: '1.0.0',
            adcpVersion: '3.2.8',
            validation: { requests: 'strict', responses: 'strict' },
          }),
        { port: 0, authenticate: () => ({ principal: 'buyer-principal' }), onListening: () => {} }
      );
      if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
      mcp = new Client({ name: 'ledger-resume-buyer', version: '1.0.0' });
      await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)));

      const pages = [];
      const requests = [];
      let advanceClock = 0;
      const actualNow = Date.now.bind(Date);
      let firstRunStartedAt;
      t.mock.method(Date, 'now', () => actualNow() + advanceClock);
      async function call(name, params, options) {
        const response = await mcp.callTool({ name, arguments: params }, undefined, { signal: options?.signal });
        assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
        return response.structuredContent;
      }
      const client = {
        async getReportingStatus(params, options) {
          if (params.view === 'periods') requests.push({ run, cursor: params.pagination?.cursor });
          const result = await call('get_reporting_status', params, options);
          if (params.view === 'periods') {
            pages.push({ run, cursor: params.pagination?.cursor, result });
            if (run === 1 && pages.length === INTERRUPT_AFTER) {
              delayNextPage = true;
              advanceClock = firstRunStartedAt + 90_000 - 500 - actualNow();
            }
          }
          return result;
        },
        getMediaBuyDelivery: (params, options) => call('get_media_buy_delivery', params, options),
        syncReportingStatus: (params, options) => call('sync_reporting_status', params, options),
        syncReportingReceipts: (params, options) => call('sync_reporting_receipts', params, options),
      };
      const expectedPeriods = obligations.map(obligation => ({
        deliveryConfigId: obligation.delivery_config_id,
        deliveryConfigVersion: obligation.delivery_config_version,
        reportDefinitionId: obligation.report_definition_id,
        feedPurpose: obligation.feedPurpose,
        reportingProfile: obligation.contract.reportingProfile,
        mediaBuyIds: [...obligation.mediaBuyIds],
        destinationRef: undefined,
        deliveryMethod: undefined,
        requiredFinality: obligation.requiredFinality,
        reconciliationMode: 'delivery_only',
        coverageRequirement: 'full',
        coverage: {
          status: 'full',
          media_buy_ids: [...obligation.mediaBuyIds],
          fully_covered_media_buy_ids: [...obligation.mediaBuyIds],
          partially_covered_media_buy_ids: [],
          unsupported_media_buy_ids: [],
          unknown_media_buy_ids: [],
          package_ids: [],
          covered_package_ids: [],
          unsupported_package_ids: [],
          unknown_package_ids: [],
        },
        reportDefinitionUri: obligation.contract.reportDefinitionUri,
        reportDefinitionSha256: obligation.contract.reportDefinitionSha256,
        schemaVersion: obligation.contract.schemaVersion,
        schemaUri: obligation.contract.schemaUri,
        schemaSha256: obligation.contract.schemaSha256,
        schemaDialect: obligation.contract.schemaDialect,
        schemaRefPolicy: obligation.contract.schemaRefPolicy,
        verificationProfile: 'manifest_checksums',
        periodStart: obligation.period.start,
        periodEnd: obligation.period.end,
        deliverySlaSeconds: 0,
        automatedRecoveryWindowSeconds: RECOVERY_SECONDS,
      }));
      const key = { consumerScope: CONSUMER_SCOPE, accountId: ACCOUNT_ID };
      const consumerOptions = {
        accounts: [
          {
            consumerScope: CONSUMER_SCOPE,
            accountId: ACCOUNT_ID,
            reconciliation: {
              client,
              request: { account, period: { start: anchor, end: new Date(lastDueEnd).toISOString() } },
              expectedPeriods,
              ledgerLimits: { maxPages: 1_000, maxLoadMs: 90_000 },
              inspect: async () => {
                throw new Error('no revision was published');
              },
            },
          },
        ],
        persistence,
        leaseMilliseconds: 300_000,
        runOnStart: false,
      };
      worker = reporting.createReliableReportingConsumerV1({ ...consumerOptions, ownerToken: 'first-worker' });
      firstRunStartedAt = actualNow();
      try {
        await assert.rejects(worker.runAccount(ACCOUNT_ID), error => error.code === 'LEDGER_LIMIT_EXCEEDED');
      } finally {
        advanceClock = 0;
      }
      const partial = (await persistence.revisionReadStateStore.get(key)).ledgerWalk;
      assert.equal(partial.pageCount, INTERRUPT_AFTER);
      assert.equal(requests.filter(request => request.run === 1).at(-1).cursor, partial.cursor);
      assert.equal(await persistence.changesCheckpointStore.get(key), undefined);
      assert.equal(
        (await pool.query('SELECT count(*)::int AS count FROM adcp_reporting_consumer_statuses')).rows[0].count,
        0
      );
      await worker.stop();
      worker = undefined;

      run = 2;
      resumedWorker = reporting.createReliableReportingConsumerV1({ ...consumerOptions, ownerToken: 'resumed-worker' });
      const completed = await resumedWorker.runAccount(ACCOUNT_ID, 'poll');
      assert.equal(completed.state, 'reconciled');
      assert.equal(pages.find(page => page.run === 2).cursor, partial.cursor);
      assert.equal((await persistence.revisionReadStateStore.get(key)).ledgerWalk, undefined);
      const observed = pages.flatMap(page => page.result.periods ?? []).map(period => period.reporting_obligation_id);
      assert.deepEqual([...observed].sort(), obligations.map(item => item.reporting_obligation_id).sort());
      assert.equal(new Set(observed).size, RECORD_COUNT);
      const checkpoint = await persistence.changesCheckpointStore.get(key);
      assert.equal(typeof checkpoint?.checkpoint, 'string');
      const statuses = await pool.query(
        'SELECT obligation_id, consumer_status_id FROM adcp_reporting_consumer_statuses WHERE account_id = $1',
        [ACCOUNT_ID]
      );
      assert.equal(statuses.rowCount, RECORD_COUNT);
      assert.equal(new Set(statuses.rows.map(row => row.consumer_status_id)).size, RECORD_COUNT);
      assert.deepEqual(
        statuses.rows.map(row => row.obligation_id).sort(),
        obligations.map(obligation => obligation.reporting_obligation_id).sort()
      );
    } finally {
      if (resumedWorker) await resumedWorker.stop();
      if (worker) await worker.stop();
      if (mcp) await mcp.close();
      if (server) await new Promise(resolve => server.close(resolve));
      if (buyerPool) await buyerPool.end();
      if (pool) await pool.end();
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${buyerSchema}" CASCADE`);
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  }
);
