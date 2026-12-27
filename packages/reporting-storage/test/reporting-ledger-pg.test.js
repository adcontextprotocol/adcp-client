/**
 * PostgreSQL integration tests for seller reporting ledger fencing and snapshot isolation.
 *
 * REPORTING_LEDGER_PG_URL=postgres://localhost/test npm test --workspace=@adcp/reporting-storage -- test/reporting-ledger-pg.test.js
 */
const assert = require('node:assert/strict');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');
const { createHash } = require('node:crypto');
const { after, before, describe, test } = require('node:test');
const { gunzipSync } = require('node:zlib');

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;

describe('PostgresReportingLedgerStore', { skip: !DATABASE_URL && 'PostgreSQL URL not set' }, () => {
  test('claims one exact obligation without taking another due period', async () => {
    const source = require('@adcp/sdk/reporting/source');
    const request = source.redactedReportingSourceRequestV1();
    const now = '2026-12-11T00:00:00.000Z';
    const schedule = {
      anchor: '2026-12-10T23:50:00.000Z',
      periodMilliseconds: 300_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 3_600_000,
    };
    await store.putConfiguration({
      configurationId: 'subday-configuration',
      account: { account_id: 'subday-account' },
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: 'subday-offering',
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule,
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      installedAt: schedule.anchor,
      semanticFingerprint: 'subday-configuration',
    });
    const obligations = ['older-period', 'latest-period'].map((id, periodOrdinal) => ({
      reporting_obligation_id: id,
      configurationId: 'subday-configuration',
      account: { account_id: 'subday-account' },
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      periodOrdinal,
      offeringId: 'subday-offering',
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      period: {
        start: new Date(Date.parse(schedule.anchor) + periodOrdinal * schedule.periodMilliseconds).toISOString(),
        end: new Date(Date.parse(schedule.anchor) + (periodOrdinal + 1) * schedule.periodMilliseconds).toISOString(),
        sourceTimezone: 'UTC',
      },
      schedule,
      scopeResolvedAt: new Date(
        Date.parse(schedule.anchor) + (periodOrdinal + 1) * schedule.periodMilliseconds
      ).toISOString(),
      coverage: {
        status: 'full',
        evaluatedAt: now,
        mediaBuyIds: request.coverage.mediaBuyIds,
        fullyCoveredMediaBuyIds: request.coverage.mediaBuyIds,
        partiallyCoveredMediaBuyIds: [],
        unsupportedMediaBuyIds: [],
        unknownMediaBuyIds: [],
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      expectedAt: now,
      recoveryDeadlineAt: '2026-12-11T01:00:00.000Z',
      publicationOffsets: [],
      state: 'pending',
      nextAttemptAt: now,
      attemptCount: 0,
      semanticFingerprint: id,
      createdAt: now,
    }));
    for (const obligation of obligations) await store.putObligation(obligation);

    const lease = await store.claimObligation({
      owner: 'subday-worker',
      now,
      leaseMilliseconds: 60_000,
      reporting_obligation_id: 'latest-period',
    });
    assert.equal(lease.obligation.reporting_obligation_id, 'latest-period');
    await store.releaseObligationLease(lease);
    for (const obligation of obligations) {
      const cleanupLease = await store.claimObligation({
        owner: 'subday-cleanup',
        now,
        leaseMilliseconds: 60_000,
        reporting_obligation_id: obligation.reporting_obligation_id,
      });
      cleanupLease.obligation.state = 'terminal';
      await store.updateObligation(cleanupLease.obligation, cleanupLease);
      await store.releaseObligationLease(cleanupLease);
    }
  });

  const schema = `adcp_reporting_ledger_test_${process.pid}`;
  let bootstrapPool;
  let pool;
  let store;
  let canonicalize;
  let ReportingLedgerContinuityError;
  let ReportingLedgerLeaseLostError;
  let ReportingLedgerSnapshotUnavailableError;
  let sweepExpiredReportingLedgerState;

  before(async () => {
    const { Pool } = require('pg');
    const ledger = require('./helpers/ledger.js');
    canonicalize = require('@adcp/sdk').canonicalize;
    ReportingLedgerContinuityError = ledger.ReportingLedgerContinuityError;
    ReportingLedgerLeaseLostError = ledger.ReportingLedgerLeaseLostError;
    ReportingLedgerSnapshotUnavailableError = ledger.ReportingLedgerSnapshotUnavailableError;
    sweepExpiredReportingLedgerState = ledger.sweepExpiredReportingLedgerState;
    bootstrapPool = new Pool({ connectionString: DATABASE_URL });
    await bootstrapPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: DATABASE_URL, options: `-c search_path="${schema}"` });
    await pool.query(reportingLedgerMigrationForTest(ledger));
    await pool.query(reportingLedgerMigrationForTest(ledger));
    store = newReportingLedgerStoreForTest(ledger, pool, { acknowledgeIsolatedDatabase: true });
  });

  const newStoreWithoutHeldSnapshots = () =>
    newReportingLedgerStoreForTest(
      require('./helpers/ledger.js'),
      { query: (...args) => pool.query(...args), connect: () => pool.connect() },
      { acknowledgeIsolatedDatabase: true }
    );

  after(async () => {
    if (pool) await pool.end();
    if (bootstrapPool) {
      await bootstrapPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrapPool.end();
    }
  });

  test('summary status reads complete while an account writer holds the publication lock', async () => {
    const accountId = 'summary-lock-independence';
    const holder = await pool.connect();
    await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`adcp-reporting-account:${accountId}`]);
    try {
      const snapshot = await store.createSnapshot({ account_id: accountId, view: 'summary' });
      assert.equal(snapshot.query.view, 'summary');
      assert.equal(snapshot.query.account_id, accountId);
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`adcp-reporting-account:${accountId}`]);
      holder.release();
    }
  });

  test('compacts repeated PT5M obligation scope without changing status page bytes', async t => {
    const ledger = require('./helpers/ledger.js');
    const source = require('@adcp/sdk/reporting/source');
    const request = source.redactedReportingSourceRequestV1();
    const accountId = 'snapshot-compaction-pt5m';
    const configurationId = 'rcfg_snapshot_compaction_pt5m';
    const deliveryConfigId = 'snapshot-compaction-pt5m';
    const periodMilliseconds = 5 * 60 * 1000;
    const periodCount = 300;
    const firstGenerationPeriods = 50;
    const finalPeriodEnd = Date.now() - 60_000;
    const firstPeriodStart = finalPeriodEnd - periodCount * periodMilliseconds;
    const generationBoundary = firstPeriodStart + firstGenerationPeriods * periodMilliseconds;
    const mediaBuyIds = Array.from({ length: 13 }, (_, index) => `mb_snapshot_compaction_${index}`);
    const constituents = Array.from({ length: 26 }, (_, index) => ({
      ...request.coverage.constituents[0],
      constituentId: `snapshot-constituent-${index}`,
      productId: `snapshot-product-${index}`,
      mediaBuyId: mediaBuyIds[index % mediaBuyIds.length],
      productBinding: {
        ...request.coverage.constituents[0].productBinding,
        bindingId: `snapshot-binding-${index}`,
        productId: `snapshot-product-${index}`,
        mediaBuyId: mediaBuyIds[index % mediaBuyIds.length],
      },
      frozenEvidence: 'c'.repeat(480),
    }));
    const sourceScope = { ...request.sourceScope, frozenScope: 's'.repeat(4_500) };
    const packageBindings = mediaBuyIds.map((mediaBuyId, index) => ({
      packageId: `package-${index}`,
      mediaBuyId,
      frozenBinding: 'p'.repeat(70),
    }));
    const schedule = {
      anchor: new Date(firstPeriodStart).toISOString(),
      alignment: 'source_timezone',
      periodMilliseconds,
      deliverySlaMilliseconds: 20 * 60 * 1000,
      recoveryWindowMilliseconds: 24 * 60 * 60 * 1000,
    };
    const configuration = {
      configurationId,
      account: { account_id: accountId },
      sourceScope,
      delivery_config_id: deliveryConfigId,
      delivery_config_version: 1,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'pacing',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents,
      mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule,
      sourceSettings: request.sourceSettings,
      contract: { ...request.contract, frozenContract: 'k'.repeat(500) },
      packageBindings,
      installedAt: schedule.anchor,
      supersededAt: new Date(generationBoundary).toISOString(),
      semanticFingerprint: 'sha256:snapshot-compaction-configuration',
    };
    const secondaryConfiguration = {
      ...configuration,
      configurationId: `${configurationId}-secondary`,
      delivery_config_id: `${deliveryConfigId}-secondary`,
      sourceScope: { ...sourceScope, frozenScope: 't'.repeat(4_500) },
      constituents: constituents.map(constituent => ({
        ...constituent,
        constituentId: `${constituent.constituentId}-secondary`,
      })),
      installedAt: new Date(generationBoundary).toISOString(),
      supersededAt: undefined,
      semanticFingerprint: 'sha256:snapshot-compaction-secondary-configuration',
    };
    await store.putConfiguration(configuration);
    await store.putConfiguration(secondaryConfiguration);
    const obligations = Array.from({ length: periodCount }, (_, periodOrdinal) => {
      const start = firstPeriodStart + periodOrdinal * periodMilliseconds;
      const end = start + periodMilliseconds;
      const frozenConfiguration = periodOrdinal < firstGenerationPeriods ? configuration : secondaryConfiguration;
      return {
        reporting_obligation_id: `robl_snapshot_compaction_${String(periodOrdinal).padStart(3, '0')}`,
        configurationId: frozenConfiguration.configurationId,
        account: frozenConfiguration.account,
        sourceScope: frozenConfiguration.sourceScope,
        delivery_config_id: frozenConfiguration.delivery_config_id,
        delivery_config_version: 1,
        periodOrdinal,
        offeringId: request.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'pacing',
        requiredFinality: 'snapshot',
        period: {
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          sourceTimezone: 'UTC',
        },
        schedule,
        scopeResolvedAt: new Date(end).toISOString(),
        coverage: {
          status: 'full',
          evaluatedAt: new Date(end).toISOString(),
          mediaBuyIds,
          fullyCoveredMediaBuyIds: mediaBuyIds,
          partiallyCoveredMediaBuyIds: [],
          unsupportedMediaBuyIds: [],
          unknownMediaBuyIds: [],
        },
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: frozenConfiguration.constituents,
        mediaBuyIds,
        sourceSettings: request.sourceSettings,
        contract: frozenConfiguration.contract,
        packageBindings,
        expectedAt: new Date(end + schedule.deliverySlaMilliseconds).toISOString(),
        recoveryDeadlineAt: new Date(end + schedule.recoveryWindowMilliseconds).toISOString(),
        publicationOffsets: [],
        state: 'pending',
        nextAttemptAt: '2099-01-01T00:00:00.000Z',
        attemptCount: 0,
        semanticFingerprint: `sha256:snapshot-compaction-${periodOrdinal}`,
        createdAt: new Date(end).toISOString(),
      };
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(obligations[0]), 'utf8') >= 23 * 1024,
      'the fixture matches the per-period size seen on advertiser 8784'
    );
    for (const obligation of obligations) await store.putObligation(obligation);

    const period = {
      start: new Date(firstPeriodStart).toISOString(),
      end: new Date(finalPeriodEnd).toISOString(),
    };
    const query = { account_id: accountId, view: 'periods', period };
    const snapshot = await store.createSnapshot(query);
    const expandedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    assert.ok(expandedBytes > 8 * 1024 * 1024, 'the expanded snapshot reproduces the former hard failure');
    const stored = await pool.query(`SELECT byte_count, data FROM adcp_reporting_snapshots WHERE snapshot_id = $1`, [
      snapshot.snapshotId,
    ]);
    const compact = JSON.parse(gunzipSync(Buffer.from(stored.rows[0].data.payload, 'base64')).toString('utf8'));
    const storedBytes = Number(stored.rows[0].byte_count);
    t.diagnostic(`300-obligation snapshot: ${storedBytes} stored bytes; expanded: ${expandedBytes} bytes`);
    assert.equal(stored.rows[0].data.storageFormat, 'reporting-ledger-gzip-base64-v1');
    assert.equal(compact.storageFormat, 'reporting-ledger-obligation-templates-v1');
    assert.equal(compact.obligationTemplates.length, 2);
    assert.ok(storedBytes < 4 * 1024 * 1024, 'the 8784-shaped snapshot keeps at least 4 MiB headroom');

    const handlerReadingStoredRow = () => {
      const otherProcess = newStoreWithoutHeldSnapshots();
      return ledger.createReportingStatusHandler(
        new Proxy(otherProcess, {
          get(target, property) {
            if (property === 'createSnapshot') return async () => snapshot;
            const value = target[property];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
      );
    };
    let handler = handlerReadingStoredRow();
    const statusRequest = {
      account: configuration.account,
      view: 'periods',
      period,
      pagination: { max_results: firstGenerationPeriods + 1 },
    };
    const context = { account: configuration.account };
    const compactPage = await handler(statusRequest, context);
    const compactCursorPage = await handler(
      { ...statusRequest, pagination: { max_results: 10, cursor: compactPage.pagination.cursor } },
      context
    );
    await pool.query(
      `UPDATE adcp_reporting_snapshots
          SET data = $2::jsonb, byte_count = $3
        WHERE snapshot_id = $1`,
      [snapshot.snapshotId, JSON.stringify(snapshot), expandedBytes]
    );
    handler = handlerReadingStoredRow();
    const legacyPage = await handler(statusRequest, context);
    const legacyCursorPage = await handler(
      { ...statusRequest, pagination: { max_results: 10, cursor: legacyPage.pagination.cursor } },
      context
    );
    assert.equal(JSON.stringify(compactPage), JSON.stringify(legacyPage));
    assert.equal(JSON.stringify(compactCursorPage), JSON.stringify(legacyCursorPage));
  });

  test('refuses a compact snapshot whose expanded obligations exceed the read capacity', async () => {
    const accountId = 'snapshot-expanded-capacity';
    const snapshot = await store.createSnapshot({ account_id: accountId, view: 'periods' });
    const { obligations: _obligations, ...snapshotMetadata } = snapshot;
    const compact = {
      storageFormat: 'reporting-ledger-obligation-templates-v1',
      snapshot: snapshotMetadata,
      obligationTemplates: [{ frozenScope: 'x'.repeat(1024 * 1024) }],
      obligations: Array.from({ length: 257 }, () => ({ templateIndex: 0, fields: {} })),
    };
    const storedJson = JSON.stringify(compact);
    assert.ok(Buffer.byteLength(storedJson, 'utf8') < 8 * 1024 * 1024);
    await pool.query(
      `UPDATE adcp_reporting_snapshots
          SET data = $2::jsonb, byte_count = $3
        WHERE snapshot_id = $1`,
      [snapshot.snapshotId, storedJson, Buffer.byteLength(storedJson, 'utf8')]
    );
    await assert.rejects(
      () => newStoreWithoutHeldSnapshots().readSnapshotPage(snapshot.snapshotId, accountId, undefined, 1),
      error => error.name === 'ReportingLedgerSnapshotUnavailableError'
    );
  });

  test('period snapshot projection releases the publication lock before reading account rows', async () => {
    const accountId = 'period-projection-lock-independence';
    const ledger = require('./helpers/ledger.js');
    const source = require('@adcp/sdk/reporting/source');
    const request = source.redactedReportingSourceRequestV1();
    let beginRead;
    const reading = new Promise(resolve => {
      beginRead = resolve;
    });
    let finishRead;
    const readGate = new Promise(resolve => {
      finishRead = resolve;
    });
    let gated = false;
    const delayedPool = {
      query: (...args) => pool.query(...args),
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql, values) => {
            if (!gated && sql.includes('FROM adcp_reporting_configurations')) {
              gated = true;
              beginRead();
              await readGate;
            }
            return client.query(sql, values);
          },
          release: error => client.release(error),
        };
      },
    };
    const delayedStore = newReportingLedgerStoreForTest(ledger, delayedPool, {
      acknowledgeIsolatedDatabase: true,
    });
    const snapshot = delayedStore.createSnapshot({ account_id: accountId, view: 'periods' });
    try {
      await reading;
      const now = new Date().toISOString();
      const write = store.putConfiguration({
        configurationId: 'rcfg_period_projection_lock',
        account: { ...request.account, account_id: accountId },
        sourceScope: request.sourceScope,
        delivery_config_id: accountId,
        delivery_config_version: 1,
        offeringId: request.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: 'UTC',
        schedule: { anchor: now, periodMilliseconds: 3_600_000, deliverySlaMilliseconds: 0 },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
        installedAt: now,
        semanticFingerprint: 'sha256:period-projection-lock',
      });
      const completed = await Promise.race([
        write.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 2_000)),
      ]);
      assert.equal(completed, true, 'publication must not wait for snapshot projection');
    } finally {
      finishRead();
      await snapshot;
    }
  });

  test('claims only terminal zero-buy official obligations that have no revision', async () => {
    const source = require('@adcp/sdk/reporting/source');
    const request = source.redactedReportingSourceRequestV1();
    const account = { ...request.account, account_id: 'terminal-zero-buy-repair' };
    let terminalRepairScans = 0;
    const observedPool = {
      query: (sql, values) => {
        if (sql.includes("state = 'terminal'")) terminalRepairScans += 1;
        return pool.query(sql, values);
      },
      connect: () => pool.connect(),
    };
    const claimStore = newReportingLedgerStoreForTest(require('./helpers/ledger.js'), observedPool, {
      acknowledgeIsolatedDatabase: true,
    });
    const now = new Date();
    const start = new Date(now.getTime() - 3_600_000).toISOString();
    const end = new Date(now.getTime() - 1_000).toISOString();
    const configuration = {
      configurationId: 'rcfg_terminal_zero_buy_repair',
      account,
      sourceScope: request.sourceScope,
      delivery_config_id: 'rpt_terminal_zero_buy_repair',
      delivery_config_version: 1,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'official',
      finalityPolicy: {
        policyId: 'terminal-zero-buy-source-final-v1',
        basis: 'source_final',
        sourceSignal: 'fixture.is_final',
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: [],
      mediaBuyIds: [],
      sourceTimezone: 'UTC',
      schedule: {
        anchor: start,
        periodMilliseconds: 3_600_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 3_600_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      installedAt: start,
      semanticFingerprint: 'sha256:terminal-zero-buy-configuration',
    };
    await claimStore.putConfiguration(configuration);
    const obligation = {
      reporting_obligation_id: 'robl_terminal_zero_buy_repair',
      configurationId: configuration.configurationId,
      account,
      sourceScope: request.sourceScope,
      delivery_config_id: configuration.delivery_config_id,
      delivery_config_version: configuration.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'official',
      finalityPolicy: configuration.finalityPolicy,
      periodOrdinal: 0,
      period: { start, end, sourceTimezone: 'UTC' },
      schedule: configuration.schedule,
      scopeResolvedAt: end,
      coverage: {
        status: 'full',
        evaluatedAt: end,
        mediaBuyIds: [],
        fullyCoveredMediaBuyIds: [],
        partiallyCoveredMediaBuyIds: [],
        unsupportedMediaBuyIds: [],
        unknownMediaBuyIds: [],
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: [],
      mediaBuyIds: [],
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      expectedAt: end,
      recoveryDeadlineAt: now.toISOString(),
      publicationOffsets: [],
      nextAttemptAt: end,
      attemptCount: 0,
      state: 'terminal',
      semanticFingerprint: 'sha256:terminal-zero-buy-obligation',
      createdAt: end,
    };
    await claimStore.putObligation(obligation);
    await claimStore.putObligation({
      ...obligation,
      reporting_obligation_id: 'robl_terminal_buy_bearing',
      periodOrdinal: 1,
      coverage: {
        ...obligation.coverage,
        mediaBuyIds: request.coverage.mediaBuyIds,
        fullyCoveredMediaBuyIds: request.coverage.mediaBuyIds,
      },
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      semanticFingerprint: 'sha256:terminal-buy-bearing-obligation',
    });
    const pending = {
      ...obligation,
      reporting_obligation_id: 'robl_pending_buy_bearing',
      periodOrdinal: 2,
      coverage: {
        ...obligation.coverage,
        mediaBuyIds: request.coverage.mediaBuyIds,
        fullyCoveredMediaBuyIds: request.coverage.mediaBuyIds,
      },
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      nextAttemptAt: start,
      state: 'pending',
      semanticFingerprint: 'sha256:pending-buy-bearing-obligation',
    };
    await claimStore.putObligation(pending);
    const peerAccount = { ...account, account_id: 'terminal-zero-buy-repair-peer' };
    const peerConfiguration = {
      ...configuration,
      configurationId: 'rcfg_terminal_zero_buy_repair_peer',
      account: peerAccount,
      delivery_config_id: 'rpt_terminal_zero_buy_repair_peer',
      semanticFingerprint: 'sha256:terminal-zero-buy-peer-configuration',
    };
    await claimStore.putConfiguration(peerConfiguration);
    const peerObligation = {
      ...obligation,
      reporting_obligation_id: 'robl_terminal_zero_buy_repair_peer',
      configurationId: peerConfiguration.configurationId,
      account: peerAccount,
      delivery_config_id: peerConfiguration.delivery_config_id,
      semanticFingerprint: 'sha256:terminal-zero-buy-peer-obligation',
    };
    await claimStore.putObligation(peerObligation);

    const pendingLease = await claimStore.claimObligation({
      owner: 'ordinary-pending-worker',
      now: now.toISOString(),
      leaseMilliseconds: 60_000,
      account_id: account.account_id,
    });
    assert.ok(pendingLease);
    assert.equal(pendingLease.obligation.reporting_obligation_id, pending.reporting_obligation_id);
    assert.equal(terminalRepairScans, 0, 'pending work must not invoke the terminal repair scan');
    pendingLease.obligation.state = 'terminal';
    await claimStore.updateObligation(pendingLease.obligation, pendingLease);
    await claimStore.releaseObligationLease(pendingLease);

    const repair = await claimStore.claimObligation({
      owner: 'zero-buy-repair-worker',
      now: now.toISOString(),
      leaseMilliseconds: 60_000,
      account_id: account.account_id,
    });
    assert.ok(repair);
    assert.equal(repair.obligation.reporting_obligation_id, obligation.reporting_obligation_id);
    const zeroRevision = (revisionId, reportingObligationId) => {
      const bytes = Buffer.from(
        canonicalize({
          reporting_revision_id: revisionId,
          row_count: 0,
          control_totals: [],
          reporting_rows: [],
        })
      );
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        reporting_revision_id: revisionId,
        reporting_obligation_id: reportingObligationId,
        revisionNumber: 1,
        finality: 'official',
        kind: 'official',
        rows: [],
        manifest: {
          stagedCommitRef: revisionId,
          manifestSha256: 'a'.repeat(64),
          byteCount: 1,
          encoding: 'canonical_json_utf8_v1',
          level: 'basic',
        },
        sourcePublicationId: revisionId,
        binding: { algorithm: 'rfc8785_jcs_v1', sha256, byteCount: bytes.byteLength, rowCount: 0 },
        observedAt: end,
        dataThrough: end,
        dataThroughPrecision: 'exact',
        sourceReadCutoffAt: end,
        createdAt: now.toISOString(),
        wireRevision: { reporting_revision_id: revisionId, revision_content_sha256: sha256, control_totals: [] },
      };
    };
    await claimStore.commitRevision(
      zeroRevision('rrev_terminal_zero_buy_repair', obligation.reporting_obligation_id),
      repair
    );
    await claimStore.releaseObligationLease(repair);
    assert.equal(
      await claimStore.claimObligation({
        owner: 'zero-buy-replay-worker',
        now: now.toISOString(),
        leaseMilliseconds: 60_000,
        account_id: account.account_id,
      }),
      null
    );
    assert.equal(terminalRepairScans, 2, 'a successful repair remains eligible for one follow-up scan');
    assert.equal(
      await claimStore.claimObligation({
        owner: 'zero-buy-cooldown-worker',
        now: now.toISOString(),
        leaseMilliseconds: 60_000,
        account_id: account.account_id,
      }),
      null
    );
    assert.equal(terminalRepairScans, 2, 'an empty repair scan starts the store cooldown');
    const peerRepair = await claimStore.claimObligation({
      owner: 'zero-buy-peer-worker',
      now: now.toISOString(),
      leaseMilliseconds: 60_000,
      account_id: peerAccount.account_id,
    });
    assert.ok(peerRepair, 'one account cooldown must not suppress another account repair');
    assert.equal(peerRepair.obligation.reporting_obligation_id, peerObligation.reporting_obligation_id);
    assert.equal(terminalRepairScans, 3);
    await claimStore.commitRevision(
      zeroRevision('rrev_terminal_zero_buy_repair_peer', peerObligation.reporting_obligation_id),
      peerRepair
    );
    await claimStore.releaseObligationLease(peerRepair);
  });

  test('producer keeps its account lock queue position beyond the connection statement timeout', async t => {
    const { Pool } = require('pg');
    const ledger = require('./helpers/ledger.js');
    const source = require('@adcp/sdk/reporting/source');
    const request = source.redactedReportingSourceRequestV1();
    const accountId = 'producer-lock-queue';
    const timedPool = new Pool({
      connectionString: DATABASE_URL,
      max: 1,
      options: `-c search_path="${schema}" -c statement_timeout=500ms -c lock_timeout=25ms`,
    });
    t.after(() => timedPool.end());
    const timedStore = newReportingLedgerStoreForTest(ledger, timedPool, { acknowledgeIsolatedDatabase: true });
    const holder = await pool.connect();
    await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`adcp-reporting-account:${accountId}`]);
    try {
      const now = new Date().toISOString();
      const configuration = {
        configurationId: 'rcfg_producer_lock_queue',
        account: { ...request.account, account_id: accountId },
        sourceScope: request.sourceScope,
        delivery_config_id: 'producer-lock-queue',
        delivery_config_version: 1,
        offeringId: request.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: 'UTC',
        schedule: { anchor: now, periodMilliseconds: 3_600_000, deliverySlaMilliseconds: 0 },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
        installedAt: now,
        semanticFingerprint: 'sha256:producer-lock-queue',
      };
      const pending = timedStore.putConfiguration(configuration).then(
        value => ({ value }),
        error => ({ error })
      );
      await new Promise(resolve => setTimeout(resolve, 750));
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`adcp-reporting-account:${accountId}`]);
      const result = await pending;
      if ('error' in result) throw result.error;
      assert.equal(result.value.value.configurationId, configuration.configurationId);
      assert.equal((await timedPool.query('SHOW statement_timeout')).rows[0].statement_timeout, '500ms');
      assert.equal((await timedPool.query('SHOW lock_timeout')).rows[0].lock_timeout, '25ms');

      const shortStore = newReportingLedgerStoreForTest(ledger, timedPool, {
        acknowledgeIsolatedDatabase: true,
        producerLockTimeoutMilliseconds: 50,
      });
      const shortAccountId = `${accountId}-bounded`;
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        `adcp-reporting-account:${shortAccountId}`,
      ]);
      try {
        await assert.rejects(
          () =>
            shortStore.putConfiguration({
              ...configuration,
              configurationId: `${configuration.configurationId}-bounded`,
              account: { ...configuration.account, account_id: shortAccountId },
              delivery_config_id: shortAccountId,
            }),
          error => error.name === 'ReportingProducerLockContentionError'
        );
      } finally {
        await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
          `adcp-reporting-account:${shortAccountId}`,
        ]);
      }
      assert.equal((await timedPool.query('SHOW statement_timeout')).rows[0].statement_timeout, '500ms');
      assert.equal((await timedPool.query('SHOW lock_timeout')).rows[0].lock_timeout, '25ms');
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`adcp-reporting-account:${accountId}`]);
      holder.release();
    }
  });

  test('unreadable issues participate in PostgreSQL health-filtered snapshots', async t => {
    const ledger = require('./helpers/ledger.js');
    const source = require('@adcp/sdk/reporting/source');
    const { Pool } = require('pg');
    const unreadableSchema = `${schema}_unreadable`;
    await bootstrapPool.query(`CREATE SCHEMA "${unreadableSchema}"`);
    const unreadablePool = new Pool({
      connectionString: DATABASE_URL,
      options: `-c search_path="${unreadableSchema}"`,
    });
    t.after(async () => {
      await unreadablePool.end();
      await bootstrapPool.query(`DROP SCHEMA IF EXISTS "${unreadableSchema}" CASCADE`);
    });
    await unreadablePool.query(reportingLedgerMigrationForTest(ledger));
    const store = newReportingLedgerStoreForTest(ledger, unreadablePool, { acknowledgeIsolatedDatabase: true });
    const request = source.redactedReportingSourceRequestV1();
    const now = Date.now();
    const start = new Date(now - 3_600_000).toISOString();
    const end = new Date(now - 1_000).toISOString();
    const schedule = { anchor: start, periodMilliseconds: 3_600_000, deliverySlaMilliseconds: 0 };
    const shared = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: 'rpt_unreadable_pg',
      delivery_config_version: 1,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'official',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await store.putConfiguration({
      ...shared,
      configurationId: 'rcfg_unreadable_pg',
      sourceTimezone: 'UTC',
      schedule,
      installedAt: start,
      semanticFingerprint: 'sha256:unreadable-configuration',
    });
    const obligation = {
      ...shared,
      reporting_obligation_id: 'robl_unreadable_pg',
      configurationId: 'rcfg_unreadable_pg',
      periodOrdinal: 0,
      period: { start, end, sourceTimezone: 'UTC' },
      schedule,
      scopeResolvedAt: end,
      coverage: {
        status: 'full',
        evaluatedAt: end,
        mediaBuyIds: request.coverage.mediaBuyIds,
        fullyCoveredMediaBuyIds: request.coverage.mediaBuyIds,
        partiallyCoveredMediaBuyIds: [],
        unsupportedMediaBuyIds: [],
        unknownMediaBuyIds: [],
      },
      expectedAt: end,
      recoveryDeadlineAt: new Date(now + 3_600_000).toISOString(),
      publicationOffsets: [],
      nextAttemptAt: end,
      attemptCount: 0,
      state: 'pending',
      semanticFingerprint: 'sha256:unreadable-obligation',
      createdAt: new Date(now).toISOString(),
    };
    await store.putObligation(obligation);
    const lease = await store.claimObligation({
      owner: 'worker-unreadable',
      now: new Date(now).toISOString(),
      leaseMilliseconds: 60_000,
    });
    assert.equal(lease.obligation.reporting_obligation_id, obligation.reporting_obligation_id);
    const revisionId = 'rrev_unreadable_pg';
    const bytes = Buffer.from(
      canonicalize({
        reporting_revision_id: revisionId,
        row_count: 0,
        control_totals: [],
        reporting_rows: [],
      })
    );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await store.commitRevision(
      {
        reporting_revision_id: revisionId,
        reporting_obligation_id: obligation.reporting_obligation_id,
        revisionNumber: 1,
        finality: 'official',
        kind: 'official',
        rows: [],
        manifest: { level: 'basic', objectRef: 'manifest', sha256: 'a'.repeat(64), byteCount: 1 },
        sourcePublicationId: 'publication-unreadable-pg',
        binding: { algorithm: 'rfc8785_jcs_v1', sha256, byteCount: bytes.byteLength, rowCount: 0 },
        observedAt: new Date(now).toISOString(),
        dataThrough: end,
        sourceReadCutoffAt: end,
        createdAt: new Date(now).toISOString(),
        wireRevision: { reporting_revision_id: revisionId, revision_content_sha256: sha256, control_totals: [] },
      },
      lease
    );
    const issue = {
      issueId: 'rpti_unreadable_pg',
      reporting_obligation_id: obligation.reporting_obligation_id,
      reporting_revision_id: revisionId,
      code: 'REVISION_UNREADABLE',
      severity: 'delayed',
      responsibleParty: 'seller',
      recommendedAction: 'wait_for_retry',
      openedAt: end,
      observedAt: end,
    };
    await store.putIssue(issue);
    const handler = ledger.createReportingStatusHandler(store);
    const read = health =>
      handler(
        {
          account: request.account,
          view: 'periods',
          health,
          delivery_config_ids: [shared.delivery_config_id],
          period: { start, end },
        },
        { account: request.account }
      );
    const delayed = await read(['delayed']);
    assert.equal(delayed.status, 'completed');
    assert.equal(delayed.periods.length, 1);
    assert.equal(delayed.periods[0].health, 'delayed');
    // Snapshot pagination counts the obligation and its retained revision header.
    assert.equal(delayed.pagination.total_count, 2);
    assert.equal((await read(['complete'])).periods.length, 0);
    await store.putIssue({ ...issue, issueState: 'resolved' });
    assert.equal((await read(['complete'])).periods.length, 1);
    await store.putIssue({
      ...issue,
      issueId: 'rpti_invalid_unreadable_pg',
      reporting_revision_id: 'unattributed_revision',
    });
    const invalid = await read(['delayed']);
    assert.equal(invalid.failure_kind, 'operational');
    assert.equal(invalid.periods, undefined);
    assert.equal(JSON.stringify(invalid).includes('unattributed_revision'), false);
  });

  test('fences stale workers and binds stored rows before snapshot reads', async () => {
    const source = require('@adcp/sdk/reporting/source');
    const request = source.redactedReportingSourceRequestV1();
    const now = Date.now();
    const configuration = {
      configurationId: 'rcfg_pg_fixture',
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
        anchor: new Date(now - 3_600_000).toISOString(),
        periodMilliseconds: 3_600_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 3_600_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      installedAt: new Date(now - 3_600_000).toISOString(),
      semanticFingerprint: 'sha256:configuration',
    };
    await store.putConfiguration(configuration);
    const obligation = {
      reporting_obligation_id: 'robl_pg_fixture',
      configurationId: configuration.configurationId,
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      periodOrdinal: 0,
      period: {
        start: new Date(now - 3_600_000).toISOString(),
        end: new Date(now - 1_000).toISOString(),
        sourceTimezone: 'UTC',
      },
      schedule: configuration.schedule,
      scopeResolvedAt: new Date(now - 1_000).toISOString(),
      coverage: {
        status: 'full',
        evaluatedAt: new Date(now - 1_000).toISOString(),
        mediaBuyIds: request.coverage.mediaBuyIds,
        fullyCoveredMediaBuyIds: request.coverage.mediaBuyIds,
        partiallyCoveredMediaBuyIds: [],
        unsupportedMediaBuyIds: [],
        unknownMediaBuyIds: [],
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceSettings: request.sourceSettings,
      contract: request.contract,
      expectedAt: new Date(now - 1_000).toISOString(),
      recoveryDeadlineAt: new Date(now + 3_600_000).toISOString(),
      publicationOffsets: [],
      nextAttemptAt: new Date(now - 1_000).toISOString(),
      attemptCount: 0,
      state: 'pending',
      semanticFingerprint: 'sha256:obligation',
      createdAt: new Date(now).toISOString(),
    };
    await store.putObligation(obligation);

    const first = await store.claimObligation({
      owner: 'worker-one',
      now: new Date(now).toISOString(),
      leaseMilliseconds: 60_000,
    });
    assert.ok(first);
    const competing = await store.claimObligation({
      owner: 'worker-two',
      now: new Date(now).toISOString(),
      leaseMilliseconds: 60_000,
    });
    assert.equal(competing, null);
    await pool.query(
      `UPDATE adcp_reporting_obligations SET lease_expires_at = clock_timestamp() - interval '1 second'
        WHERE obligation_id = $1`,
      [obligation.reporting_obligation_id]
    );
    const second = await store.claimObligation({
      owner: 'worker-two',
      now: new Date(now).toISOString(),
      leaseMilliseconds: 60_000,
    });
    assert.ok(second);

    const rows = [{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 0, viewable_rate: 0.875 }];
    const bytes = Buffer.from(
      canonicalize({
        reporting_revision_id: 'rrev_pg_fixture',
        row_count: rows.length,
        control_totals: [],
        reporting_rows: rows,
      })
    );
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const revision = {
      reporting_revision_id: 'rrev_pg_fixture',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'snapshot',
      kind: 'snapshot',
      manifest: { level: 'basic', objectRef: 'manifest', sha256: 'a'.repeat(64), byteCount: 1 },
      sourcePublicationId: 'publication-pg-fixture',
      binding: { algorithm: 'rfc8785_jcs_v1', sha256, byteCount: bytes.byteLength, rowCount: rows.length },
      rows,
      observedAt: new Date(now).toISOString(),
      dataThrough: new Date(now - 1_000).toISOString(),
      sourceReadCutoffAt: new Date(now).toISOString(),
      createdAt: new Date(now).toISOString(),
      wireRevision: {
        reporting_revision_id: 'rrev_pg_fixture',
        revision_content_sha256: sha256,
        control_totals: [],
      },
    };
    await assert.rejects(() => store.commitRevision(revision, first), ReportingLedgerLeaseLostError);
    await assert.rejects(
      () =>
        store.commitRevision(revision, {
          ...second,
          obligation: { ...second.obligation, reporting_obligation_id: 'robl_pg_other' },
        }),
      ReportingLedgerLeaseLostError
    );
    const committed = await store.commitRevision(revision, second);
    assert.equal(committed.inserted, true);
    const staleFailureIssue = {
      issueId: 'rpti_pg_stale_worker_failure',
      reporting_obligation_id: obligation.reporting_obligation_id,
      code: 'PRODUCTION_FAILED',
      severity: 'delayed',
      responsibleParty: 'seller',
      recommendedAction: 'wait_for_retry',
      openedAt: new Date(now).toISOString(),
      observedAt: new Date(now).toISOString(),
    };
    await assert.rejects(
      () =>
        store.updateObligation(
          { ...first.obligation, attemptCount: first.obligation.attemptCount + 1 },
          first,
          staleFailureIssue
        ),
      ReportingLedgerLeaseLostError
    );
    assert.equal(
      (await store.listIssues(obligation.reporting_obligation_id)).some(
        value => value.issueId === staleFailureIssue.issueId
      ),
      false,
      'an expired worker cannot reopen a production issue after its replacement commits'
    );
    const exactHandler = require('./helpers/ledger.js').createReportingStatusHandler(store);
    const exact = await exactHandler(
      {
        account: request.account,
        view: 'revision',
        reporting_revision_id: revision.reporting_revision_id,
      },
      { account: { account_id: request.account.account_id } }
    );
    assert.equal(exact.revision.reporting_revision_id, revision.reporting_revision_id);
    assert.deepEqual(exact.reporting_rows, rows);
    await assert.rejects(
      () => store.commitRevision({ ...revision, finality: 'official', kind: 'official' }, second),
      /transaction failed/
    );
    const officialId = 'rrev_pg_fixture_official';
    const officialBytes = Buffer.from(
      canonicalize({
        reporting_revision_id: officialId,
        row_count: rows.length,
        control_totals: [],
        reporting_rows: rows,
      })
    );
    const officialSha256 = createHash('sha256').update(officialBytes).digest('hex');
    const official = {
      ...revision,
      reporting_revision_id: officialId,
      revisionNumber: 2,
      finality: 'official',
      kind: 'official',
      supersedes_reporting_revision_id: revision.reporting_revision_id,
      sourcePublicationId: 'publication-pg-fixture-official',
      binding: {
        algorithm: 'rfc8785_jcs_v1',
        sha256: officialSha256,
        byteCount: officialBytes.byteLength,
        rowCount: rows.length,
      },
      wireRevision: {
        ...revision.wireRevision,
        reporting_revision_id: officialId,
        revision_content_sha256: officialSha256,
      },
    };
    assert.equal((await store.commitRevision(official, second)).inserted, true);
    const afterOfficialId = 'rrev_pg_fixture_after_official';
    const afterOfficialBytes = Buffer.from(
      canonicalize({
        reporting_revision_id: afterOfficialId,
        row_count: rows.length,
        control_totals: [],
        reporting_rows: rows,
      })
    );
    const afterOfficialSha256 = createHash('sha256').update(afterOfficialBytes).digest('hex');
    await assert.rejects(
      () =>
        store.commitRevision(
          {
            ...revision,
            reporting_revision_id: afterOfficialId,
            revisionNumber: 3,
            supersedes_reporting_revision_id: officialId,
            binding: {
              algorithm: 'rfc8785_jcs_v1',
              sha256: afterOfficialSha256,
              byteCount: afterOfficialBytes.byteLength,
              rowCount: rows.length,
            },
            wireRevision: {
              ...revision.wireRevision,
              reporting_revision_id: afterOfficialId,
              revision_content_sha256: afterOfficialSha256,
            },
          },
          second
        ),
      ReportingLedgerContinuityError
    );

    // Row-free listings return the same headers in order, scoped to the
    // caller's account when one is supplied, without materializing rows.
    const fullRevisions = await store.listRevisions(obligation.reporting_obligation_id);
    const revisionMetadata = await store.listRevisionMetadata(obligation.reporting_obligation_id);
    assert.deepEqual(
      revisionMetadata,
      fullRevisions.map(({ rows: _rows, ...metadata }) => metadata)
    );
    assert.deepEqual(
      revisionMetadata.map(value => value.reporting_revision_id),
      [revision.reporting_revision_id, officialId]
    );
    assert.ok(revisionMetadata.every(value => !('rows' in value)));
    assert.equal(
      (await store.listRevisionMetadata(obligation.reporting_obligation_id, request.account.account_id)).length,
      2
    );
    assert.deepEqual(await store.listRevisionMetadata(obligation.reporting_obligation_id, 'acct_other'), []);
    assert.deepEqual(await store.listAdjustmentMetadata(obligation.reporting_obligation_id), []);

    const issue = {
      issueId: 'rpti_pg_fixture',
      reporting_obligation_id: obligation.reporting_obligation_id,
      code: 'PRODUCTION_FAILED',
      severity: 'delayed',
      responsibleParty: 'seller',
      recommendedAction: 'wait_for_retry',
      openedAt: new Date(now).toISOString(),
      observedAt: new Date(now).toISOString(),
    };
    await store.putIssue(issue);
    await store.resolveIssue(issue.issueId, new Date(now + 1).toISOString());
    await store.putIssue({ ...issue, observedAt: new Date(now + 2).toISOString() });
    assert.equal((await store.listIssues(obligation.reporting_obligation_id)).at(-1).resolvedAt, undefined);
    await store.resolveIssue(issue.issueId, new Date(now + 3).toISOString());
    assert.equal(
      (await store.listIssues(obligation.reporting_obligation_id)).at(-1).resolvedAt,
      new Date(now + 3).toISOString()
    );

    const competingTransitions = await Promise.all(
      ['delayed', 'complete'].map((health, index) =>
        store.appendTransition({
          transitionId: `rst_pg_competing_${index}`,
          reporting_obligation_id: obligation.reporting_obligation_id,
          previousHealth: 'waiting',
          health,
          issueIds: [],
          occurredAt: new Date(now + 10 + index).toISOString(),
        })
      )
    );
    assert.equal(
      competingTransitions.filter(value => value.inserted).length,
      1,
      'only one transition may advance a predecessor health state'
    );
    const firstTransition = (await store.listTransitions(obligation.reporting_obligation_id))[0];
    assert.equal(
      (
        await store.appendTransition({
          transitionId: 'rst_pg_same_timestamp_successor',
          reporting_obligation_id: obligation.reporting_obligation_id,
          previousHealth: firstTransition.health,
          health: 'action_required',
          issueIds: [],
          occurredAt: firstTransition.occurredAt,
        })
      ).inserted,
      true
    );
    assert.equal((await store.listTransitions(obligation.reporting_obligation_id)).at(-1).health, 'action_required');

    const upgradeAccount = { account_id: 'account-pre-v14-finality' };
    const upgradeConfiguration = {
      ...configuration,
      configurationId: 'rcfg_pg_pre_v14_finality',
      account: upgradeAccount,
      delivery_config_id: 'delivery-pg-pre-v14-finality',
      semanticFingerprint: 'sha256:pre-v14-finality-configuration',
    };
    await store.putConfiguration(upgradeConfiguration);
    const upgradeObligation = {
      ...obligation,
      reporting_obligation_id: 'robl_pg_pre_v14_finality',
      configurationId: upgradeConfiguration.configurationId,
      account: upgradeAccount,
      delivery_config_id: upgradeConfiguration.delivery_config_id,
      semanticFingerprint: 'sha256:pre-v14-finality-obligation',
    };
    await store.putObligation(upgradeObligation);
    const snapshotCreatedAt = new Date(now + 100).toISOString();
    const legacyTransitionAt = new Date(now + 200).toISOString();
    const officialCreatedAt = new Date(now + 300).toISOString();
    const upgradeSnapshot = {
      ...revision,
      reporting_revision_id: 'rrev_pg_pre_v14_snapshot',
      reporting_obligation_id: upgradeObligation.reporting_obligation_id,
      createdAt: snapshotCreatedAt,
      wireRevision: {
        ...revision.wireRevision,
        reporting_revision_id: 'rrev_pg_pre_v14_snapshot',
      },
    };
    await pool.query(
      `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       VALUES ($1, $2, 1, 'snapshot', 'snapshot', $3, $4::jsonb, $5)`,
      [
        'rrev_pg_pre_v14_snapshot',
        upgradeObligation.reporting_obligation_id,
        'pre-v14-snapshot',
        JSON.stringify(upgradeSnapshot),
        snapshotCreatedAt,
      ]
    );
    assert.deepEqual(
      await store.appendTransition({
        transitionId: 'rst_pg_pre_v14_without_finality',
        reporting_obligation_id: upgradeObligation.reporting_obligation_id,
        previousHealth: 'waiting',
        health: 'complete',
        issueIds: [],
        occurredAt: legacyTransitionAt,
      }),
      { inserted: true }
    );
    const upgradeOfficial = {
      ...official,
      reporting_revision_id: 'rrev_pg_pre_v14_official',
      reporting_obligation_id: upgradeObligation.reporting_obligation_id,
      supersedes_reporting_revision_id: upgradeSnapshot.reporting_revision_id,
      createdAt: officialCreatedAt,
      wireRevision: {
        ...official.wireRevision,
        reporting_revision_id: 'rrev_pg_pre_v14_official',
      },
    };
    await pool.query(
      `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, supersedes_revision_id,
          content_sha256, data, created_at)
       VALUES ($1, $2, 2, 'official', 'official', $3, $4, $5::jsonb, $6)`,
      [
        'rrev_pg_pre_v14_official',
        upgradeObligation.reporting_obligation_id,
        'rrev_pg_pre_v14_snapshot',
        'pre-v14-official',
        JSON.stringify(upgradeOfficial),
        officialCreatedAt,
      ]
    );
    // A pre-v14 row's baseline is never reconstructed, so it resolves to 'none'
    // and the store fails closed against any other claimed predecessor.
    assert.deepEqual(
      await store.appendTransition({
        transitionId: 'rst_pg_pre_v14_reconstructed_predecessor',
        reporting_obligation_id: upgradeObligation.reporting_obligation_id,
        previousHealth: 'complete',
        health: 'complete',
        previousFinality: 'snapshot',
        finality: 'official',
        issueIds: [],
        occurredAt: new Date(now + 400).toISOString(),
      }),
      { inserted: false }
    );
    assert.deepEqual(
      await store.appendTransition({
        transitionId: 'rst_pg_pre_v14_official_successor',
        reporting_obligation_id: upgradeObligation.reporting_obligation_id,
        previousHealth: 'complete',
        health: 'complete',
        previousFinality: 'none',
        finality: 'official',
        issueIds: [],
        occurredAt: new Date(now + 400).toISOString(),
      }),
      { inserted: true }
    );
    assert.equal(
      (await store.listTransitions(upgradeObligation.reporting_obligation_id))[0].finality,
      'none',
      'the pre-v14 row carries the committed baseline after the first resolution'
    );

    const snapshot = await store.createSnapshot({ account_id: request.account.account_id, view: 'periods' });
    assert.match(snapshot.changesCheckpoint, /^[0-9a-f-]{36}$/i);
    const page = await store.readSnapshotPage(snapshot.snapshotId, request.account.account_id, undefined, 10);
    assert.equal(page.revisions.length, 2);
    assert.equal('rows' in page.revisions[0], false, 'snapshots must not duplicate revision row payloads');
    await assert.rejects(
      () => store.readSnapshotPage(snapshot.snapshotId, 'different-account', undefined, 10),
      /unavailable/
    );
    for (const invalid of [null, 1, []]) {
      await assert.rejects(
        () =>
          store.readSnapshotPage(
            snapshot.snapshotId,
            request.account.account_id,
            Buffer.from(JSON.stringify(invalid)).toString('base64url'),
            10
          ),
        ReportingLedgerSnapshotUnavailableError
      );
    }
    await assert.rejects(
      () =>
        store.createSnapshot({
          account_id: request.account.account_id,
          view: 'periods',
          feed_purposes: ['billing'],
          changes_after: snapshot.changesCheckpoint,
        }),
      ReportingLedgerSnapshotUnavailableError
    );

    const deadlineConfiguration = {
      ...configuration,
      configurationId: 'rcfg_pg_deadline',
      delivery_config_id: `${request.delivery_config_id}-deadline`,
      schedule: { ...configuration.schedule, anchor: new Date(now - 7_200_000).toISOString() },
      installedAt: new Date(now - 7_200_000).toISOString(),
      supersededAt: new Date(now - 3_600_000).toISOString(),
      semanticFingerprint: 'sha256:deadline-configuration',
    };
    await store.putConfiguration(deadlineConfiguration);
    const expectedAt = new Date(Date.now() + 500).toISOString();
    const deadlineObligation = {
      ...obligation,
      reporting_obligation_id: 'robl_pg_deadline',
      configurationId: deadlineConfiguration.configurationId,
      delivery_config_id: deadlineConfiguration.delivery_config_id,
      period: {
        start: new Date(now - 7_200_000).toISOString(),
        end: new Date(now - 3_600_000).toISOString(),
        sourceTimezone: 'UTC',
      },
      schedule: deadlineConfiguration.schedule,
      scopeResolvedAt: new Date(now - 3_600_000).toISOString(),
      coverage: { ...obligation.coverage, evaluatedAt: new Date(now - 3_600_000).toISOString() },
      expectedAt,
      recoveryDeadlineAt: new Date(Date.parse(expectedAt) + 3_600_000).toISOString(),
      nextAttemptAt: expectedAt,
      semanticFingerprint: 'sha256:deadline-obligation',
      createdAt: new Date().toISOString(),
    };
    await store.putObligation(deadlineObligation);
    const beforeDeadline = await store.createSnapshot({ account_id: request.account.account_id, view: 'periods' });
    await new Promise(resolve => setTimeout(resolve, 700));
    const afterDeadline = await store.createSnapshot({
      account_id: request.account.account_id,
      view: 'periods',
      changes_after: beforeDeadline.changesCheckpoint,
    });
    const deadlinePage = await store.readSnapshotPage(
      afterDeadline.snapshotId,
      request.account.account_id,
      undefined,
      100
    );
    assert.equal(
      deadlinePage.obligations.some(
        value => value.reporting_obligation_id === deadlineObligation.reporting_obligation_id
      ),
      true,
      'changes_after must include health deadlines crossed without a write'
    );

    await pool.query(
      `INSERT INTO adcp_reporting_snapshots
       (snapshot_id, account_id, query_fingerprint, data, byte_count, created_at, expires_at)
       VALUES ('00000000-0000-4000-8000-000000000001', $1, 'expired', '{}'::jsonb, 2,
               clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 minute')`,
      [request.account.account_id]
    );
    await Promise.all([
      store.createSnapshot({ account_id: request.account.account_id, view: 'periods' }),
      store.createSnapshot({ account_id: 'second-account', view: 'periods' }),
    ]);
    await pool.query(
      `INSERT INTO adcp_reporting_checkpoints
         (checkpoint_id, account_id, scope_fingerprint, ledger_as_of, expires_at)
       VALUES ('00000000-0000-4000-8000-000000000002', 'inactive-account', 'expired',
               clock_timestamp() - interval '1 hour', clock_timestamp() - interval '1 minute')`
    );
    const swept = await sweepExpiredReportingLedgerState(pool, 10);
    assert.equal(swept.checkpointsDeleted, 1);

    // Paged row reads slice inside PostgreSQL and stay account-scoped.
    assert.deepEqual(
      await store.readRevisionRows({
        reporting_revision_id: revision.reporting_revision_id,
        account_id: request.account.account_id,
        offset: 0,
        limit: 5,
      }),
      { rows, total: rows.length }
    );
    assert.equal(
      await store.readRevisionRows({
        reporting_revision_id: revision.reporting_revision_id,
        account_id: 'acct_other',
        offset: 0,
        limit: 5,
      }),
      null
    );
    const sliceRows = Array.from({ length: 25 }, (_, index) => ({ ordinal: index }));
    await pool.query(
      `INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind, content_sha256, data, created_at)
       VALUES ('rrev_pg_slice', $1, 99, 'snapshot', 'snapshot', $2, jsonb_build_object('rows', $3::jsonb), clock_timestamp())`,
      [obligation.reporting_obligation_id, 'a'.repeat(64), JSON.stringify(sliceRows)]
    );
    const slice = input =>
      store.readRevisionRows({
        reporting_revision_id: 'rrev_pg_slice',
        account_id: request.account.account_id,
        ...input,
      });
    assert.deepEqual(await slice({ offset: 0, limit: 10 }), { rows: sliceRows.slice(0, 10), total: 25 });
    assert.deepEqual(await slice({ offset: 20, limit: 10 }), { rows: sliceRows.slice(20), total: 25 });
    assert.deepEqual(await slice({ offset: 25, limit: 10 }), { rows: [], total: 25 });
    await assert.rejects(() => slice({ offset: -1, limit: 10 }), RangeError);
    await assert.rejects(() => slice({ offset: 0, limit: 0 }), RangeError);
  });
});
