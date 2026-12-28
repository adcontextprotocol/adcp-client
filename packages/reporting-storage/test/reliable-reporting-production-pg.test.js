const assert = require('node:assert/strict');
const { rowStorageServiceOptionsForTest } = require('./helpers/reporting-row-storage-mode.js');
const { generateKeyPairSync } = require('node:crypto');
const { after, before, describe, test } = require('node:test');
const { configurationFixture, obligationFixture } = require('./helpers/reporting-revision-slice-fixtures.js');

process.env.NODE_ENV = 'test';
const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;

describe(
  'PostgreSQL Reliable Reporting production service',
  { skip: !DATABASE_URL && 'PostgreSQL URL not set' },
  () => {
    const schema = `adcp_reporting_production_${process.pid}`;
    let bootstrap;
    let pool;
    let service;
    let createService;
    let webhookActivityScopeCalls = 0;

    before(async () => {
      const { Pool } = require('pg');
      const reporting = require('./helpers/service.js');
      const source = require('@adcp/sdk/reporting/source');
      bootstrap = new Pool({ connectionString: DATABASE_URL });
      await bootstrap.query(`CREATE SCHEMA "${schema}"`);
      pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });

      const sourceOffering = structuredClone(source.redactedReportingSourceOfferingV1);
      sourceOffering.cadence = {
        ...sourceOffering.cadence,
        expectedAvailabilityLag: 'PT0S',
        worstCaseAvailabilityLag: 'PT0S',
      };
      const deliveryOffering = {
        offering_id: sourceOffering.offeringId,
        feed_purpose: 'analytics',
        report_definition_id: sourceOffering.contract.report_definition_id,
        report_definition_uri: sourceOffering.contract.reportDefinitionUri,
        report_definition_sha256: sourceOffering.contract.reportDefinitionSha256,
        reporting_profile: {
          id: sourceOffering.contract.reportingProfile,
          version: sourceOffering.contract.schemaVersion,
          schema_uri: sourceOffering.contract.schemaUri,
          schema_sha256: sourceOffering.contract.schemaSha256,
          schema_dialect: sourceOffering.contract.schemaDialect,
          schema_ref_policy: sourceOffering.contract.schemaRefPolicy,
          grain: sourceOffering.grain,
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
        method: {
          pattern: 'file_transfer',
          transport: 'test_object_store',
          orchestration: 'producer_managed',
          destination_modes: ['existing'],
          provider: { domain: 'files.example' },
          format: 'jsonl',
        },
      };
      const secondSourceOffering = structuredClone(sourceOffering);
      secondSourceOffering.offeringId = `${sourceOffering.offeringId}-second`;
      const secondDeliveryOffering = structuredClone(deliveryOffering);
      secondDeliveryOffering.offering_id = secondSourceOffering.offeringId;
      const { privateKey } = generateKeyPairSync('ed25519');
      const signerKey = {
        keyid: 'reporting-production-test',
        alg: 'ed25519',
        privateKey: {
          ...privateKey.export({ format: 'jwk' }),
          kid: 'reporting-production-test',
          alg: 'ed25519',
          adcp_use: 'request-signing',
          key_ops: ['sign'],
        },
      };
      const serviceOptions = {
        ...rowStorageServiceOptionsForTest(),
        namespace: 'reporting-production-test',
        publisherScope: 'reporting-production-test',
        acknowledgeIsolatedDatabase: true,
        adapters: {
          fixture: {
            sourceOffering,
            deliveryOffering,
            fetchSlice: request => ({
              reporting_period: { start: request.start_date, end: request.end_date },
              currency: 'USD',
              reporting_rows: [],
            }),
          },
          secondFixture: {
            sourceOffering: secondSourceOffering,
            deliveryOffering: secondDeliveryOffering,
            fetchSlice: request => ({
              reporting_period: { start: request.start_date, end: request.end_date },
              currency: 'USD',
              reporting_rows: [],
            }),
          },
        },
        contact: { name: 'Reporting operations', email: 'reporting@example.com' },
        automatedRecoveryWindowSeconds: 86_400,
        statusRetentionDays: 90,
        resolveSource: account => ({
          adapterId: 'fixture',
          sourceScope: { network_id: `network-${account.id}` },
          sourceTimezone: 'UTC',
        }),
        resolveCurrency: () => 'USD',
        resolveCoverage: () => ({ constituents: [] }),
        notifications: {
          subscriptions: { acknowledgeIsolatedDatabase: true },
          webhooks: {
            signerKey,
            fetch: async () => ({ status: 204, headers: { get: () => undefined } }),
          },
          proofAdapter: { prove: async () => ({ proved: true }) },
          authorizeDelivery: async () => ({ authorized: true }),
          validateDestination: async () => ({ allowed: true }),
        },
        activity: { tenantScopeForAccount: accountId => `tenant:${accountId}` },
        resolveWebhookActivityScope: () => {
          webhookActivityScopeCalls += 1;
          return {
            tenantId: 'tenant:account-1',
            principalId: 'buyer-principal-1',
          };
        },
        managedDelivery: {
          advertisedOfferingIds: [deliveryOffering.offering_id],
          resourceRetentionDays: 90,
          authorizationRevocationSeconds: 60,
          store: { evidenceRetentionDays: 90 },
          adapter: {
            verificationProfiles: ['native_commit'],
            revocationFencesDeliveryGenerations: true,
            deliver: async () => {
              throw new Error('no materialization expected');
            },
            read: async () => new Uint8Array(),
            revoke: async () => {},
          },
        },
      };
      createService = overrides =>
        reporting.createPostgresReliableReportingProductionService({ ...serviceOptions, ...overrides });
      service = await createService({
        db: pool,
        applyMigrations: async migrations => {
          for (const migration of migrations) await pool.query(migration);
        },
      });
    });

    async function readPeriodsAboveEightMebibytes(target, database) {
      const { PostgresReportingLedgerStore } = require('@adcp/reporting-storage');
      const store = new PostgresReportingLedgerStore(database, { acknowledgeIsolatedDatabase: true });
      const accountId = 'account-large-snapshot';
      const count = 100;
      const periodMilliseconds = 3_600_000;
      const anchor = Date.now() - count * periodMilliseconds - 60_000;
      const instant = milliseconds => new Date(milliseconds).toISOString();
      const schedule = {
        anchor: instant(anchor),
        periodMilliseconds,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: periodMilliseconds,
      };
      const configuration = {
        ...configurationFixture('large-snapshot', accountId),
        schedule,
        installedAt: instant(anchor),
      };
      await store.putConfiguration(configuration);
      const obligation = {
        ...obligationFixture('large-snapshot', configuration),
        period: { start: instant(anchor), end: instant(anchor + periodMilliseconds), sourceTimezone: 'UTC' },
        scopeResolvedAt: instant(anchor + periodMilliseconds),
        expectedAt: instant(anchor + periodMilliseconds),
        recoveryDeadlineAt: instant(anchor + 2 * periodMilliseconds),
        nextAttemptAt: '2099-01-01T00:00:00.000Z',
        createdAt: instant(anchor),
      };
      await store.putObligation(obligation);
      await database.query(
        `INSERT INTO adcp_reporting_obligations
           (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
            next_attempt_at, state, semantic_fingerprint, data, created_at)
         SELECT obligation_id || '-' || n, configuration_id, account_id, n,
                period_start + n * INTERVAL '1 hour', period_end + n * INTERVAL '1 hour',
                next_attempt_at, state, semantic_fingerprint || '-' || n,
                data || jsonb_build_object(
                  'reporting_obligation_id', obligation_id || '-' || n,
                  'periodOrdinal', n,
                  'period', jsonb_build_object(
                    'start', to_char((period_start + n * INTERVAL '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'end', to_char((period_end + n * INTERVAL '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                    'sourceTimezone', 'UTC'),
                  'semanticFingerprint', semantic_fingerprint || '-' || n,
                  'sizeEvidence',
                    (SELECT string_agg(md5(n::text || '-' || part::text), '') FROM generate_series(1, 4096) part)),
                created_at
           FROM adcp_reporting_obligations, generate_series(1, $2::int - 1) n
          WHERE obligation_id = $1`,
        [obligation.reporting_obligation_id, count]
      );

      const account = { account_id: accountId };
      const request = {
        account,
        view: 'periods',
        period: { start: instant(anchor), end: instant(anchor + count * periodMilliseconds) },
        pagination: { max_results: 60 },
      };
      const first = await target.platform.getReportingStatus(request, { account });
      assert.equal(first.errors, undefined, JSON.stringify(first.errors));
      const second = await target.platform.getReportingStatus(
        { ...request, pagination: { max_results: 60, cursor: first.pagination.cursor } },
        { account }
      );
      const stored = await database.query(
        `SELECT sum(shard.byte_count)::int AS bytes
           FROM adcp_reporting_snapshot_shards shard
           JOIN adcp_reporting_snapshots snapshot USING (snapshot_id)
          WHERE snapshot.account_id = $1`,
        [accountId]
      );

      assert.equal(first.pagination.total_count, count);
      assert.equal(first.periods.length + second.periods.length, count);
      assert.equal(second.ledger_snapshot_id, first.ledger_snapshot_id);
      assert.ok(stored.rows[0].bytes > 8 * 1024 * 1024, `stored ${stored.rows[0].bytes} shard bytes`);
    }

    after(async () => {
      await service?.stop();
      if (pool) await pool.end();
      if (bootstrap) {
        await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await bootstrap.end();
      }
    });

    test('publishes only the fully probed production feature set', async () => {
      assert.equal(service.setup.component, 'reliable-reporting-production');
      assert.equal(service.capabilities.managed_delivery, true);
      assert.equal(service.capabilities.ledger_notification, 'reporting.ledger_changed');
      assert.equal(service.capabilities.status_notification, 'reporting.status_changed');
      assert.equal(service.capabilities.readiness_notification, 'reporting.delivery_ready');
      assert.equal(service.capabilities.supports_webhook_activity, true);
      assert.equal(service.platform.capabilities, service.capabilities);
      assert.equal(typeof service.endConfigurationPlanning, 'function');
      assert.equal(typeof service.installConfigurationInCallerTransaction, 'function');
      assert.ok(
        service.setup.migrations.includes(
          require('@adcp/reporting-storage').REPORTING_CONFIGURATION_PLANNING_END_MIGRATION
        )
      );
      assert.ok(
        service.setup.migrations.includes(
          require('@adcp/reporting-storage').REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION
        )
      );
      assert.equal(service.core.capabilities.offerings.length, 2);
      assert.deepEqual(
        service.capabilities.offerings.map(offering => offering.offering_id),
        [service.core.capabilities.offerings[0].offering_id]
      );
      await service.recoverOnce({ deploymentWide: true });
      await assert.rejects(() => service.recoverOnce({ deploymentWide: false }), /deploymentWide: true/);
      assert.throws(
        () => service.start({ intervalMilliseconds: 1_000, accountIds: ['account-1'] }),
        /deploymentWide: true/
      );
    });

    test('stops production recovery when its signal is already aborted', async () => {
      const controller = new AbortController();
      const reason = new Error('stop production recovery');
      controller.abort(reason);

      await assert.rejects(
        () => service.recoverOnce({ deploymentWide: true, signal: controller.signal }),
        error => error === reason
      );
    });

    test('caps production notification activity claims at the requested limit', async () => {
      const transitionIds = ['rst_production_limit_a', 'rst_production_limit_b'];
      const accountId = 'account-recovery-limit';
      const tenantId = `tenant:${accountId}`;
      try {
        for (const [index, transitionId] of transitionIds.entries()) {
          const activity = {
            activityId: `ract_production_limit_${index}`,
            transitionId,
            activityType: 'reporting.lifecycle_changed',
            notificationType: 'reporting.status_changed',
            tenantId,
            accountId,
            reporting_obligation_id: `robl_production_limit_${index}`,
            previousHealth: 'waiting',
            health: 'delayed',
            previousFinality: 'none',
            finality: 'none',
            issueIds: [`issue-production-limit-${index}`],
            occurredAt: '2026-12-13T00:00:00.000Z',
            correlation: {
              delivery_config_id: 'delivery-production-limit',
              delivery_config_version: 1,
              report_definition_id: 'report-production-limit',
              feed_purpose: 'analytics',
              period: {
                start: '2026-12-12T00:00:00.000Z',
                end: '2026-12-13T00:00:00.000Z',
              },
            },
          };
          await pool.query(
            `INSERT INTO adcp_reporting_notification_activity
               (namespace, transition_id, tenant_scope, account_id, obligation_id,
                activity, intent_fingerprint, notification_required)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, true)`,
            [
              'reporting-production-test',
              transitionId,
              tenantId,
              accountId,
              activity.reporting_obligation_id,
              JSON.stringify(activity),
              String(index + 1).repeat(64),
            ]
          );
        }

        const result = await service.recoverOnce({ deploymentWide: true, limit: 1 });

        assert.equal(result.activity.claimed, 1);
        const pending = await pool.query(
          `SELECT transition_id FROM adcp_reporting_notification_activity
            WHERE namespace = $1 AND transition_id = ANY($2::text[]) AND state = 'pending'`,
          ['reporting-production-test', transitionIds]
        );
        assert.equal(pending.rowCount, 1);
      } finally {
        await pool.query(
          `DELETE FROM adcp_reporting_notification_activity
            WHERE namespace = $1 AND transition_id = ANY($2::text[])`,
          ['reporting-production-test', transitionIds]
        );
      }
    });

    test('projects webhook activity only through the trusted production hook', async () => {
      const response = {
        status: 'completed',
        accounts: [
          {
            account_id: 'account-1',
            name: 'Visible account',
            webhook_activity: [{ url: 'https://must-not-leak.example/secret' }],
          },
        ],
        pagination: { has_more: false },
      };
      const omitted = await service.platform.projectListAccounts({ include_webhook_activity: false }, response, {});
      assert.equal('webhook_activity' in omitted.accounts[0], false);
      assert.equal(webhookActivityScopeCalls, 0, 'ordinary account reads do not depend on diagnostics scope');
      assert.equal(response.accounts[0].webhook_activity[0].url, 'https://must-not-leak.example/secret');

      const included = await service.platform.projectListAccounts(
        { include_webhook_activity: true, webhook_activity_limit: 10 },
        response,
        {}
      );
      assert.deepEqual(included.accounts[0].webhook_activity, []);
      assert.equal(webhookActivityScopeCalls, 1);
    });

    test('mounts webhook activity on the real list_accounts dispatch path', async () => {
      const { createAdcpServerFromPlatform } = require('@adcp/sdk/server');
      const platform = service.install({
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => ({ id: ref?.account_id ?? 'account-1', ctx_metadata: {} }),
          upsert: async () => [],
          list: async () => ({
            items: [
              {
                id: 'account-1',
                name: 'Visible account',
                status: 'active',
                ctx_metadata: {},
                webhook_activity: [{ url: 'https://must-not-leak.example/secret' }],
              },
            ],
          }),
        },
      });
      const server = createAdcpServerFromPlatform(platform, {
        name: 'reporting-production-activity-test',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        validation: { requests: 'strict', responses: 'strict' },
      });
      const result = await server.dispatchTestRequest(
        {
          method: 'tools/call',
          params: {
            name: 'list_accounts',
            arguments: { include_webhook_activity: true, webhook_activity_limit: 10 },
          },
        },
        { authInfo: { clientId: 'buyer-principal-1' } }
      );
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      assert.deepEqual(result.structuredContent.accounts[0].webhook_activity, []);
    });

    test('refuses to advertise webhook activity without a list_accounts implementation', () => {
      assert.throws(
        () =>
          service.install({
            capabilities: { specialisms: [], config: {} },
            accounts: {
              resolution: 'explicit',
              resolve: async ref => ({ id: ref?.account_id ?? 'account-1', ctx_metadata: {} }),
              upsert: async () => [],
            },
          }),
        /requires accounts\.list/
      );
    });

    test('serves a periods snapshot above 8 MiB on a schema built through applyMigrations', async () => {
      await readPeriodsAboveEightMebibytes(service, pool);
    });

    test('serves a periods snapshot above 8 MiB on a schema built from setup.migrations', async () => {
      const { Pool } = require('pg');
      const hostSchema = `${schema}_host_applied`;
      await bootstrap.query(`CREATE SCHEMA "${hostSchema}"`);
      const hostPool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${hostSchema}"` });
      let hostService;
      try {
        for (const migration of service.setup.migrations) await hostPool.query(migration);
        hostService = await createService({ db: hostPool });
        await readPeriodsAboveEightMebibytes(hostService, hostPool);
      } finally {
        await hostService?.stop();
        await hostPool.end();
        await bootstrap.query(`DROP SCHEMA IF EXISTS "${hostSchema}" CASCADE`);
      }
    });
  }
);
