const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { describe, test } = require('node:test');

const {
  REPORTING_STATUS_REVISION_VIEW_MAX_ROWS,
  ReportingLedgerSnapshotUnavailableError,
  ReportingRowStoreError,
  aggregateReportingCoverageV1,
  aggregateReportingHealthV1,
  createReportingProducer,
  createReportingDeliveryHandler,
  createReportingStatusHandler,
  evaluateReportingLedgerCoverageV1,
  projectReportingObligationHealthV1,
  reconcileReportingStatusLifecycleV1,
  reportingManagedDeliveryBindingV1,
  reconcileReportingStatusDeadlinesV1,
  relevantReportingLedgerConfigurations,
  reportingLedgerScopeClosed,
} = require('../../dist/lib/reporting/ledger/index.js');
const {
  buildReportingSourceManifestV1,
  canonicalJsonV1,
  completedReportingSourceResponseV1,
  createInlineReportingSourceExecutor,
  redactedReportingSourceOfferingV1,
  redactedReportingSourceRequestV1,
  redactedReportingSourceResultV1,
  reportingSourceCapabilitiesV1,
} = require('../../dist/lib/reporting/source/index.js');
const { detectReportingContentMismatch } = require('../../dist/lib/reporting/index.js');
const { AdcpError } = require('../../dist/lib/server/decisioning/async-outcome.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const { InMemoryStateStore } = require('../../dist/lib/server/legacy/v5/index.js');
const { GetReportingStatusResponseSchema } = require('../../dist/lib/schemas/index.js');
const { validateResponse } = require('../../dist/lib/validation/schema-validator.js');

const { MemoryLedgerStore } = require('../helpers/memory-reporting-ledger-store.js');

test('history extension preserves an existing daily-to-hourly straddling handoff', async () => {
  const store = new MemoryLedgerStore();
  const predecessor = {
    configurationId: 'daily-history-predecessor',
    account: { account_id: 'history-handoff-account' },
    delivery_config_id: 'history-handoff',
    delivery_config_version: 1,
    sourceTimezone: 'UTC',
    installedAt: '2026-10-20T00:00:00.000Z',
    semanticFingerprint: `sha256:${'a'.repeat(64)}`,
    schedule: { anchor: '2026-10-20T00:00:00.000Z', periodMilliseconds: 86_400_000 },
  };
  const successor = {
    ...predecessor,
    configurationId: 'hourly-history-successor',
    delivery_config_version: 2,
    installedAt: '2026-10-21T10:30:00.000Z',
    semanticFingerprint: `sha256:${'b'.repeat(64)}`,
    schedule: { anchor: '2026-10-21T00:00:00.000Z', periodMilliseconds: 3_600_000 },
  };
  await store.putConfiguration(predecessor);
  await store.putConfiguration(successor);

  // The daily predecessor owns its whole final day through October 22, while
  // the hourly successor starts at 11:00 on October 21. Extending the earlier
  // prefix must preserve that already-valid overlap at the handoff.
  const extended = await store.extendConfigurationHistory({
    configurationId: predecessor.configurationId,
    historyStart: '2026-10-18T00:00:00.000Z',
    historyStartOrdinal: -2,
  });
  assert.deepEqual(extended, {
    ...predecessor,
    historyStart: '2026-10-18T00:00:00.000Z',
    historyStartOrdinal: -2,
  });
  await assert.rejects(
    store.extendConfigurationHistory({
      configurationId: successor.configurationId,
      historyStart: '2026-10-21T10:00:00.000Z',
      historyStartOrdinal: 10,
    }),
    /overlaps/,
    'the newly requested successor hour is owned by the predecessor'
  );
  assert.deepEqual(await store.listConfigurations(), [extended, successor]);
  assert.deepEqual(await store.listObligations(), []);
});

test('planning bounds do not release retained debt to successor history', async () => {
  const store = new MemoryLedgerStore();
  const predecessor = {
    configurationId: 'bounded-history-predecessor',
    account: { account_id: 'bounded-history-account' },
    delivery_config_id: 'bounded-history-family',
    delivery_config_version: 1,
    sourceTimezone: 'UTC',
    installedAt: '2026-01-01T00:00:00.000Z',
    semanticFingerprint: `sha256:${'c'.repeat(64)}`,
    schedule: { anchor: '2026-01-01T00:00:00.000Z', periodMilliseconds: 300_000 },
  };
  const successor = {
    ...predecessor,
    configurationId: 'bounded-history-successor',
    delivery_config_version: 2,
    installedAt: '2026-01-01T00:30:00.000Z',
    semanticFingerprint: `sha256:${'d'.repeat(64)}`,
  };
  await store.putConfiguration(predecessor);
  await store.putObligation({
    ...healthObligation(),
    reporting_obligation_id: 'bounded-history-retained-debt',
    configurationId: predecessor.configurationId,
    account: predecessor.account,
    delivery_config_id: predecessor.delivery_config_id,
    delivery_config_version: predecessor.delivery_config_version,
    periodOrdinal: 3,
    period: {
      start: '2026-01-01T00:15:00.000Z',
      end: '2026-01-01T00:20:00.000Z',
      sourceTimezone: 'UTC',
    },
    semanticFingerprint: `sha256:${'e'.repeat(64)}`,
  });
  await store.endConfigurationPlanning({
    account_id: predecessor.account.account_id,
    configurationId: predecessor.configurationId,
    planningEnd: '2026-01-01T00:05:00.000Z',
  });

  await assert.rejects(
    store.putConfiguration({
      ...successor,
      historyStart: '2026-01-01T00:10:00.000Z',
      historyStartOrdinal: 2,
    }),
    /overlaps/
  );
  await store.putConfiguration(successor);
  await assert.rejects(
    store.extendConfigurationHistory({
      configurationId: successor.configurationId,
      historyStart: '2026-01-01T00:10:00.000Z',
      historyStartOrdinal: 2,
    }),
    /overlaps/
  );
  assert.equal((await store.listObligations()).at(-1).reporting_obligation_id, 'bounded-history-retained-debt');
});

test('reserves every fifth claim for overdue history across single-iteration worker passes', async () => {
  const store = new MemoryLedgerStore();
  const producer = createReportingProducer({
    store,
    source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
    offerings: [redactedReportingSourceOfferingV1],
    contact: { name: 'Reporting operations' },
  });
  const now = new Date('2026-12-15T12:00:00.000Z');
  const base = healthObligation();
  const history = {
    ...base,
    reporting_obligation_id: 'obligation-starved-history',
    history: true,
    semanticFingerprint: 'sha256:starved-history',
  };
  store.obligations.set(history.reporting_obligation_id, history);
  for (let index = 0; index < 5; index += 1) {
    const obligation = {
      ...base,
      reporting_obligation_id: `obligation-continuous-live-${index}`,
      periodOrdinal: index + 1,
      semanticFingerprint: `sha256:continuous-live-${index}`,
    };
    store.obligations.set(obligation.reporting_obligation_id, obligation);
  }

  for (let pass = 0; pass < 5; pass += 1) {
    const result = await producer.runWorker({ now: () => now, maxIterations: 1, omitLifecycleSweeps: true });
    assert.equal(result.claimed, 1);
  }

  const retainedHistory = await store.getObligation('obligation-starved-history');
  assert.equal(retainedHistory.state, 'terminal', 'the reserved claim must drain history despite continuing live work');
  assert.equal(
    (await store.listObligations()).filter(obligation => !obligation.history && obligation.state === 'pending').length,
    1,
    'fresh work retains the other four claims'
  );
});

function sha(value) {
  return createHash('sha256').update(canonicalJsonV1(value)).digest('hex');
}

function healthObligation() {
  const request = redactedReportingSourceRequestV1();
  return {
    reporting_obligation_id: 'obligation-health',
    configurationId: 'configuration-health',
    account: request.account,
    sourceScope: request.sourceScope,
    delivery_config_id: request.delivery_config_id,
    delivery_config_version: request.delivery_config_version,
    offeringId: request.offeringId,
    report_definition_id: request.report_definition_id,
    feedPurpose: 'analytics',
    requiredFinality: 'snapshot',
    periodOrdinal: 0,
    period: { start: request.period.start, end: request.period.end, sourceTimezone: 'UTC' },
    schedule: {
      anchor: request.period.start,
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 3_600_000,
      recoveryWindowMilliseconds: 3_600_000,
    },
    scopeResolvedAt: request.period.end,
    coverage: {
      status: 'full',
      evaluatedAt: request.period.end,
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
    expectedAt: '2026-09-02T01:00:00.000Z',
    recoveryDeadlineAt: '2026-09-02T02:00:00.000Z',
    publicationOffsets: [],
    nextAttemptAt: '2026-09-02T01:00:00.000Z',
    attemptCount: 0,
    state: 'pending',
    semanticFingerprint: `sha256:${'a'.repeat(64)}`,
    createdAt: request.period.end,
  };
}

async function withdrawnHistoryBudgetFixture(t) {
  const day = 86_400_000;
  const now = Date.parse('2026-10-26T12:00:00Z');
  const boundary = now - day / 2;
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new MemoryLedgerStore();
  const request = redactedReportingSourceRequestV1();
  const activeOffering = {
    ...structuredClone(redactedReportingSourceOfferingV1),
    offeringId: 'active-history-offering',
  };
  const source = createInlineReportingSourceExecutor(() => [], activeOffering);
  const installingProducer = createReportingProducer({
    store,
    source,
    offerings: [redactedReportingSourceOfferingV1, activeOffering],
    contact: { name: 'Reporting operations' },
  });
  const input = {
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
      anchor: new Date(boundary).toISOString(),
      periodMilliseconds: day,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: day,
    },
    sourceSettings: request.sourceSettings,
    contract: request.contract,
  };
  await installingProducer.installConfiguration(input, {
    historyStart: new Date(boundary - 4 * day).toISOString(),
  });
  t.mock.timers.tick(1);
  await installingProducer.installConfiguration(
    { ...input, delivery_config_id: 'active-history-config', offeringId: activeOffering.offeringId },
    { historyStart: new Date(boundary - day).toISOString() }
  );
  await installingProducer.planObligations();
  const claims = [];
  const claimObligation = store.claimObligation.bind(store);
  store.claimObligation = async input => {
    const lease = await claimObligation(input);
    if (lease) claims.push(lease.obligation.offeringId);
    return lease;
  };
  const producer = createReportingProducer({
    store,
    source,
    offerings: [activeOffering],
    contact: { name: 'Reporting operations' },
  });
  return { store, producer, claims, activeOffering };
}

describe('seller reporting ledger', () => {
  test('caps summary issues by severity and recency', async () => {
    const store = new MemoryLedgerStore();
    const first = healthObligation();
    const day = 86_400_000;
    const anchor = Date.parse(first.schedule.anchor);
    const ledgerAsOf = new Date(anchor + 102 * day).toISOString();
    store.ledgerAsOf = ledgerAsOf;
    store.configurations.set(first.configurationId, {
      ...first,
      installedAt: new Date(anchor).toISOString(),
    });
    for (let ordinal = 0; ordinal < 102; ordinal += 1) {
      const start = new Date(anchor + ordinal * day).toISOString();
      const end = new Date(anchor + (ordinal + 1) * day).toISOString();
      const reportingObligationId = `obligation-issue-cap-${ordinal.toString().padStart(3, '0')}`;
      store.obligations.set(reportingObligationId, {
        ...first,
        reporting_obligation_id: reportingObligationId,
        periodOrdinal: ordinal,
        period: { start, end, sourceTimezone: 'UTC' },
        scopeResolvedAt: end,
        expectedAt: end,
        recoveryDeadlineAt:
          ordinal < 2
            ? new Date(Date.parse(end) + day).toISOString()
            : new Date(Date.parse(ledgerAsOf) + day).toISOString(),
        createdAt: end,
      });
    }

    const summary = await createReportingStatusHandler(store)(
      { account: first.account, view: 'summary' },
      { account: { account_id: first.account.account_id } }
    );

    assert.equal(summary.obligation_counts.total, 102, 'the issue cap does not change aggregate counts');
    assert.equal(summary.issues.length, 100);
    assert.equal(GetReportingStatusResponseSchema.safeParse(summary).success, true);
    assert.deepEqual(
      summary.issues.map(issue => issue.reporting_obligation_id),
      [
        'obligation-issue-cap-001',
        'obligation-issue-cap-000',
        ...Array.from(
          { length: 98 },
          (_, index) => `obligation-issue-cap-${(101 - index).toString().padStart(3, '0')}`
        ),
      ]
    );
  });

  test('publishes an installed generation under its declared frozen contract', async t => {
    const installed = structuredClone(redactedReportingSourceOfferingV1);
    const current = structuredClone(installed);
    current.contract.reportDefinitionUri = 'https://contracts.example/reporting/delivery-daily-v2';
    current.contract.reportDefinitionSha256 = 'd'.repeat(64);
    const request = redactedReportingSourceRequestV1();
    const anchor = Date.parse(request.period.start);
    t.mock.timers.enable({ apis: ['Date'], now: anchor });
    const store = new MemoryLedgerStore();
    const source = createInlineReportingSourceExecutor(
      input => ({
        reporting_period: { start: input.start_date, end: input.end_date },
        currency: 'USD',
        reporting_rows: [{ media_buy_id: 'fixture-media-buy', impressions: 10, spend: '1.25' }],
        availability_evidence: {
          version: '1.0',
          cells: input.constituents.flatMap(constituent =>
            input.requested_metrics.map(metric => ({
              constituent_id: constituent.constituent_id,
              metric,
              status: 'present',
              data_through: input.end_date,
            }))
          ),
        },
      }),
      current,
      { installedOfferings: [installed] }
    );
    const installing = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], installed),
      offerings: [installed],
      contact: { name: 'Reporting operations' },
    });
    await installing.installConfiguration({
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    t.mock.timers.tick(86_400_001);
    const [obligation] = await installing.planObligations(new Date().toISOString());
    const producer = createReportingProducer({
      store,
      source,
      offerings: [current],
      installedOfferings: [installed],
      contact: { name: 'Reporting operations' },
    });
    const outcome = await producer.runWorker({ now: () => new Date(), maxIterations: 1 });
    assert.equal(outcome.revisionsCommitted, 1, JSON.stringify(outcome));
    const [revision] = await store.listRevisions(obligation.reporting_obligation_id);
    assert.equal(revision.wireRevision.report_definition_sha256, installed.contract.reportDefinitionSha256);
  });

  test('direct installs require each package binding to name an authorized media buy', async () => {
    const request = redactedReportingSourceRequestV1();
    const offering = structuredClone(redactedReportingSourceOfferingV1);
    offering.applicability.constituentKinds.push('package_item');
    offering.dimensions.push({ name: 'package_id', support: 'exact' });
    const mediaBuy = request.coverage.constituents[0];
    const packageItem = {
      constituentId: 'direct-package-constituent',
      constituentKind: 'package_item',
      productId: mediaBuy.productId,
      packageId: 'direct-package',
      productBinding: {
        bindingKind: 'package_item_product',
        bindingId: 'direct-package-binding',
        bindingVersion: 1,
        bindingSha256: 'a'.repeat(64),
        owner: 'caller',
        productId: mediaBuy.productId,
        packageId: 'direct-package',
      },
    };
    const store = new MemoryLedgerStore();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], offering),
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const input = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: [...request.requestedDimensions, 'package_id'],
      constituents: [mediaBuy, packageItem],
      mediaBuyIds: [mediaBuy.mediaBuyId],
      sourceTimezone: 'UTC',
      schedule: {
        anchor: '2026-09-01T00:00:00.000Z',
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await assert.rejects(producer.installConfiguration(input), /package bindings/);
    await assert.rejects(
      producer.installConfiguration({
        ...input,
        packageBindings: [{ constituentId: packageItem.constituentId, mediaBuyId: 'other-media-buy' }],
      }),
      /package bindings/
    );
    assert.deepEqual(await store.listConfigurations(), []);
  });

  test('refuses custom source rows outside frozen package coverage before committing a revision', async () => {
    const request = redactedReportingSourceRequestV1();
    const offering = structuredClone(redactedReportingSourceOfferingV1);
    offering.applicability.constituentKinds.push('package_item');
    offering.dimensions.push({ name: 'package_id', support: 'exact' });
    const mediaBuy = request.coverage.constituents[0];
    const packageItem = {
      constituentId: 'bound-package-constituent',
      constituentKind: 'package_item',
      productId: mediaBuy.productId,
      packageId: 'bound-package',
      productBinding: {
        bindingKind: 'package_item_product',
        bindingId: 'bound-package-binding',
        bindingVersion: 1,
        bindingSha256: 'a'.repeat(64),
        owner: 'caller',
        productId: mediaBuy.productId,
        packageId: 'bound-package',
      },
    };
    const store = new MemoryLedgerStore();
    let stagedBytes;
    let reportedPackageId = 'unbound-package';
    let sourceExecutionFinished = false;
    const source = {
      capabilities: reportingSourceCapabilitiesV1([offering]),
      async execute(slice) {
        stagedBytes = Buffer.from(
          `${JSON.stringify({ media_buy_id: mediaBuy.mediaBuyId, package_id: reportedPackageId, impressions: 10, spend: '1.25' })}\n`
        );
        const object = {
          ordinal: 0,
          objectRef: 'custom-package-rows',
          objectGeneration: 'generation-1',
          mediaType: 'application/x-ndjson',
          compression: 'none',
          sha256: createHash('sha256').update(stagedBytes).digest('hex'),
          byteCount: stagedBytes.length,
          rowCount: 1,
        };
        const built = buildReportingSourceManifestV1({
          level: 'basic',
          request: slice,
          stagedCommitRef: 'custom-package-manifest',
          objects: [object],
          metricAvailability: slice.coverage.constituents.flatMap(constituent =>
            slice.requestedMetrics.map(metric => {
              const declaration = offering.metrics.find(item => item.name === metric);
              return {
                constituentId: constituent.constituentId,
                metric,
                semanticContractId: declaration.semanticContractId,
                semanticContractVersion: declaration.semanticContractVersion,
                semanticContractSha256: declaration.semanticContractSha256,
                status: 'present',
                dataThrough: slice.period.end,
              };
            })
          ),
          coverage: {
            status: 'full',
            constituents: slice.coverage.constituents.map(constituent => ({
              ...constituent,
              status: 'present',
              dataThrough: slice.period.end,
            })),
          },
          observedAt: slice.period.end,
          dataThrough: slice.period.end,
          finalityEvidence: { owner: 'adapter', basis: 'provisional_observation', observedAt: slice.period.end },
          acquiredAt: slice.period.end,
          explicitZero: false,
          eventTimeRange: { start: slice.period.start, end: slice.period.end },
          completeness: { terminal: true, rowsComplete: true, requestedGroupsComplete: true },
        });
        sourceExecutionFinished = true;
        return {
          ok: true,
          response: completedReportingSourceResponseV1({ request: slice, manifest: built.reference }),
          manifestBytes: built.manifestBytes,
        };
      },
      async read() {
        return stagedBytes;
      },
    };
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    await producer.installConfiguration({
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: [...request.requestedDimensions, 'package_id'],
      constituents: [mediaBuy, packageItem],
      mediaBuyIds: [mediaBuy.mediaBuyId],
      packageBindings: [{ constituentId: packageItem.constituentId, mediaBuyId: mediaBuy.mediaBuyId }],
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    const outcome = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 1 });
    assert.equal(sourceExecutionFinished, true);
    assert.equal(outcome.failed, 1);
    assert.equal(outcome.revisionsCommitted, 0);
    assert.deepEqual(await store.listRevisions(obligation.reporting_obligation_id), []);
    assert.ok(
      (await store.listIssues(obligation.reporting_obligation_id)).some(
        issue => issue.code === 'CONFIGURATION_REQUIRED'
      )
    );
    reportedPackageId = packageItem.packageId;
    const corrected = await producer.runWorker({ now: () => new Date(anchor + 86_431_000), maxIterations: 1 });
    assert.equal(corrected.revisionsCommitted, 1);
    assert.equal(
      (await store.listRevisions(obligation.reporting_obligation_id))[0].rows[0].package_id,
      packageItem.packageId
    );
  });

  test('refuses custom package rows when no packages are covered but still admits buy-level rows', async () => {
    const request = redactedReportingSourceRequestV1();
    const store = new MemoryLedgerStore();
    let statedPackageId = 'uncovered-package';
    let stagedBytes;
    const source = {
      capabilities: reportingSourceCapabilitiesV1([redactedReportingSourceOfferingV1]),
      async execute(slice) {
        const fixture = redactedReportingSourceResultV1('basic', slice);
        const row = {
          media_buy_id: slice.coverage.mediaBuyIds[0],
          ...(statedPackageId ? { package_id: statedPackageId } : {}),
          impressions: 10,
          spend: '1.25',
        };
        stagedBytes = Buffer.from(`${JSON.stringify(row)}\n`);
        const objects = fixture.manifest.objects.map(object => ({
          ...object,
          sha256: createHash('sha256').update(stagedBytes).digest('hex'),
          byteCount: stagedBytes.length,
        }));
        const built = buildReportingSourceManifestV1({
          level: 'basic',
          request: slice,
          stagedCommitRef: fixture.result.response.manifest.stagedCommitRef,
          objects,
          controlTotals: fixture.manifest.controlTotals,
          metricAvailability: fixture.manifest.metricAvailability,
          coverage: fixture.manifest.coverage,
          observedAt: fixture.manifest.period.observedAt,
          dataThrough: fixture.manifest.period.dataThrough,
          finalityEvidence: fixture.manifest.finality.evidence,
          acquiredAt: fixture.manifest.acquiredAt,
          explicitZero: fixture.manifest.explicitZero,
          eventTimeRange: fixture.manifest.eventTimeRange,
          completeness: fixture.manifest.completeness,
        });
        return {
          ok: true,
          response: completedReportingSourceResponseV1({ request: slice, manifest: built.reference }),
          manifestBytes: built.manifestBytes,
        };
      },
      async read() {
        return stagedBytes;
      },
    };
    const producer = createReportingProducer({
      store,
      source,
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    await producer.installConfiguration({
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    const rejected = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 1 });
    assert.equal(rejected.failed, 1);
    assert.deepEqual(await store.listRevisions(obligation.reporting_obligation_id), []);
    assert.ok(
      (await store.listIssues(obligation.reporting_obligation_id)).some(
        issue => issue.code === 'CONFIGURATION_REQUIRED'
      )
    );
    statedPackageId = undefined;
    const accepted = await producer.runWorker({ now: () => new Date(anchor + 86_431_000), maxIterations: 1 });
    assert.equal(accepted.revisionsCommitted, 1);
    assert.equal(
      Object.hasOwn((await store.listRevisions(obligation.reporting_obligation_id))[0].rows[0], 'package_id'),
      false
    );
  });

  test('projects all five reporting health states including zero-row satisfaction', () => {
    const obligation = healthObligation();
    assert.equal(projectReportingObligationHealthV1(obligation, [], '2026-09-02T00:30:00Z').health, 'waiting');
    assert.equal(projectReportingObligationHealthV1(obligation, [], '2026-09-02T01:30:00Z').health, 'delayed');
    assert.equal(projectReportingObligationHealthV1(obligation, [], '2026-09-02T02:30:00Z').health, 'action_required');
    const revision = { finality: 'snapshot', rows: [], binding: { rowCount: 0 } };
    assert.equal(
      projectReportingObligationHealthV1(obligation, [revision], '2026-09-02T01:30:00Z', false).health,
      'healthy'
    );
    assert.equal(
      projectReportingObligationHealthV1(obligation, [revision], '2026-09-02T01:30:00Z', true).health,
      'complete'
    );
    const incomplete = projectReportingObligationHealthV1(
      { ...obligation, coverage: { ...obligation.coverage, status: 'partial' } },
      [revision],
      '2026-09-02T01:30:00Z',
      true
    );
    assert.equal(incomplete.health, 'action_required');
    assert.equal(incomplete.productionStatus, 'published');
    assert.equal(incomplete.issues[0].code, 'REPORTING_COVERAGE_INCOMPLETE');
    assert.equal(aggregateReportingHealthV1([], { closed: true, coverageComplete: true }), 'complete');
    assert.equal(aggregateReportingHealthV1(['complete'], { closed: true, coverageComplete: true }), 'complete');
    const conflictingCoverage = aggregateReportingCoverageV1(
      [
        obligation.coverage,
        {
          ...obligation.coverage,
          status: 'none',
          fullyCoveredMediaBuyIds: [],
          unsupportedMediaBuyIds: obligation.coverage.mediaBuyIds,
        },
      ],
      obligation.coverage.evaluatedAt
    );
    assert.equal(conflictingCoverage.status, 'partial');
    assert.deepEqual(conflictingCoverage.partially_covered_media_buy_ids, obligation.coverage.mediaBuyIds);
    assert.deepEqual(conflictingCoverage.unsupported_media_buy_ids, []);
  });

  test('requires the obligation ending exactly at ledger_as_of', () => {
    const configuration = {
      configurationId: 'configuration-boundary',
      account: { account_id: 'account-boundary' },
      delivery_config_id: 'delivery-boundary',
      delivery_config_version: 1,
      report_definition_id: 'report-boundary',
      feedPurpose: 'analytics',
      mediaBuyIds: ['buy-boundary'],
      installedAt: '2026-09-01T00:00:00.000Z',
      schedule: { anchor: '2026-09-01T00:00:00.000Z', periodMilliseconds: 86_400_000 },
    };
    const query = {
      account_id: configuration.account.account_id,
      view: 'summary',
      period: { start: configuration.installedAt, end: '2026-09-02T00:00:00.000Z' },
    };
    assert.equal(
      evaluateReportingLedgerCoverageV1(query, [configuration], [], '2026-09-02T00:00:00.000Z').complete,
      false
    );
  });

  test('keeps lifecycle health stable and records finality when revision evidence changes during projection', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    const listTransitions = store.listTransitions.bind(store);
    let injected = false;
    store.listTransitions = async obligationId => {
      if (!injected) {
        injected = true;
        store.revisions.set('revision-race', {
          reporting_revision_id: 'revision-race',
          reporting_obligation_id: obligationId,
          finality: 'snapshot',
          rows: [],
          binding: { rowCount: 0 },
        });
        store.transitions.set('transition-complete', {
          transitionId: 'transition-complete',
          reporting_obligation_id: obligationId,
          previousHealth: 'waiting',
          health: 'complete',
          issueIds: [],
          occurredAt: '2026-09-02T01:15:00.000Z',
          notifiedAt: '2026-09-02T01:15:00.000Z',
        });
      }
      return listTransitions(obligationId);
    };
    const result = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
    });
    assert.deepEqual(
      [result.previousHealth, result.health, result.previousFinality, result.finality],
      ['complete', 'complete', 'none', 'snapshot'],
      'the CAS retry observes finality without regressing the concurrently committed health'
    );
    assert.equal((await listTransitions(obligation.reporting_obligation_id)).at(-1).health, 'complete');
  });

  test('honours a backdated cutoff on a store that has no clock of its own', async () => {
    const store = new MemoryLedgerStore();
    assert.equal(store.readLedgerInstant, undefined, 'sanity: this store has no authoritative clock');
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    // The caller is replaying a moment inside the recovery window while the
    // host clock has already passed the recovery deadline. Clamping the pin
    // against the host clock reconciled a moment the caller never asked
    // about, persisting `action_required` at 03:00 where the obligation was
    // `delayed` at 01:30. There is nothing to clamp against here: `now` is
    // precisely what a pinned cutoff overrides.
    const transition = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
      now: () => new Date('2026-09-02T03:00:00.000Z'),
    });
    assert.equal(transition.health, 'delayed');
    assert.equal(transition.occurredAt, '2026-09-02T01:30:00.000Z');
    assert.equal((await store.listTransitions(obligation.reporting_obligation_id)).at(-1).health, 'delayed');
  });

  test('reconciles at the instant the store resolved, not the one it was asked for', async () => {
    const store = new MemoryLedgerStore();
    assert.equal(store.readLedgerInstant, undefined, 'sanity: this store has no authoritative clock');
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    // A store that resolves its own cutoff at a precision the caller cannot
    // express. The contract says that resolved instant is what the projection
    // was computed at, so the transition and the watermark have to use it —
    // leaving the caller's value in place stamped a moment later than the
    // read and buried everything in between.
    const resolved = '2026-09-02T01:30:00.499900Z';
    store.getManagedLifecycleProjection = async () => ({
      binding: reportingManagedDeliveryBindingV1({
        configurationId: obligation.configurationId,
        account_id: obligation.account.account_id,
        delivery_config_id: obligation.delivery_config_id,
        delivery_config_version: obligation.delivery_config_version,
        destination_ref: 'destination-resolved-1',
        authorization_generation: 1,
        feed_purpose: 'analytics',
        method: 'file_transfer',
        verification_profile: 'canonical_digest',
        reconciliation_mode: 'delivery_only',
        resource_retention_days: 30,
        created_at: obligation.period.end,
      }),
      materializations: [],
      materializationHistory: [],
      consumers: [],
      obligatedConsumerIds: [],
      obligatedConsumerRosterComplete: true,
      resolvedLedgerAsOf: resolved,
    });
    const applied = [];
    const apply = store.applyLifecycleProjection.bind(store);
    store.applyLifecycleProjection = async input => {
      applied.push(input.ledgerAsOf);
      return apply(input);
    };
    const transition = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.500000Z',
    });
    assert.equal(transition.occurredAt, resolved);
    assert.deepEqual(applied, [resolved], 'the watermark is the instant the projection read at');
  });

  test('does not overwrite a concurrent terminal obligation update with a stale lifecycle projection', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    const apply = store.applyLifecycleProjection.bind(store);
    store.applyLifecycleProjection = async input => {
      const current = store.obligations.get(input.reporting_obligation_id);
      store.obligations.set(input.reporting_obligation_id, {
        ...current,
        state: 'terminal',
        attemptCount: current.attemptCount + 1,
      });
      return apply(input);
    };
    const result = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
    });
    assert.equal(result, null);
    assert.equal((await store.getObligation(obligation.reporting_obligation_id)).state, 'terminal');
    assert.deepEqual(await store.listTransitions(obligation.reporting_obligation_id), []);
  });

  test('records a finality-only transition with stable predecessor finality', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.revisions.set('revision-snapshot', {
      reporting_revision_id: 'revision-snapshot',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'snapshot',
      createdAt: '2026-09-02T01:15:00.000Z',
    });
    const first = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
    });
    assert.equal(first.previousFinality, 'none');
    assert.equal(first.finality, 'snapshot');
    store.revisions.set('revision-official', {
      reporting_revision_id: 'revision-official',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 2,
      finality: 'official',
      createdAt: '2026-09-02T01:45:00.000Z',
    });
    const second = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T02:00:00.000Z',
    });
    assert.equal(second.previousHealth, 'complete');
    assert.equal(second.health, 'complete');
    assert.equal(second.previousFinality, 'snapshot');
    assert.equal(second.finality, 'official');
  });

  test('does not claim a pre-v14 finality baseline it cannot commit, and fires no health subscriber', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.revisions.set('revision-snapshot-upgrade', {
      reporting_revision_id: 'revision-snapshot-upgrade',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'snapshot',
      createdAt: '2026-09-02T01:15:00.000Z',
    });
    store.transitions.set('transition-before-v14', {
      transitionId: 'transition-before-v14',
      reporting_obligation_id: obligation.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'complete',
      issueIds: [],
      occurredAt: '2026-09-02T01:30:00.000Z',
      notifiedAt: '2026-09-02T01:30:00.000Z',
    });
    store.revisions.set('revision-official-upgrade', {
      reporting_revision_id: 'revision-official-upgrade',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 2,
      finality: 'official',
      createdAt: '2026-09-02T01:45:00.000Z',
    });
    let notifications = 0;
    const transition = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T02:00:00.000Z',
      subscribers: [
        {
          subscriberId: 'upgrade-subscriber',
          account_id: obligation.account.account_id,
          notify: () => {
            notifications += 1;
          },
        },
      ],
    });
    // A store with no commit log cannot say the snapshot was already observed,
    // so it commits 'none' rather than guessing from payload timestamps.
    assert.equal(transition.previousFinality, 'none');
    assert.equal(transition.finality, 'official');
    assert.equal(transition.previousHealth, transition.health);
    assert.equal(transition.notifiedAt, '2026-09-02T02:00:00.000Z');
    assert.equal(notifications, 0);
  });

  test('derives a pre-v14 finality baseline once and reuses the committed value', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.transitions.set('transition-before-v14', {
      transitionId: 'transition-before-v14',
      reporting_obligation_id: obligation.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'delayed',
      issueIds: [],
      occurredAt: '2026-09-02T01:20:00.000Z',
      notifiedAt: '2026-09-02T01:20:00.000Z',
    });
    store.revisions.set('revision-baseline-official', {
      reporting_revision_id: 'revision-baseline-official',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'official',
      createdAt: '2026-09-02T01:45:00.000Z',
    });
    const transition = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T02:00:00.000Z',
    });
    assert.equal(transition.previousHealth, 'delayed');
    assert.equal(transition.health, 'complete');
    assert.equal(transition.previousFinality, 'none');
    assert.equal(transition.finality, 'official');
    assert.equal(store.finalityBaselineReconstructions, 1, 'the baseline is derived once, not once per reader');
    assert.equal(store.transitions.get('transition-before-v14').finality, 'none');
    assert.equal(
      await reconcileReportingStatusLifecycleV1({
        store,
        reporting_obligation_id: obligation.reporting_obligation_id,
        ledgerAsOf: '2026-09-02T02:15:00.000Z',
      }),
      null
    );
    assert.equal(store.finalityBaselineReconstructions, 1);
  });

  test('defers to the committed store baseline instead of recomputing it locally', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.revisions.set('revision-authority-snapshot', {
      reporting_revision_id: 'revision-authority-snapshot',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'snapshot',
      createdAt: '2026-09-02T01:15:00.000Z',
    });
    store.transitions.set('transition-before-v14', {
      transitionId: 'transition-before-v14',
      reporting_obligation_id: obligation.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'complete',
      issueIds: [],
      occurredAt: '2026-09-02T01:30:00.000Z',
      notifiedAt: '2026-09-02T01:30:00.000Z',
    });
    // The store reports a baseline no local view of the revisions could produce.
    // It must still decide, because two independent derivations are exactly what
    // a clock or ordering difference turns into a permanent CAS wedge.
    store.resolveTransitionFinalityBaseline = async () => 'official';
    const transition = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T02:00:00.000Z',
    });
    assert.equal(transition.previousFinality, 'official');
    assert.equal(transition.finality, 'snapshot');
    assert.equal(transition.previousHealth, transition.health);
  });

  test('does not emit a finality transition every tick for a store that cannot persist a baseline', async () => {
    // A pre-finality custom store neither implements the baseline port nor keeps
    // the optional finality fields. Resolving 'none' every tick would make every
    // reconciliation observe none -> official and append another finality-only
    // transition forever.
    const store = new MemoryLedgerStore();
    // A pre-finality store: no baseline resolver, and unknown fields are not
    // round-tripped through its storage.
    store.resolveTransitionFinalityBaseline = undefined;
    const stripFinality = ({ finality, previousFinality, ...rest }) => rest;
    const appendTransition = store.appendTransition.bind(store);
    store.appendTransition = value => appendTransition(stripFinality(value));
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.revisions.set('revision-compat-official', {
      reporting_revision_id: 'revision-compat-official',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'official',
      createdAt: '2026-09-02T01:15:00.000Z',
    });

    const first = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
    });
    assert.equal(first.previousHealth, 'waiting');
    assert.equal(first.health, 'complete', 'the health transition still fires');

    // Every later tick must be a no-op, not another finality-only transition.
    for (const ledgerAsOf of [
      '2026-09-02T01:45:00.000Z',
      '2026-09-02T02:00:00.000Z',
      '2026-09-02T02:15:00.000Z',
      '2026-09-02T02:30:00.000Z',
    ]) {
      assert.equal(
        await reconcileReportingStatusLifecycleV1({
          store,
          reporting_obligation_id: obligation.reporting_obligation_id,
          ledgerAsOf,
        }),
        null,
        `${ledgerAsOf}: no repeated finality-only transition`
      );
    }
    assert.equal(
      (await store.listTransitions(obligation.reporting_obligation_id)).length,
      1,
      'exactly one transition, and it is the health change'
    );
  });

  test('still records finality-only transitions for a store that persists the baseline', async () => {
    // The compatibility path must not weaken a store that does implement the
    // port: finality remains observable there.
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.revisions.set('revision-supported-official', {
      reporting_revision_id: 'revision-supported-official',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'official',
      createdAt: '2026-09-02T01:15:00.000Z',
    });
    store.transitions.set('transition-before-v14', {
      transitionId: 'transition-before-v14',
      reporting_obligation_id: obligation.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'complete',
      issueIds: [],
      occurredAt: '2026-09-02T01:20:00.000Z',
      notifiedAt: '2026-09-02T01:20:00.000Z',
    });
    const first = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
    });
    assert.equal(first.previousFinality, 'none');
    assert.equal(first.finality, 'official');
    assert.equal(
      await reconcileReportingStatusLifecycleV1({
        store,
        reporting_obligation_id: obligation.reporting_obligation_id,
        ledgerAsOf: '2026-09-02T01:45:00.000Z',
      }),
      null,
      'and it happens once'
    );
  });

  test('treats a legacy transition with no configured recipient as disposition complete', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    const transition = await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: '2026-09-02T01:30:00.000Z',
    });
    assert.equal(transition.notifiedAt, '2026-09-02T01:30:00.000Z');
    assert.deepEqual(await store.listPendingTransitions(), []);
  });

  test('fails closed when transactional notification activity is enabled before legacy pending work is drained', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.transitions.set('legacy-pending-transition', {
      transitionId: 'legacy-pending-transition',
      reporting_obligation_id: obligation.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'delayed',
      issueIds: [],
      occurredAt: '2026-09-02T01:15:00.000Z',
    });
    store.transactionalNotificationActivity = true;
    await assert.rejects(
      () =>
        reconcileReportingStatusLifecycleV1({
          store,
          reporting_obligation_id: obligation.reporting_obligation_id,
          ledgerAsOf: '2026-09-02T01:30:00.000Z',
        }),
      /Drain or explicitly resolve legacy pending reporting transitions/
    );
  });

  test('deadline sweeps back off legacy pending residue without starving a clean sibling account', async () => {
    const store = new MemoryLedgerStore();
    const residue = {
      ...healthObligation(),
      reporting_obligation_id: 'obligation-a-residue',
      configurationId: 'configuration-a-residue',
      account: { account_id: 'account-a-residue' },
    };
    const clean = {
      ...healthObligation(),
      reporting_obligation_id: 'obligation-b-clean',
      configurationId: 'configuration-b-clean',
      account: { account_id: 'account-b-clean' },
    };
    store.obligations.set(residue.reporting_obligation_id, residue);
    store.obligations.set(clean.reporting_obligation_id, clean);
    store.transitions.set('legacy-pending-transition', {
      transitionId: 'legacy-pending-transition',
      reporting_obligation_id: residue.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'delayed',
      issueIds: [],
      occurredAt: '2026-09-02T01:15:00.000Z',
    });
    store.transactionalNotificationActivity = true;
    const failures = [];
    store.recordLifecycleFailure = async input => void failures.push(input.reporting_obligation_id);

    assert.equal(
      await reconcileReportingStatusDeadlinesV1({
        store,
        ledgerAsOf: '2026-09-02T02:30:00.000Z',
      }),
      2
    );
    assert.deepEqual(failures, [residue.reporting_obligation_id], 'only the poisoned obligation is backed off');
    assert.equal((await store.listTransitions(residue.reporting_obligation_id)).length, 1);
    assert.equal((await store.listTransitions(clean.reporting_obligation_id)).at(-1).health, 'action_required');
  });

  test('deadline sweeps fail loud when transactional notification activity conflicts with legacy subscribers', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.transactionalNotificationActivity = true;
    const failures = [];
    store.recordLifecycleFailure = async input => void failures.push(input.reporting_obligation_id);
    let obligationReads = 0;
    const getObligation = store.getObligation.bind(store);
    store.getObligation = async id => {
      obligationReads += 1;
      return getObligation(id);
    };

    await assert.rejects(
      () =>
        reconcileReportingStatusDeadlinesV1({
          store,
          ledgerAsOf: '2026-09-02T01:30:00.000Z',
          subscribers: [{ account_id: obligation.account.account_id, notify: async () => {} }],
        }),
      /mutually exclusive/
    );
    assert.deepEqual(failures, [], 'a deployment invariant is not recorded as an isolated tenant failure');
    assert.equal(obligationReads, 0, 'the deployment-wide conflict fails before obligation work starts');
  });

  test('does not freeze a superseded generation until its straddling period closes', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const base = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await producer.installConfiguration({ ...base, delivery_config_version: request.delivery_config_version });
    await producer.installConfiguration({ ...base, delivery_config_version: request.delivery_config_version + 1 });
    const anchor = Date.parse(request.period.start);
    const generations = [...store.configurations.values()].sort(
      (left, right) => left.delivery_config_version - right.delivery_config_version
    );
    generations[0].installedAt = new Date(anchor).toISOString();
    generations[1].installedAt = new Date(anchor + 12 * 60 * 60 * 1_000).toISOString();
    assert.equal((await producer.planObligations(new Date(anchor + 12 * 60 * 60 * 1_000 + 1).toISOString())).length, 0);
    const planned = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    assert.equal(planned.length, 1);
    assert.equal(planned[0].configurationId, generations[0].configurationId);
  });

  test('does not resurrect an explicitly expired generation across a successor gap', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const input = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await producer.installConfiguration({ ...input, delivery_config_version: 1 });
    await producer.installConfiguration({ ...input, delivery_config_version: 2 });
    const anchor = Date.parse(request.period.start);
    const generations = [...store.configurations.values()].sort(
      (left, right) => left.delivery_config_version - right.delivery_config_version
    );
    generations[0].installedAt = new Date(anchor).toISOString();
    generations[0].supersededAt = new Date(anchor + 86_400_000).toISOString();
    generations[1].installedAt = new Date(anchor + 3 * 86_400_000).toISOString();
    const planned = await producer.planObligations(new Date(anchor + 4 * 86_400_000 + 1).toISOString());
    assert.deepEqual(
      planned.map(value => [value.delivery_config_version, value.periodOrdinal]),
      [
        [1, 0],
        [2, 3],
      ]
    );
    assert.deepEqual(
      relevantReportingLedgerConfigurations(
        generations,
        new Date(anchor + 2 * 86_400_000).toISOString(),
        new Date(anchor + 3 * 86_400_000).toISOString()
      ),
      []
    );
  });

  test('orders configuration generations deterministically when install timestamps tie', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const input = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await producer.installConfiguration({ ...input, delivery_config_version: 1 });
    await producer.installConfiguration({ ...input, delivery_config_version: 2 });
    const installedAt = request.period.start;
    for (const configuration of store.configurations.values()) configuration.installedAt = installedAt;
    const planned = await producer.planObligations(new Date(Date.parse(installedAt) + 86_400_000).toISOString());
    assert.deepEqual(
      planned.map(value => value.delivery_config_version),
      [2]
    );
    assert.equal(planned[0].scopeResolvedAt, planned[0].period.end);
    assert.equal(planned[0].coverage.evaluatedAt, planned[0].period.end);
  });

  test('rejects malformed configuration boundaries before persistence', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const valid = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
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
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    for (const [field, value] of [
      ['configurationId', 'caller-id'],
      ['installedAt', '2026-03-08T06:55:00.000Z'],
      ['semanticFingerprint', 'caller-fingerprint'],
      [
        'calendarRules',
        {
          canonicalTimezone: 'America/New_York',
          tzdbVersion: 'caller',
          icuVersion: 'caller',
          firstOwnedOrdinal: 0,
          firstOwnedBoundary: '2026-03-08T05:00:00.000Z',
        },
      ],
    ]) {
      await assert.rejects(
        () => producer.installConfiguration({ ...valid, [field]: value }),
        new RegExp(`must not supply derived field ${field}`)
      );
    }
    await assert.rejects(() =>
      producer.installConfiguration({ ...valid, schedule: { ...valid.schedule, anchor: 'bad' } })
    );
    await assert.rejects(() =>
      producer.installConfiguration({
        ...valid,
        supersededAt: new Date(Date.parse(valid.schedule.anchor) - 1).toISOString(),
      })
    );
    await assert.rejects(() => producer.installConfiguration({ ...valid, delivery_config_version: 0 }));
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...valid,
          schedule: { ...valid.schedule, periodMilliseconds: 1_000 },
        }),
      /outside its offering window bounds/
    );
    await assert.rejects(
      () => producer.installConfiguration({ ...valid, contract: { ...valid.contract, schemaVersion: 'other' } }),
      /contract does not match/
    );
    // RC3 core/reporting-delivery-config states this unconditionally: "feed_purpose
    // billing still requires required_finality official". A provisional snapshot
    // revision would otherwise be able to take a terminal accepted billing receipt.
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...valid,
          feedPurpose: 'billing',
          requiredFinality: 'snapshot',
          canonicalization: {
            id: 'billing-rows-v1',
            uri: 'https://schemas.fixture.example/canonicalization.json',
            sha256: 'c'.repeat(64),
            primaryKeys: valid.requestedDimensions.slice(0, 1),
          },
        }),
      /Billing reporting requires official ledger finality/
    );
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...valid,
          constituents: valid.constituents.map(value => ({ ...value, productId: 'unoffered-product' })),
        }),
      /product is outside/
    );
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...valid,
          constituents: valid.constituents.map(value => ({ ...value, constituentKind: 'package_item' })),
        }),
      /kind is outside/
    );
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...valid,
          sourceSettings: { ...valid.sourceSettings, attributionModel: 'unoffered-model' },
        }),
      /attribution model is outside/
    );

    const partialOffering = structuredClone(redactedReportingSourceOfferingV1);
    partialOffering.metrics[0].support = 'partial';
    partialOffering.dimensions[0].support = 'partial';
    const partialProducer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [partialOffering],
      contact: { name: 'Reporting operations' },
    });
    await assert.rejects(() => partialProducer.installConfiguration(valid), /Unsupported reporting metric/);
    await assert.rejects(
      () =>
        partialProducer.installConfiguration({
          ...valid,
          requestedMetrics: [],
        }),
      /Unsupported reporting dimension/
    );
    assert.equal(store.configurations.size, 0);
  });

  test('replays an immutable pre-rule billing generation instead of revalidating it', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const legacyBilling = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      // billing with snapshot finality: installable before the rule existed,
      // refused by installConfiguration today.
      feedPurpose: 'billing',
      requiredFinality: 'snapshot',
      canonicalization: {
        id: 'billing-rows-v1',
        uri: 'https://schemas.fixture.example/canonicalization.json',
        sha256: 'c'.repeat(64),
        primaryKeys: request.requestedDimensions.slice(0, 1),
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: new Date(Date.parse(request.period.start)).toISOString(),
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    // A fresh generation is still held to the current rule.
    await assert.rejects(
      () => producer.installConfiguration(legacyBilling),
      /Billing reporting requires official ledger finality/
    );
    // The row that predates the rule is immutable, so reinstalling it must
    // return the stored generation. Validating before resolving the replay
    // made an idempotent reinstall impossible and left no way to name it.
    await store.putConfiguration({
      ...legacyBilling,
      configurationId: 'configuration-legacy-billing',
      installedAt: legacyBilling.schedule.anchor,
      semanticFingerprint: `sha256:${sha(legacyBilling)}`,
    });
    const replayed = await producer.installConfiguration(legacyBilling);
    assert.equal(replayed.configurationId, 'configuration-legacy-billing');
    assert.equal(store.configurations.size, 1, 'no second generation is written');

    // The offering can also be withdrawn. A stored generation is immutable,
    // so reinstalling it must still return the stored row — resolving the
    // offering before reading the ledger made it throw "Unknown reporting
    // source offering" without ever looking.
    const withdrawn = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [],
      contact: { name: 'Reporting operations' },
    });
    const replayedWithoutOffering = await withdrawn.installConfiguration(legacyBilling);
    assert.equal(replayedWithoutOffering.configurationId, 'configuration-legacy-billing');
    // A genuinely new generation still needs a live offering.
    await assert.rejects(
      () => withdrawn.installConfiguration({ ...legacyBilling, delivery_config_version: 99 }),
      /Unknown reporting source offering/
    );
  });

  test('pauses persisted history for withdrawn offerings when the history budget is zero', async t => {
    const { store, producer, claims } = await withdrawnHistoryBudgetFixture(t);
    const before = await store.listObligations();
    assert.equal(before.length, 5);
    assert.ok(before.every(value => value.history));

    const result = await producer.runWorker({ maxIterations: 10, maxHistorySlicesPerSource: 0 });

    assert.equal(result.claimed, 0);
    assert.deepEqual(claims, [], 'a withdrawn offering must be excluded before it is leased');
    assert.deepEqual(await store.listObligations(), before);
  });

  test('caps withdrawn offering history claims and continues active offering work', async t => {
    const { store, producer, claims, activeOffering } = await withdrawnHistoryBudgetFixture(t);

    const result = await producer.runWorker({ maxIterations: 10, maxHistorySlicesPerSource: 1 });

    assert.deepEqual(claims, [redactedReportingSourceOfferingV1.offeringId, activeOffering.offeringId]);
    assert.equal(result.claimed, 2);
    assert.equal(result.failed, 1, 'the withdrawn source failure stays isolated to its one budgeted attempt');
    assert.equal(result.revisionsCommitted, 1, 'active offering history still publishes after the withdrawn source');
    const withdrawn = (await store.listObligations()).filter(
      value => value.offeringId === redactedReportingSourceOfferingV1.offeringId
    );
    assert.equal(withdrawn.filter(value => value.attemptCount > 0).length, 1);
    assert.equal(withdrawn.filter(value => value.attemptCount === 0).length, 3);
  });

  test('replays a configuration fingerprinted before instant normalization', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const input = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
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
      schedule: {
        anchor: request.period.start.replace('.000Z', 'Z'),
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    const legacy = {
      ...structuredClone(input),
      configurationId: 'fixture-pre-normalization-configuration',
      installedAt: request.period.start,
      semanticFingerprint: `sha256:${createHash('sha256').update(canonicalJsonV1(input)).digest('hex')}`,
    };
    store.configurations.set(legacy.configurationId, legacy);
    assert.deepEqual(await producer.installConfiguration(input), legacy);
  });

  test('does not expose obligations before their half-open period closes', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.ledgerAsOf = new Date(Date.parse(obligation.period.end) - 1).toISOString();
    const snapshot = await store.createSnapshot({ account_id: obligation.account.account_id, view: 'periods' });
    assert.equal(snapshot.obligations.length, 0);
  });

  test('bounds concurrent snapshot creation per account', async () => {
    const store = new MemoryLedgerStore();
    const createSnapshot = store.createSnapshot.bind(store);
    let entered = 0;
    let release;
    const gate = new Promise(resolve => {
      release = resolve;
    });
    store.createSnapshot = async query => {
      entered += 1;
      await gate;
      return createSnapshot(query);
    };
    const handler = createReportingStatusHandler(store);
    const request = { account: { account_id: 'account-capacity' }, view: 'summary' };
    const context = { account: { account_id: 'account-capacity' } };
    const calls = Array.from({ length: 17 }, () => handler(request, context));
    while (entered < 16) await new Promise(resolve => setImmediate(resolve));
    assert.equal((await calls[16]).failure_kind, 'operational');
    release();
    await Promise.all(calls.slice(0, 16));
  });

  test('unreadable published revisions degrade health until the issue retires', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.ledgerAsOf = obligation.recoveryDeadlineAt;
    store.revisions.set('revision-unreadable-1', {
      reporting_revision_id: 'revision-unreadable-1',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'official',
      createdAt: obligation.expectedAt,
    });
    const handler = createReportingStatusHandler(store);
    const read = view => handler({ account: obligation.account, view }, { account: obligation.account });
    assert.equal((await read('summary')).health, 'complete');
    const issue = {
      issueId: 'revision_unreadable_1',
      reporting_obligation_id: obligation.reporting_obligation_id,
      reporting_revision_id: 'revision-unreadable-1',
      code: 'REVISION_UNREADABLE',
      responsibleParty: 'seller',
      openedAt: obligation.expectedAt,
      observedAt: obligation.expectedAt,
    };
    for (const [severity, recommendedAction] of [
      ['delayed', 'wait_for_retry'],
      ['action_required', 'contact_seller'],
    ]) {
      await store.putIssue({ ...issue, severity, recommendedAction });
      for (const view of ['summary', 'periods']) {
        const result = await read(view);
        const projection = view === 'summary' ? result : result.periods[0];
        assert.equal(projection.health, severity);
        const unreadable = projection.issues.find(value => value.code === 'REVISION_UNREADABLE');
        assert.ok(unreadable);
        assert.equal(unreadable.responsible_party, 'seller');
        assert.equal(unreadable.reporting_obligation_id, obligation.reporting_obligation_id);
        assert.equal(unreadable.reporting_revision_id, 'revision-unreadable-1');
      }
    }
    for (const issueState of ['resolved', 'waived']) {
      await store.putIssue({ ...issue, severity: 'action_required', recommendedAction: 'contact_seller', issueState });
      assert.equal((await read('summary')).health, 'complete');
      assert.equal((await read('summary')).issues.length, 0);
    }
  });

  test('invalid owned unreadable revisions fail safely without exposing issue data', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.ledgerAsOf = obligation.recoveryDeadlineAt;
    store.revisions.set('revision-unreadable-1', {
      reporting_revision_id: 'revision-unreadable-1',
      reporting_obligation_id: obligation.reporting_obligation_id,
      revisionNumber: 1,
      finality: 'official',
      createdAt: obligation.expectedAt,
    });
    store.revisions.set('other-tenant-revision', {
      reporting_revision_id: 'other-tenant-revision',
      reporting_obligation_id: 'other-tenant-obligation',
      revisionNumber: 1,
      finality: 'official',
      createdAt: obligation.expectedAt,
    });
    const issue = {
      issueId: 'revision_unreadable_1',
      reporting_obligation_id: obligation.reporting_obligation_id,
      reporting_revision_id: 'revision-unreadable-1',
      code: 'REVISION_UNREADABLE',
      severity: 'action_required',
      responsibleParty: 'seller',
      recommendedAction: 'contact_seller',
      openedAt: obligation.expectedAt,
      observedAt: obligation.expectedAt,
    };
    const handler = createReportingStatusHandler(store);
    for (const change of [
      { reporting_revision_id: undefined },
      { reporting_revision_id: 'other-tenant-revision' },
      { reporting_revision_id: 'https://seller.example/revision' },
      { responsibleParty: 'buyer' },
      { recommendedAction: 'wait_for_retry' },
    ]) {
      await store.putIssue({ ...issue, ...change });
      for (const view of ['summary', 'periods']) {
        const result = await handler({ account: obligation.account, view }, { account: obligation.account });
        assert.equal(result.status, 'failed');
        assert.equal(result.failure_kind, 'operational');
        assert.equal(result.health, undefined);
        assert.equal(result.issues, undefined);
        assert.equal(result.periods, undefined);
        assert.equal(JSON.stringify(result).includes('other-tenant-revision'), false);
        assert.equal(JSON.stringify(result).includes('seller.example'), false);
      }
    }
    await store.putIssue({ ...issue, reporting_obligation_id: 'scope' });
    const scopeResult = await handler(
      { account: obligation.account, view: 'summary' },
      { account: obligation.account }
    );
    assert.equal(scopeResult.health, 'complete');
    assert.equal(scopeResult.issues.length, 0);
  });

  test('unreadable support preserves existing persisted issue health', async () => {
    const store = new MemoryLedgerStore();
    const obligation = healthObligation();
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.ledgerAsOf = obligation.expectedAt;
    await store.putIssue({
      issueId: 'existing_issue',
      reporting_obligation_id: obligation.reporting_obligation_id,
      code: 'ACCESS_REQUIRED',
      severity: 'action_required',
      responsibleParty: 'seller',
      recommendedAction: 'repair_access',
      openedAt: obligation.expectedAt,
      observedAt: obligation.expectedAt,
    });
    const result = await createReportingStatusHandler(store)(
      { account: obligation.account, view: 'summary' },
      { account: obligation.account }
    );
    assert.equal(result.health, 'delayed');
    assert.ok(result.issues.some(issue => issue.code === 'ACCESS_REQUIRED'));
  });

  test('advances terminal failures when their recovery deadline elapses', async () => {
    const store = new MemoryLedgerStore();
    const obligation = { ...healthObligation(), state: 'terminal' };
    store.obligations.set(obligation.reporting_obligation_id, obligation);
    store.transitions.set('rst_fixture_delayed', {
      transitionId: 'rst_fixture_delayed',
      reporting_obligation_id: obligation.reporting_obligation_id,
      previousHealth: 'waiting',
      health: 'delayed',
      issueIds: [],
      occurredAt: obligation.expectedAt,
      notifiedAt: obligation.expectedAt,
    });
    assert.equal(
      await reconcileReportingStatusDeadlinesV1({
        store,
        ledgerAsOf: new Date(Date.parse(obligation.recoveryDeadlineAt) + 1).toISOString(),
      }),
      1
    );
    assert.equal((await store.listTransitions(obligation.reporting_obligation_id)).at(-1).health, 'action_required');
    await reconcileReportingStatusLifecycleV1({
      store,
      reporting_obligation_id: obligation.reporting_obligation_id,
      ledgerAsOf: new Date(Date.parse(obligation.recoveryDeadlineAt) - 1).toISOString(),
    });
    assert.equal((await store.listIssues(obligation.reporting_obligation_id)).at(-1).severity, 'action_required');
  });

  test('projects rc.4 summary expectations without leaking them into complete periods', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const source = createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1);
    const producer = createReportingProducer({
      store,
      source,
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    const configurationInput = {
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 3_600_000,
        recoveryWindowMilliseconds: 3_600_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await producer.installConfiguration(configurationInput);
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    store.ledgerAsOf = new Date(anchor + 12 * 3_600_000).toISOString();

    const handler = createReportingStatusHandler(store);
    const context = { account: { account_id: request.account.account_id } };
    const completeSummary = await handler({ account: request.account, view: 'summary' }, context);
    assert.equal(completeSummary.health, 'complete');
    assert.equal(
      completeSummary.next_expected_at,
      new Date(anchor + 86_400_000).toISOString(),
      'a complete rc.4 summary forecasts the nearest future period start'
    );
    assert.equal(validateResponse('get_reporting_status', completeSummary, '3.2.1').valid, true);

    const openSummary = await handler(
      {
        account: request.account,
        view: 'summary',
        period: {
          start: new Date(anchor).toISOString(),
          end: new Date(anchor + 3 * 86_400_000).toISOString(),
        },
      },
      context
    );
    assert.equal(openSummary.health, 'waiting');
    assert.equal(
      openSummary.next_expected_at,
      new Date(anchor + 86_400_000 + 3_600_000).toISOString(),
      'an open rc.4 summary retains the next obligation due time'
    );
    assert.equal(validateResponse('get_reporting_status', openSummary, '3.2.1').valid, true);

    const completePeriods = await handler({ account: request.account, view: 'periods' }, context);
    assert.equal('next_expected_at' in completePeriods, false);
    assert.equal(validateResponse('get_reporting_status', completePeriods, '3.2.1').valid, true);

    await producer.installConfiguration({
      ...configurationInput,
      delivery_config_version: configurationInput.delivery_config_version + 1,
      schedule: { ...configurationInput.schedule, anchor: store.ledgerAsOf },
    });
    const generations = [...store.configurations.values()].sort(
      (left, right) => left.delivery_config_version - right.delivery_config_version
    );
    generations[1].installedAt = new Date(anchor + 6 * 3_600_000).toISOString();
    const boundarySummary = await handler({ account: request.account, view: 'summary' }, context);
    assert.equal(boundarySummary.health, 'complete');
    assert.equal(boundarySummary.scope.delivery_config_generations.length, 2);
    assert.equal(
      boundarySummary.next_expected_at,
      new Date(anchor + 36 * 3_600_000).toISOString(),
      'forecast is strictly after ledger_as_of and comes from the active successor generation'
    );
    assert.equal(validateResponse('get_reporting_status', boundarySummary, '3.2.1').valid, true);
  });

  test('keeps official obligation due time on delivery_sla rather than a private finality cutoff', async () => {
    const store = new MemoryLedgerStore();
    const { cadence, ...offeringBase } = redactedReportingSourceOfferingV1;
    const offering = {
      ...offeringBase,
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
    const request = redactedReportingSourceRequestV1();
    const anchor = Date.parse(request.period.start);
    const producer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(() => [], offering),
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    await producer.installConfiguration({
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'billing',
      requiredFinality: 'official',
      finalityPolicy: {
        policyId: 'fixture-source-final-v1',
        basis: 'source_final',
        sourceSignal: 'get_media_buy_delivery.is_final',
      },
      canonicalization: {
        id: 'fixture-jcs-v1',
        uri: request.contract.schemaUri,
        sha256: request.contract.schemaSha256,
        primaryKeys: ['media_buy_id'],
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 3_600_000,
        officialAfterMilliseconds: 21_600_000,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();

    store.ledgerAsOf = new Date(anchor + 12 * 3_600_000).toISOString();
    const openSummary = await createReportingStatusHandler(store)(
      {
        account: request.account,
        view: 'summary',
        period: {
          start: new Date(anchor).toISOString(),
          end: new Date(anchor + 2 * 86_400_000).toISOString(),
        },
      },
      { account: { account_id: request.account.account_id } }
    );
    assert.equal(openSummary.health, 'waiting');
    assert.equal(
      openSummary.next_expected_at,
      new Date(anchor + 86_400_000 + 3_600_000).toISOString(),
      'an open official summary forecasts the protocol delivery-SLA due time'
    );

    const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    assert.equal(
      obligation.expectedAt,
      new Date(anchor + 86_400_000 + 3_600_000).toISOString(),
      'rc.4 expected_at is period.end plus delivery_sla for official generations too'
    );
  });

  test('plans, leases, executes, commits, and serves a reporting revision', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    let completeNotificationAttempts = 0;
    const source = createInlineReportingSourceExecutor(
      () => [
        { media_buy_id: 'fixture-media-buy', impressions: 3, spend: '1.2500' },
        { media_buy_id: 'fixture-media-buy', impressions: 0, spend: 0 },
      ],
      redactedReportingSourceOfferingV1
    );
    const producer = createReportingProducer({
      store,
      source,
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
      subscribers: [
        {
          subscriberId: 'subscriber-fixture',
          account_id: request.account.account_id,
          notify(transition) {
            if (transition.health !== 'complete') return;
            completeNotificationAttempts += 1;
            if (completeNotificationAttempts === 1) throw new Error('Fixture transient notification failure');
          },
        },
      ],
    });
    const anchor = Date.parse(request.period.start);
    await producer.installConfiguration({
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
        restatementMilliseconds: [2 * 86_400_000],
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    // The install clock is later than the fixture period; move the immutable
    // test generation to a controlled period without changing its semantics.
    const config = [...store.configurations.values()][0];
    config.installedAt = new Date(anchor).toISOString();
    const planned = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    assert.equal(planned.length, 1);
    assert.equal(planned[0].scopeResolvedAt, planned[0].period.end);
    assert.equal(
      (await producer.planObligations(new Date(anchor + 86_400_000 + 60_000).toISOString())).length,
      0,
      'the newly opened period must not be frozen before its end'
    );
    const originalExecute = source.execute.bind(source);
    const callerAbort = new AbortController();
    source.execute = async () => {
      callerAbort.abort();
      return {
        ok: false,
        error: {
          contractVersion: '1.0',
          code: 'CANCELLED',
          retry: 'cancelled',
          scope: 'slice',
          safeMessage: 'Fixture caller cancelled',
        },
      };
    };
    await assert.rejects(
      () =>
        producer.runWorker({
          signal: callerAbort.signal,
          now: () => new Date(anchor + 86_400_001),
          maxIterations: 1,
        }),
      /abort/i
    );
    assert.equal(store.obligations.get(planned[0].reporting_obligation_id).state, 'pending');
    assert.equal(store.obligations.get(planned[0].reporting_obligation_id).attemptCount, 0);
    source.execute = async () => new Promise(() => {});
    const nonSettling = await producer.runWorker({
      now: () => new Date(anchor + 86_400_001),
      maxIterations: 1,
      retryDelayMilliseconds: 10,
      executionDeadlineMilliseconds: 5,
      settlementGraceMilliseconds: 5,
    });
    assert.equal(nonSettling.failed, 1);
    assert.equal(store.leases.size, 0, 'a non-settling adapter must not pin the worker lease forever');
    let deadlineObserved = false;
    source.execute = async (_request, { signal }) =>
      new Promise(resolve => {
        signal.addEventListener(
          'abort',
          () => {
            deadlineObserved = true;
            resolve({
              ok: false,
              error: {
                contractVersion: '1.0',
                code: 'CANCELLED',
                retry: 'cancelled',
                scope: 'slice',
                safeMessage: 'Fixture deadline elapsed',
              },
            });
          },
          { once: true }
        );
      });
    const keepEventLoopAlive = setTimeout(() => {}, 1_000);
    const timedOut = await producer
      .runWorker({
        now: () => new Date(anchor + 86_400_100),
        maxIterations: 1,
        retryDelayMilliseconds: 10,
        executionDeadlineMilliseconds: 5,
      })
      .finally(() => clearTimeout(keepEventLoopAlive));
    assert.equal(timedOut.failed, 1);
    assert.equal(deadlineObserved, true);
    source.execute = originalExecute;
    const outcome = await producer.runWorker({
      now: () => new Date(anchor + 86_400_000 + 60_000),
      maxIterations: 2,
    });
    assert.equal(outcome.revisionsCommitted, 1);
    const revisions = await store.listRevisions(planned[0].reporting_obligation_id);
    assert.equal(revisions[0].binding.rowCount, 2);
    assert.equal(revisions[0].rows[0].impressions, 3);
    assert.equal(revisions[0].wireRevision.control_totals.find(value => value.name === 'spend').value, '1.25');
    assert.equal(revisions[0].wireRevision.control_totals.find(value => value.name === 'spend').unit, 'USD');
    assert.equal(revisions[0].wireRevision.control_totals.find(value => value.name === 'impressions').unit, undefined);
    const legacyContent = canonicalJsonV1({
      reporting_revision_id: revisions[0].reporting_revision_id,
      row_count: revisions[0].rows.length,
      control_totals: [
        { name: 'impressions', value: '3', value_type: 'integer' },
        { name: 'spend', value: '1.25', value_type: 'decimal', unit: 'USD' },
      ],
      reporting_rows: revisions[0].rows,
    });
    const legacyDigest = createHash('sha256').update(legacyContent).digest('hex');
    assert.equal(revisions[0].binding.sha256, legacyDigest);
    assert.equal(completeNotificationAttempts, 2);
    assert.equal((await store.listPendingTransitions()).length, 0);

    store.transitions.clear();
    const replayObligation = store.obligations.get(planned[0].reporting_obligation_id);
    replayObligation.state = 'pending';
    replayObligation.nextAttemptAt = new Date(anchor + 86_400_000).toISOString();
    await producer.runWorker({ now: () => new Date(anchor + 86_400_000 + 120_000), maxIterations: 1 });
    assert.equal((await store.listRevisions(planned[0].reporting_obligation_id))[0].binding.sha256, legacyDigest);
    assert.equal(
      (await store.listTransitions(planned[0].reporting_obligation_id)).at(-1).health,
      'complete',
      'recovery after an already-committed revision must reconcile lifecycle state'
    );

    store.ledgerAsOf = new Date(anchor + 86_400_000 + 120_000).toISOString();
    const handler = createReportingStatusHandler(store);
    const context = { account: { account_id: request.account.account_id } };
    const periods = await handler(
      { account: request.account, view: 'periods', pagination: { max_results: 100 } },
      context
    );
    assert.equal(periods.view, 'periods');
    assert.equal(periods.periods.length, 1);
    assert.equal(periods.periods[0].adjustment_count, 0);
    assert.equal(periods.revisions.length, 1);
    const parsedPeriods = GetReportingStatusResponseSchema.safeParse(periods);
    assert.equal(
      parsedPeriods.success,
      true,
      parsedPeriods.success ? undefined : JSON.stringify(parsedPeriods.error.issues)
    );
    const validatedPeriods = validateResponse('get_reporting_status', periods, '3.2.1');
    if (!validatedPeriods.valid) throw new Error(JSON.stringify(validatedPeriods));
    const firstPage = await handler(
      { account: request.account, view: 'periods', pagination: { max_results: 1 } },
      context
    );
    assert.equal(firstPage.periods.length, 1);
    assert.equal(firstPage.revisions.length, 0);
    assert.equal(firstPage.pagination.has_more, true);
    const secondPage = await handler(
      {
        account: request.account,
        view: 'periods',
        pagination: { max_results: 1, cursor: firstPage.pagination.cursor },
      },
      context
    );
    assert.equal(secondPage.periods.length, 0);
    assert.equal(secondPage.revisions.length, 1);
    assert.equal(secondPage.pagination.total_count, 2);
    assert.equal(validateResponse('get_reporting_status', secondPage, '3.2.1').valid, true);
    const exact = await handler(
      {
        account: request.account,
        view: 'revision',
        reporting_revision_id: revisions[0].reporting_revision_id,
      },
      context
    );
    assert.equal(exact.revision.reporting_revision_id, revisions[0].reporting_revision_id);
    assert.deepEqual(exact.reporting_rows, revisions[0].rows);
    assert.equal(exact.reporting_revision_binding.revision_content_sha256, revisions[0].binding.sha256);
    const parsedExact = GetReportingStatusResponseSchema.safeParse(exact);
    assert.equal(parsedExact.success, true, parsedExact.success ? undefined : JSON.stringify(parsedExact.error.issues));
    assert.equal(validateResponse('get_reporting_status', exact, '3.2.1').valid, true);
    // Revisions above the inline cap omit rows from the status view; their
    // rows stay pageable through the exact delivery read.
    const oversizedStore = Object.create(store);
    oversizedStore.getRevisionMetadata = async (...args) => {
      const metadata = await store.getRevisionMetadata(...args);
      return (
        metadata && {
          ...metadata,
          binding: { ...metadata.binding, rowCount: REPORTING_STATUS_REVISION_VIEW_MAX_ROWS + 1 },
        }
      );
    };
    const oversizedExact = await createReportingStatusHandler(oversizedStore)(
      { account: request.account, view: 'revision', reporting_revision_id: revisions[0].reporting_revision_id },
      context
    );
    assert.equal(oversizedExact.revision.reporting_revision_id, revisions[0].reporting_revision_id);
    assert.equal('reporting_rows' in oversizedExact, false);
    assert.equal(validateResponse('get_reporting_status', oversizedExact, '3.2.1').valid, true);
    const deliveryHandler = createReportingDeliveryHandler(store);
    const delivery = await deliveryHandler(
      {
        account: request.account,
        reporting_revision_id: revisions[0].reporting_revision_id,
        pagination: { max_results: 1 },
      },
      context
    );
    assert.deepEqual(delivery.reporting_rows, revisions[0].rows.slice(0, 1));
    assert.equal(delivery.pagination.has_more, true);
    const remainingDelivery = await deliveryHandler(
      {
        account: request.account,
        reporting_revision_id: revisions[0].reporting_revision_id,
        pagination: { max_results: 1, cursor: delivery.pagination.cursor },
      },
      context
    );
    assert.deepEqual(remainingDelivery.reporting_rows, revisions[0].rows.slice(1));
    assert.equal(remainingDelivery.pagination.has_more, false);
    // Every exact-read miss is the same nondisclosing REFERENCE_NOT_FOUND on
    // reporting_revision_id: unknown revision, another account's revision and
    // an unusable cursor are indistinguishable, and none is transient.
    const isRevisionNotFound = error => {
      assert.ok(
        error instanceof AdcpError,
        'must be an AdcpError so createAdcpServer does not project it as transient'
      );
      assert.equal(error.code, 'REFERENCE_NOT_FOUND');
      assert.equal(error.field, 'reporting_revision_id');
      assert.notEqual(error.recovery, 'transient');
      assert.equal(error.message, 'Reporting revision is unavailable');
      return true;
    };
    const revisionId = revisions[0].reporting_revision_id;
    const deliver = (body, ctx = context) => deliveryHandler({ account: request.account, ...body }, ctx);
    const forgedCursor = value => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    await assert.rejects(() => deliver({ reporting_revision_id: 'rrev_unknown' }), isRevisionNotFound);
    await assert.rejects(
      () => deliver({ reporting_revision_id: revisionId }, { account: { account_id: 'another-account' } }),
      isRevisionNotFound
    );
    for (const cursor of [
      'invalid-cursor',
      forgedCursor({ revisionId: 'rrev_other', offset: 1 }),
      forgedCursor({ revisionId, offset: -1 }),
      forgedCursor({ revisionId, offset: 1.5 }),
      forgedCursor({ revisionId, offset: revisions[0].binding.rowCount }),
      forgedCursor({ revisionId }),
    ]) {
      await assert.rejects(
        () => deliver({ reporting_revision_id: revisionId, pagination: { cursor } }),
        isRevisionNotFound,
        `cursor ${cursor}`
      );
    }
    await assert.rejects(
      () => deliver({}),
      error =>
        error instanceof AdcpError && error.code === 'VALIDATION_ERROR' && error.field === 'reporting_revision_id'
    );
    // Rows that expired read like an unknown revision; any other row-store
    // failure on a retained revision is an integrity failure, never not-found.
    const rowStoreFailing = code => {
      const failing = Object.create(store);
      failing.readRevisionRows = async () => {
        throw new ReportingRowStoreError(code, 'fixture');
      };
      return createReportingDeliveryHandler(failing);
    };
    await assert.rejects(
      () => rowStoreFailing('ROWS_EXPIRED')({ account: request.account, reporting_revision_id: revisionId }, context),
      isRevisionNotFound
    );
    for (const code of ['ROWS_INTEGRITY_FAILED', 'ROWS_UNAVAILABLE']) {
      await assert.rejects(
        () => rowStoreFailing(code)({ account: request.account, reporting_revision_id: revisionId }, context),
        error => error instanceof AdcpError && error.code === 'SERVICE_UNAVAILABLE'
      );
    }
    const mismatched = Object.create(store);
    mismatched.readRevisionRows = async input => {
      const revision = await store.getRevision(input.reporting_revision_id, input.account_id);
      return { rows: revision.rows.slice(input.offset, input.offset + input.limit), total: revision.rows.length + 1 };
    };
    await assert.rejects(
      () =>
        createReportingDeliveryHandler(mismatched)(
          { account: request.account, reporting_revision_id: revisionId },
          context
        ),
      error => error instanceof AdcpError && error.code === 'SERVICE_UNAVAILABLE'
    );
    // Through createAdcpServer the miss reaches the buyer as the terminal
    // not-found envelope, not SERVICE_UNAVAILABLE with transient recovery.
    const server = createAdcpServer({
      name: 'reporting-not-found',
      version: '1.0.0',
      mediaBuy: { getMediaBuyDelivery: deliveryHandler },
      stateStore: new InMemoryStateStore(),
      resolveAccount: async () => ({ id: request.account.account_id }),
      validation: { requests: 'off', responses: 'off' },
    });
    const wire = await server.dispatchTestRequest({
      method: 'tools/call',
      params: {
        name: 'get_media_buy_delivery',
        arguments: { account: request.account, reporting_revision_id: 'rrev_unknown' },
      },
    });
    assert.equal(wire.isError, true);
    assert.equal(wire.structuredContent.adcp_error.code, 'REFERENCE_NOT_FOUND');
    assert.equal(wire.structuredContent.adcp_error.field, 'reporting_revision_id');
    assert.notEqual(wire.structuredContent.adcp_error.recovery, 'transient');
    assert.equal(delivery.reporting_revision_binding.content_sha256, revisions[0].binding.sha256);
    const validatedDelivery = validateResponse('get_media_buy_delivery', delivery, '3.2.1');
    if (!validatedDelivery.valid) throw new Error(JSON.stringify(validatedDelivery));
    const missing = await handler(
      { account: request.account, view: 'revision', reporting_revision_id: 'rrev_missing' },
      context
    );
    assert.equal(missing.failure_kind, 'lookup_unavailable');
    assert.equal(validateResponse('get_reporting_status', missing, '3.2.1').valid, true);
    const summary = await handler({ account: request.account, view: 'summary' }, context);
    const parsedSummary = GetReportingStatusResponseSchema.safeParse(summary);
    assert.equal(
      parsedSummary.success,
      true,
      parsedSummary.success ? undefined : JSON.stringify(parsedSummary.error.issues)
    );
    const unknownMediaBuy = await handler(
      { account: request.account, view: 'summary', media_buy_ids: ['fixture-media-buy-unknown'] },
      context
    );
    assert.equal(unknownMediaBuy.failure_kind, 'lookup_unavailable');
    assert.equal(validateResponse('get_reporting_status', summary, '3.2.1').valid, true);
    const filteredSummary = await handler({ account: request.account, view: 'summary', health: ['delayed'] }, context);
    assert.equal(filteredSummary.obligation_counts.total, 1, 'health is a periods-only filter');
    assert.equal(filteredSummary.health, summary.health);
    const officialOnly = await handler({ account: request.account, view: 'periods', finality: ['official'] }, context);
    assert.equal(officialOnly.periods[0].health, 'complete', 'display finality must not change obligation health');
    assert.equal(officialOnly.revisions.length, 0);
    assert.equal(officialOnly.pagination.has_more, false, 'filtered revisions must not create empty pages');
    assert.equal(officialOnly.pagination.total_count, 1);
    assert.equal(validateResponse('get_reporting_status', officialOnly, '3.2.1').valid, true);
    const completeOnly = await handler({ account: request.account, view: 'periods', health: ['complete'] }, context);
    assert.equal(completeOnly.periods.length, 1);
    const unknownConfiguration = await handler(
      { account: request.account, view: 'summary', delivery_config_ids: ['missing-configuration'] },
      context
    );
    assert.equal(unknownConfiguration.failure_kind, 'lookup_unavailable');
    assert.equal(validateResponse('get_reporting_status', unknownConfiguration, '3.2.1').valid, true);
    const malformedCursor = await handler(
      { account: request.account, view: 'periods', pagination: { cursor: 'not-json' } },
      context
    );
    assert.equal(malformedCursor.failure_kind, 'lookup_unavailable');
    assert.equal(validateResponse('get_reporting_status', malformedCursor, '3.2.1').valid, true);
    const restatement = await producer.runWorker({ now: () => new Date(anchor + 3 * 86_400_000), maxIterations: 1 });
    assert.equal(restatement.failed, 0);
    assert.equal(restatement.claimed, 1);
    assert.equal(restatement.revisionsCommitted, 0);
    assert.equal((await store.listRevisions(planned[0].reporting_obligation_id)).length, 1);
  });

  const residual = (spend, impressions = 0) => [{ media_buy_id: 'fixture-media-buy', impressions, spend }];
  for (const { name, reads, commits } of [
    {
      name: 'records an unchanged day-nine check once',
      reads: [residual('1.65', 135), residual('1.65', 135)],
      commits: [1, 0],
    },
    { name: 'publishes the first empty day only', reads: [[], []], commits: [1, 0] },
    {
      name: 'publishes a negative residual after a late movement',
      reads: [residual('1.65', 135), residual('-0.003048')],
      commits: [1, 1],
    },
    {
      name: 'publishes a spend-only correction with zero impressions',
      reads: [residual('0.00'), residual('0.0489792')],
      commits: [1, 1],
    },
    {
      name: 'compares against the latest content after an unchanged read and a restart',
      reads: [residual('0.01'), residual('0.01'), residual('-0.01'), residual('-0.01'), residual('0.01')],
      commits: [1, 0, 1, 0, 1],
    },
  ]) {
    test(`P1D snapshot ${name}`, async () => {
      const day = 86_400_000;
      const store = new MemoryLedgerStore();
      const request = redactedReportingSourceRequestV1();
      const offering = redactedReportingSourceOfferingV1;
      const producerFor = rows =>
        createReportingProducer({
          store,
          source: createInlineReportingSourceExecutor(() => rows, offering),
          offerings: [offering],
          contact: { name: 'Reporting operations' },
        });
      const producer = producerFor(reads[0]);
      await producer.installConfiguration({
        account: request.account,
        sourceScope: request.sourceScope,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        offeringId: request.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'pacing',
        requiredFinality: 'snapshot',
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: 'UTC',
        schedule: {
          anchor: request.period.start,
          periodMilliseconds: day,
          periodDuration: 'P1D',
          alignment: 'source_timezone',
          periodTimezone: 'UTC',
          deliverySlaDuration: 'P8D',
          deliverySlaMilliseconds: 8 * day,
          recoveryWindowMilliseconds: day,
          restatementMilliseconds: reads.slice(1).map((_, index) => (9 + index) * day),
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      });
      [...store.configurations.values()][0].installedAt = request.period.start;
      const [period] = await producer.planObligations(request.period.end);
      const id = period.reporting_obligation_id;
      const expected = [];
      let lastPublication;
      for (const [index, rows] of reads.entries()) {
        const now = () => new Date(Date.parse(period.period.end) + (8 + index) * day);
        const worker = producerFor(rows);
        const check = await worker.runWorker({ now, maxIterations: 1 });
        assert.equal(check.failed, 0);
        assert.equal(check.claimed, 1);
        assert.equal(check.revisionsCommitted, commits[index]);
        if (commits[index]) expected.push(rows.map(row => row.spend));
        const revisions = await store.listRevisions(id);
        assert.deepEqual(
          revisions.map(r => r.rows.map(row => row.spend)),
          expected
        );
        const saved = await store.getObligation(id);
        assert.equal(saved.publicationReadCount, index + 1);
        assert.equal(saved.committedPublicationCountAtLastRead, expected.length);
        assert.equal(saved.state, index + 1 === reads.length ? 'terminal' : 'pending');
        assert.notEqual(saved.lastSourceRead.sourcePublicationId, lastPublication);
        lastPublication = saved.lastSourceRead.sourcePublicationId;
        assert.equal(saved.lastSourceRead.sourceContentFingerprint, revisions.at(-1).sourceContentFingerprint);
        assert.equal((await worker.runWorker({ now, maxIterations: 1 })).claimed, 0);
      }
    });
  }

  test('publishes only changed PT5M re-reads and recovers a committed revision without duplication', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const offering = structuredClone(redactedReportingSourceOfferingV1);
    offering.grain = 'source_interval';
    offering.windowing.minimumWindow = 'PT5M';
    offering.windowing.maximumWindow = 'PT5M';
    offering.cadence.fastestSafeCadence = 'PT5M';
    let fetches = 0;
    const source = createInlineReportingSourceExecutor(
      () => {
        throw new Error('The date fetch must not receive sub-day periods');
      },
      offering,
      {
        windowDeliveryFetch: () => {
          fetches += 1;
          if (fetches < 3) return [];
          return [{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 1, spend: '0.10' }];
        },
      }
    );
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    const period = 5 * 60_000;
    await producer.installConfiguration({
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'pacing',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: period,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 60 * 60_000,
        restatementMilliseconds: [10 * 60_000, 15 * 60_000],
        periodDuration: 'PT5M',
        alignment: 'source_timezone',
        periodTimezone: 'UTC',
        deliverySlaDuration: 'PT0S',
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + period - 1).toISOString());

    const initial = await producer.runWorker({ now: () => new Date(anchor + period + 1), maxIterations: 1 });
    assert.equal(initial.revisionsCommitted, 1, 'the first zero-row snapshot is a committed revision');
    const storedInitial = [...store.revisions.values()][0];
    delete storedInitial.sourceContentFingerprint;
    const unchanged = await producer.runWorker({
      now: () => new Date(anchor + period + 10 * 60_000),
      maxIterations: 1,
    });
    assert.equal(unchanged.revisionsCommitted, 0);
    assert.equal((await store.listRevisions(obligation.reporting_obligation_id)).length, 1);

    const successfulRead = structuredClone(store.obligations.get(obligation.reporting_obligation_id).lastSourceRead);
    store.obligations.get(obligation.reporting_obligation_id).lastSourceRead.observedAt = new Date(
      anchor + period + 60 * 60_000
    ).toISOString();
    const regressed = await producer.runWorker({
      now: () => new Date(anchor + period + 15 * 60_000),
      maxIterations: 1,
    });
    assert.equal(regressed.failed, 1, 'a changed read cannot regress behind a suppressed successful read');
    assert.equal((await store.listRevisions(obligation.reporting_obligation_id)).length, 1);
    store.obligations.get(obligation.reporting_obligation_id).lastSourceRead = successfulRead;

    const commitRevision = store.commitRevision.bind(store);
    let interruptAfterCommit = true;
    store.commitRevision = async (...args) => {
      const committed = await commitRevision(...args);
      if (interruptAfterCommit) {
        interruptAfterCommit = false;
        throw new Error('fixture worker interruption after durable commit');
      }
      return committed;
    };
    const interrupted = await producer.runWorker({
      now: () => new Date(anchor + period + 15 * 60_000 + 30_000),
      maxIterations: 1,
    });
    assert.equal(interrupted.failed, 1);
    store.commitRevision = commitRevision;

    await producer.runWorker({
      now: () => new Date(anchor + period + 16 * 60_000),
      maxIterations: 1,
    });
    const revisions = await store.listRevisions(obligation.reporting_obligation_id);
    assert.equal(revisions.length, 2);
    assert.equal(revisions[0].binding.rowCount, 0);
    assert.equal(revisions[1].binding.rowCount, 1);
    assert.equal(fetches, 3, 'a durable commit does not repeat the source execution');
  });

  test('compares change-only re-reads with a revision committed before worker recovery', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const offering = structuredClone(redactedReportingSourceOfferingV1);
    offering.grain = 'source_interval';
    offering.windowing.minimumWindow = 'PT5M';
    offering.windowing.maximumWindow = 'PT5M';
    offering.cadence.fastestSafeCadence = 'PT5M';
    let fetches = 0;
    const source = createInlineReportingSourceExecutor(
      () => {
        throw new Error('The date fetch must not receive sub-day periods');
      },
      offering,
      {
        windowDeliveryFetch: () => {
          fetches += 1;
          return fetches === 1
            ? []
            : [{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 1, spend: '0.10' }];
        },
      }
    );
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    const period = 5 * 60_000;
    await producer.installConfiguration({
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'pacing',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: period,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 60 * 60_000,
        restatementMilliseconds: [10 * 60_000, 15 * 60_000],
        periodDuration: 'PT5M',
        alignment: 'source_timezone',
        periodTimezone: 'UTC',
        deliverySlaDuration: 'PT0S',
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + period - 1).toISOString());
    await producer.runWorker({ now: () => new Date(anchor + period + 1), maxIterations: 1 });

    const commitRevision = store.commitRevision.bind(store);
    let interruptAfterCommit = true;
    store.commitRevision = async (...args) => {
      const committed = await commitRevision(...args);
      if (interruptAfterCommit) {
        interruptAfterCommit = false;
        throw new Error('fixture worker interruption after durable commit');
      }
      return committed;
    };
    const interrupted = await producer.runWorker({
      now: () => new Date(anchor + period + 10 * 60_000),
      maxIterations: 1,
    });
    assert.equal(interrupted.failed, 1);
    store.commitRevision = commitRevision;
    assert.equal((await store.listRevisions(obligation.reporting_obligation_id)).length, 2);

    const unchanged = await producer.runWorker({
      now: () => new Date(anchor + period + 15 * 60_000),
      maxIterations: 1,
    });
    assert.equal(unchanged.revisionsCommitted, 0);
    assert.equal((await store.listRevisions(obligation.reporting_obligation_id)).length, 2);
    assert.equal(fetches, 3, 'the later scheduled read still executes once');
  });

  test('advances an hourly read key after a suppressed read and a committed crash', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const offering = structuredClone(redactedReportingSourceOfferingV1);
    offering.grain = 'source_interval';
    offering.windowing.minimumWindow = 'PT1H';
    offering.windowing.maximumWindow = 'PT1H';
    offering.cadence.fastestSafeCadence = 'PT1H';
    const row = impressions => ({
      media_buy_id: request.coverage.mediaBuyIds[0],
      impressions,
      spend: '0.10',
    });
    let firstReads = 0;
    const source = createInlineReportingSourceExecutor(
      () => {
        throw new Error('The date fetch must not receive hourly periods');
      },
      offering,
      {
        windowDeliveryFetch: () => [row(++firstReads < 3 ? 1 : 2)],
      }
    );
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    const hour = 60 * 60_000;
    await producer.installConfiguration({
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: request.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'pacing',
      requiredFinality: 'snapshot',
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: hour,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 4 * hour,
        restatementMilliseconds: [hour, 2 * hour, 3 * hour],
        periodDuration: 'PT1H',
        alignment: 'source_timezone',
        periodTimezone: 'UTC',
        deliverySlaDuration: 'PT0S',
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + hour - 1).toISOString());
    const obligationId = obligation.reporting_obligation_id;

    const initial = await producer.runWorker({ now: () => new Date(anchor + hour + 1), maxIterations: 1 });
    const suppressed = await producer.runWorker({ now: () => new Date(anchor + 2 * hour), maxIterations: 1 });
    assert.equal(initial.revisionsCommitted, 1);
    assert.equal(suppressed.revisionsCommitted, 0);
    assert.equal(store.obligations.get(obligationId).publicationReadCount, 2);

    const commitRevision = store.commitRevision.bind(store);
    store.commitRevision = async (...args) => {
      await commitRevision(...args);
      throw new Error('fixture worker interruption after durable commit');
    };
    const interrupted = await producer.runWorker({
      now: () => new Date(anchor + 3 * hour),
      maxIterations: 1,
      retryDelayMilliseconds: 1,
    });
    assert.equal(interrupted.failed, 1);
    store.commitRevision = commitRevision;
    assert.equal((await store.listRevisions(obligationId)).length, 2);

    let freshReads = 0;
    const freshSource = createInlineReportingSourceExecutor(
      () => {
        throw new Error('The date fetch must not receive hourly periods');
      },
      offering,
      {
        windowDeliveryFetch: () => {
          freshReads += 1;
          return [row(3)];
        },
      }
    );
    const recoveredProducer = createReportingProducer({
      store,
      source: freshSource,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const recovered = await recoveredProducer.runWorker({
      now: () => new Date(anchor + 3 * hour + 60_000),
      maxIterations: 1,
    });
    assert.equal(recovered.failed, 0);
    assert.equal(recovered.revisionsCommitted, 0);
    assert.equal(freshReads, 0, 'the committed read is already complete');
    assert.equal(store.obligations.get(obligationId).nextAttemptAt, new Date(anchor + 4 * hour).toISOString());

    const next = await recoveredProducer.runWorker({ now: () => new Date(anchor + 4 * hour), maxIterations: 1 });
    assert.equal(next.revisionsCommitted, 1);
    assert.equal(freshReads, 1);
    assert.deepEqual(
      (await store.listRevisions(obligationId)).map(value => value.rows[0].impressions),
      [1, 2, 3]
    );
  });

  test('keeps UTC-aligned daily producer installations in stable non-UTC source zones', async () => {
    const request = redactedReportingSourceRequestV1();
    const offering = structuredClone(redactedReportingSourceOfferingV1);
    offering.sourceTimezone.ianaTimezone = 'Asia/Kolkata';
    const producer = createReportingProducer({
      store: new MemoryLedgerStore(),
      source: createInlineReportingSourceExecutor(() => [], offering),
      offerings: [offering],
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
      sourceTimezone: 'Asia/Kolkata',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
        periodDuration: 'P1D',
        alignment: 'utc',
        deliverySlaDuration: 'PT0S',
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });

    assert.equal(installed.sourceTimezone, 'Asia/Kolkata');
  });

  describe('conditional (partial-support) metrics', () => {
    const CLICKS_REASON = 'Clicks are not measured for audio inventory';

    function offeringWithClicks(support, reason = CLICKS_REASON) {
      const offering = structuredClone(redactedReportingSourceOfferingV1);
      offering.metrics.push({
        ...offering.metrics[0],
        name: 'clicks',
        support,
        ...(reason ? { reason } : {}),
        semanticContractId: 'delivery.clicks',
      });
      return offering;
    }

    function twoBuyConstituents(request) {
      const second = structuredClone(request.coverage.constituents[0]);
      second.constituentId = 'fixture-constituent-2';
      second.mediaBuyId = 'fixture-media-buy-2';
      second.productBinding.bindingId = 'fixture-product-binding-2';
      second.productBinding.mediaBuyId = 'fixture-media-buy-2';
      return [request.coverage.constituents[0], second];
    }

    function configurationFor(request, overrides = {}) {
      const constituents = twoBuyConstituents(request);
      return {
        account: request.account,
        sourceScope: request.sourceScope,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        offeringId: request.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        requestedMetrics: [...request.requestedMetrics, 'clicks'],
        requestedDimensions: request.requestedDimensions,
        constituents,
        mediaBuyIds: constituents.map(value => value.mediaBuyId),
        sourceTimezone: 'UTC',
        schedule: {
          anchor: request.period.start,
          periodMilliseconds: 86_400_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
        ...overrides,
      };
    }

    // The second media buy has no clicks measurement: its rows omit clicks and its
    // clicks cell says so, while impressions and spend are present for both buys.
    async function runDay(offering) {
      const store = new MemoryLedgerStore();
      const request = redactedReportingSourceRequestV1();
      const source = createInlineReportingSourceExecutor(
        input => ({
          reporting_period: { start: input.start_date, end: input.end_date },
          currency: 'USD',
          reporting_rows: [
            { media_buy_id: 'fixture-media-buy', impressions: 10, spend: '1.25', clicks: 4 },
            { media_buy_id: 'fixture-media-buy-2', impressions: 20, spend: '2.50' },
          ],
          availability_evidence: {
            version: '1.0',
            cells: input.constituents.flatMap(constituent =>
              input.requested_metrics.map(metric =>
                constituent.media_buy_id === 'fixture-media-buy-2' && metric === 'clicks'
                  ? {
                      constituent_id: constituent.constituent_id,
                      metric,
                      status: 'unsupported',
                      reason: CLICKS_REASON,
                    }
                  : {
                      constituent_id: constituent.constituent_id,
                      metric,
                      status: 'present',
                      data_through: input.end_date,
                    }
              )
            ),
          },
        }),
        offering
      );
      const producer = createReportingProducer({
        store,
        source,
        offerings: [offering],
        contact: { name: 'Reporting operations' },
      });
      await producer.installConfiguration(configurationFor(request));
      const anchor = Date.parse(request.period.start);
      [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
      const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
      const outcome = await producer.runWorker({ now: () => new Date(anchor + 86_400_000 + 60_000), maxIterations: 1 });
      return { store, request, obligation, outcome };
    }

    test('a configuration may request a partial metric, never an unexplained or unavailable one', async () => {
      const request = redactedReportingSourceRequestV1();
      const install = offering =>
        createReportingProducer({
          store: new MemoryLedgerStore(),
          // The source's own capability schema would refuse an unexplained partial
          // declaration at construction; this test exercises the producer's check.
          source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
          offerings: [offering],
          contact: { name: 'Reporting operations' },
        }).installConfiguration(configurationFor(request));
      await install(offeringWithClicks('partial'));
      await assert.rejects(() => install(offeringWithClicks('partial', null)), /Unsupported reporting metric/);
      await assert.rejects(() => install(offeringWithClicks('unavailable')), /Unsupported reporting metric/);
      // Dimensions are unchanged: they must still be supported exactly.
      const partialDimension = offeringWithClicks('partial');
      partialDimension.dimensions[0] = { ...partialDimension.dimensions[0], support: 'partial', reason: CLICKS_REASON };
      await assert.rejects(() => install(partialDimension), /Unsupported reporting dimension/);
    });

    test('commits a full day when a conditional metric is inapplicable to one media buy', async () => {
      const { store, request, obligation, outcome } = await runDay(offeringWithClicks('partial'));
      assert.equal(outcome.revisionsCommitted, 1);
      assert.equal(outcome.notReady, 0);
      const [revision] = await store.listRevisions(obligation.reporting_obligation_id);
      assert.equal(revision.wireRevision.coverage.status, 'full');

      // The consumer reads the inapplicable cell as absent, never as zero: the row for
      // the unmeasured media buy carries no clicks field, and the revision publishes no
      // clicks control total because no honest total over every row exists.
      const context = { account: { account_id: request.account.account_id } };
      const delivery = await createReportingDeliveryHandler(store)(
        { account: request.account, reporting_revision_id: revision.reporting_revision_id },
        context
      );
      const served = Object.fromEntries(delivery.reporting_rows.map(row => [row.media_buy_id, row]));
      assert.equal(served['fixture-media-buy'].clicks, 4);
      assert.equal(Object.hasOwn(served['fixture-media-buy-2'], 'clicks'), false);
      assert.equal(Object.hasOwn(served['fixture-media-buy-2'].totals ?? {}, 'clicks'), false);
      const totals = Object.fromEntries(revision.wireRevision.control_totals.map(total => [total.name, total.value]));
      assert.deepEqual(totals, { impressions: '30', spend: '3.75' });

      // A buyer that pinned clicks still finds it in the revision, so the partial
      // measurement is not reported as a missing metric.
      assert.equal(
        detectReportingContentMismatch(
          { committedMetrics: ['impressions', 'spend', 'clicks'] },
          revision.wireRevision,
          { observedMetricNames: Object.keys(Object.assign({}, ...delivery.reporting_rows)) }
        ),
        undefined
      );
    });

    test('an exact metric missing for one media buy still commits nothing', async () => {
      const { store, obligation, outcome } = await runDay(offeringWithClicks('exact', null));
      assert.equal(outcome.revisionsCommitted, 0);
      assert.equal(outcome.notReady, 1);
      assert.deepEqual(await store.listRevisions(obligation.reporting_obligation_id), []);
    });
  });

  test('recovers lifecycle projection after a revision commit interruption', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const source = createInlineReportingSourceExecutor(
      () => [{ media_buy_id: request.coverage.mediaBuyIds[0], impressions: 1, spend: '0.10' }],
      redactedReportingSourceOfferingV1
    );
    const producer = createReportingProducer({
      store,
      source,
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    await producer.installConfiguration({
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    const applyLifecycleProjection = store.applyLifecycleProjection.bind(store);
    store.applyLifecycleProjection = async input => {
      if (store.revisions.size > 0) throw new Error('fixture lifecycle interruption');
      return applyLifecycleProjection(input);
    };
    // The durable revision commits and the projection does not. That must not
    // abort the worker: every tenant queued behind this one would be stranded
    // by an obligation whose projection cannot be computed, and the recovery
    // path would rethrow the same failure on the next pass forever. It is
    // reported instead, and the obligation stays due.
    const transitionsBefore = (await store.listTransitions(obligation.reporting_obligation_id)).length;
    const interrupted = await producer.runWorker({
      now: () => new Date(anchor + 2 * 86_400_000 + 1),
      maxIterations: 1,
    });
    assert.equal(interrupted.revisionsCommitted, 1, 'the durable write still happened');
    assert.equal(interrupted.reconcilesDeferred, 1, 'and the unpublished projection is reported, not swallowed');
    assert.equal((await store.listRevisions(obligation.reporting_obligation_id)).length, 1);
    assert.notEqual(
      (await store.listTransitions(obligation.reporting_obligation_id)).at(-1).health,
      'complete',
      'the projection that failed published nothing'
    );
    assert.ok(transitionsBefore >= 1);
    store.applyLifecycleProjection = applyLifecycleProjection;
    await producer.runWorker({ now: () => new Date(anchor + 2 * 86_400_000 + 2), maxIterations: 1 });
    assert.equal((await store.listTransitions(obligation.reporting_obligation_id)).at(-1).health, 'complete');
  });

  test('fails closed when closed configuration lineage has a missing obligation', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const anchor = Date.parse(request.period.start);
    const source = createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1);
    const producer = createReportingProducer({
      store,
      source,
      offerings: [redactedReportingSourceOfferingV1],
      contact: { name: 'Reporting operations' },
    });
    await producer.installConfiguration({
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const handler = createReportingStatusHandler(store);
    for (const start of [anchor, anchor + 12 * 60 * 60 * 1_000]) {
      const response = await handler(
        {
          account: request.account,
          view: 'summary',
          period: {
            start: new Date(start).toISOString(),
            end: new Date(anchor + 86_400_000).toISOString(),
          },
        },
        { account: { account_id: request.account.account_id } }
      );
      assert.equal(response.failure_kind, 'operational');
      assert.equal(validateResponse('get_reporting_status', response, '3.2.1').valid, true);
    }
  });

  test('keeps an official revision terminal and records later source corrections as adjustments', async () => {
    const store = new MemoryLedgerStore();
    const { cadence, ...offeringBase } = redactedReportingSourceOfferingV1;
    const offering = {
      ...offeringBase,
      publicationClass: 'AUTHORITATIVE',
      revisionSemantics: 'official_with_declared_correction_policy',
      finalization: {
        schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT0S',
        worstCaseAvailabilityLag: 'P1D',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P3D',
        correctionPolicy: 'immutable_correction',
      },
    };
    const request = redactedReportingSourceRequestV1();
    const anchor = Date.parse(request.period.start);
    let publication = 0;
    const source = createInlineReportingSourceExecutor(input => {
      publication += 1;
      return {
        reporting_period: { start: input.start_date, end: input.end_date },
        currency: 'USD',
        media_buy_deliveries: Array.from({ length: publication === 3 ? 2 : 1 }, () => ({
          media_buy_id: request.coverage.mediaBuyIds[0],
          totals: { impressions: publication, spend: `0.${publication}0` },
        })),
        data_through: input.end_date,
        observed_at: publication === 1 ? input.end_date : new Date(anchor + 3 * 86_400_000 + 1).toISOString(),
        is_final: true,
        notification_type: publication === 1 ? 'final' : 'adjusted',
      };
    }, offering);
    let sourceFailure;
    const execute = source.execute.bind(source);
    source.execute = async (...args) => {
      const result = await execute(...args);
      if (!result.ok) sourceFailure = result.error;
      return result;
    };
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const officialConfiguration = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      offeringId: offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'billing',
      requiredFinality: 'official',
      finalityPolicy: {
        policyId: 'fixture-source-final-v1',
        basis: 'source_final',
        sourceSignal: 'get_media_buy_delivery.is_final',
      },
      canonicalization: {
        id: 'fixture-jcs-v1',
        uri: request.contract.schemaUri,
        sha256: request.contract.schemaSha256,
        primaryKeys: ['media_buy_id'],
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 3 * 86_400_000,
        officialAfterMilliseconds: 0,
        restatementMilliseconds: [2 * 86_400_000, 3 * 86_400_000],
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    const {
      finalityPolicy: _finalityPolicy,
      canonicalization: _canonicalization,
      ...snapshotConfiguration
    } = officialConfiguration;
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...snapshotConfiguration,
          feedPurpose: 'analytics',
          requiredFinality: 'snapshot',
        }),
      /Authoritative source offerings require official/
    );
    await producer.installConfiguration(officialConfiguration);
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    const firstOutcome = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 2 });
    const correctionOutcome = await producer.runWorker({
      now: () => new Date(anchor + 3 * 86_400_000),
      maxIterations: 2,
    });
    const secondCorrectionOutcome = await producer.runWorker({
      now: () => new Date(anchor + 4 * 86_400_000),
      maxIterations: 2,
    });
    assert.equal(
      firstOutcome.revisionsCommitted,
      1,
      JSON.stringify({
        firstOutcome,
        sourceFailure,
        issues: await store.listIssues(obligation.reporting_obligation_id),
      })
    );
    assert.equal(correctionOutcome.failed, 0, JSON.stringify(sourceFailure));
    assert.equal(secondCorrectionOutcome.failed, 1);

    const revisions = await store.listRevisions(obligation.reporting_obligation_id);
    const adjustments = await store.listAdjustments(obligation.reporting_obligation_id);
    assert.equal(revisions.length, 1);
    assert.equal(revisions[0].finality, 'official');
    assert.equal(revisions[0].wireRevision.control_totals.find(value => value.name === 'spend').unit, 'USD');
    assert.equal(revisions[0].supersedes_reporting_revision_id, undefined);
    const canonicalRowsDigest = createHash('sha256').update(canonicalJsonV1(revisions[0].rows)).digest('hex');
    assert.equal(revisions[0].wireRevision.canonical_content_digest.value, canonicalRowsDigest);
    assert.notEqual(revisions[0].wireRevision.canonical_content_digest.value, revisions[0].binding.sha256);
    assert.equal(adjustments.length, 1);
    assert.equal(adjustments[0].adjusts_reporting_revision_id, revisions[0].reporting_revision_id);
    assert.equal(adjustments[0].binding.rowCount, 1);
    assert.equal(adjustments[0].wireAdjustment.control_total_deltas.find(value => value.name === 'spend').unit, 'USD');
    const { canonical_adjustment_sha256: adjustmentDigest, ...unsignedAdjustment } = adjustments[0].wireAdjustment;
    assert.equal(adjustmentDigest, sha(unsignedAdjustment));
    assert.equal(
      adjustments[0].wireAdjustment.control_total_deltas.find(value => value.name === 'impressions').value,
      '1'
    );

    const handler = createReportingStatusHandler(store);
    const periods = await handler(
      {
        account: request.account,
        view: 'periods',
        period: { start: request.period.start, end: request.period.end },
      },
      { account: { account_id: request.account.account_id } }
    );
    assert.equal(periods.adjustments.length, 1);
    assert.equal(periods.periods[0].adjustment_count, 1);
    const parsed = GetReportingStatusResponseSchema.safeParse(periods);
    assert.equal(parsed.success, true, parsed.success ? undefined : JSON.stringify(parsed.error.issues));
    const validatedPeriods = validateResponse('get_reporting_status', periods, '3.2.1');
    if (!validatedPeriods.valid) throw new Error(JSON.stringify(validatedPeriods));
    const exact = await handler(
      {
        account: request.account,
        view: 'revision',
        reporting_revision_id: revisions[0].reporting_revision_id,
      },
      { account: { account_id: request.account.account_id } }
    );
    assert.equal(exact.adjustments.length, 1);
    const firstExactPage = await handler(
      {
        account: request.account,
        view: 'revision',
        reporting_revision_id: revisions[0].reporting_revision_id,
        pagination: { max_results: 1 },
      },
      { account: { account_id: request.account.account_id } }
    );
    assert.equal(firstExactPage.adjustments.length, 0);
    assert.equal(firstExactPage.pagination.has_more, true);
    const secondExactPage = await handler(
      {
        account: request.account,
        view: 'revision',
        reporting_revision_id: revisions[0].reporting_revision_id,
        pagination: { max_results: 1, cursor: firstExactPage.pagination.cursor },
      },
      { account: { account_id: request.account.account_id } }
    );
    assert.equal(secondExactPage.adjustments.length, 1);
    assert.equal(secondExactPage.pagination.has_more, false);
    const parsedExact = GetReportingStatusResponseSchema.safeParse(exact);
    assert.equal(parsedExact.success, true, parsedExact.success ? undefined : JSON.stringify(parsedExact.error.issues));
    assert.equal(validateResponse('get_reporting_status', exact, '3.2.1').valid, true);
  });

  test('publishes and repairs zero-buy official revisions without changing buy-bearing output', async () => {
    const store = new MemoryLedgerStore();
    const request = redactedReportingSourceRequestV1();
    const { cadence, ...offeringBase } = redactedReportingSourceOfferingV1;
    const offering = {
      ...offeringBase,
      publicationClass: 'AUTHORITATIVE',
      revisionSemantics: 'official_with_declared_correction_policy',
      finalization: {
        schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT0S',
        worstCaseAvailabilityLag: 'P1D',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P3D',
        correctionPolicy: 'immutable_correction',
      },
    };
    const source = createInlineReportingSourceExecutor(
      input => ({
        reporting_period: { start: input.start_date, end: input.end_date },
        currency: 'USD',
        media_buy_deliveries: [
          { media_buy_id: request.coverage.mediaBuyIds[0], totals: { impressions: 10, spend: '1.00' } },
        ],
        data_through: input.end_date,
        observed_at: input.end_date,
        is_final: true,
        notification_type: 'final',
      }),
      offering
    );
    let emptyAcquisitions = 0;
    const execute = source.execute.bind(source);
    source.execute = async (slice, executionOptions) => {
      if (slice.coverage.mediaBuyIds.length === 0) {
        emptyAcquisitions += 1;
        throw new Error('A zero-buy period has no source denominator');
      }
      return execute(slice, executionOptions);
    };
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    const anchor = Date.parse(request.period.start);
    const configuration = {
      account: request.account,
      sourceScope: request.sourceScope,
      delivery_config_version: request.delivery_config_version,
      offeringId: offering.offeringId,
      report_definition_id: request.report_definition_id,
      feedPurpose: 'analytics',
      requiredFinality: 'official',
      finalityPolicy: {
        policyId: 'fixture-source-final-v1',
        basis: 'source_final',
        sourceSignal: 'get_media_buy_delivery.is_final',
      },
      requestedMetrics: request.requestedMetrics,
      requestedDimensions: request.requestedDimensions,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
        officialAfterMilliseconds: 0,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    };
    await assert.rejects(
      () =>
        producer.installConfiguration({
          ...configuration,
          delivery_config_id: 'unsupported-stabilized',
          constituents: [],
          mediaBuyIds: [],
          finalityPolicy: { policyId: 'fixture-stabilized-v1', basis: 'stabilized' },
        }),
      /supports only source_final and contractual_cutoff finality policies/
    );
    await producer.installConfiguration({
      ...configuration,
      delivery_config_id: 'zero-buy-source-final',
      constituents: [],
      mediaBuyIds: [],
      schedule: { ...configuration.schedule, officialAfterMilliseconds: 1_000 },
    });
    await producer.installConfiguration({
      ...configuration,
      delivery_config_id: 'zero-buy-contractual-cutoff',
      constituents: [],
      mediaBuyIds: [],
      finalityPolicy: {
        policyId: 'fixture-contractual-cutoff-v1',
        basis: 'contractual_cutoff',
        durationAfterPeriodEndMilliseconds: 2_000,
      },
      schedule: { ...configuration.schedule, officialAfterMilliseconds: 2_000 },
    });
    await producer.installConfiguration({
      ...configuration,
      delivery_config_id: 'nonzero-buy-official',
      constituents: request.coverage.constituents,
      mediaBuyIds: request.coverage.mediaBuyIds,
    });
    for (const stored of store.configurations.values()) stored.installedAt = new Date(anchor).toISOString();
    const obligations = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    assert.equal(obligations.length, 3);
    const sourceFinal = obligations.find(value => value.delivery_config_id === 'zero-buy-source-final');
    const contractual = obligations.find(value => value.delivery_config_id === 'zero-buy-contractual-cutoff');
    const active = obligations.find(value => value.mediaBuyIds.length > 0);
    assert.ok(sourceFinal && contractual && active);

    const afterPeriodClose = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 3 });
    assert.equal(afterPeriodClose.claimed, 3);
    assert.equal(afterPeriodClose.failed, 0);
    assert.equal(afterPeriodClose.revisionsCommitted, 2);
    assert.equal(emptyAcquisitions, 0);
    const [emptyRevision] = await store.listRevisions(sourceFinal.reporting_obligation_id);
    assert.equal(emptyRevision.finality, 'official');
    assert.deepEqual(emptyRevision.rows, []);
    assert.equal(emptyRevision.wireRevision.row_count, 0);
    assert.equal(emptyRevision.wireRevision.finality_basis, 'source_final');
    assert.equal(emptyRevision.wireRevision.finality_policy_id, 'fixture-source-final-v1');
    assert.equal(emptyRevision.wireRevision.finalized_at, new Date(anchor + 86_400_000).toISOString());
    assert.deepEqual(await store.listRevisions(contractual.reporting_obligation_id), []);

    const beforeContractualCutoff = await producer.runWorker({
      now: () => new Date(anchor + 86_401_000),
      maxIterations: 2,
    });
    assert.equal(beforeContractualCutoff.claimed, 0);
    assert.equal(beforeContractualCutoff.revisionsCommitted, 0);

    const atContractualCutoff = await producer.runWorker({
      now: () => new Date(anchor + 86_402_000),
      maxIterations: 2,
    });
    assert.equal(atContractualCutoff.claimed, 1);
    assert.equal(atContractualCutoff.failed, 0);
    assert.equal(atContractualCutoff.revisionsCommitted, 1);
    const [contractualRevision] = await store.listRevisions(contractual.reporting_obligation_id);
    assert.equal(contractualRevision.finality, 'official');
    assert.deepEqual(contractualRevision.rows, []);
    assert.equal(contractualRevision.wireRevision.finality_basis, 'contractual_cutoff');
    assert.equal(contractualRevision.wireRevision.finality_policy_id, 'fixture-contractual-cutoff-v1');
    assert.equal(contractualRevision.wireRevision.finalized_at, new Date(anchor + 86_402_000).toISOString());
    const [activeRevision] = await store.listRevisions(active.reporting_obligation_id);
    assert.equal(activeRevision.finality, 'official');
    assert.equal(activeRevision.rows.length, 1);
    assert.equal(activeRevision.rows[0].media_buy_id, request.coverage.mediaBuyIds[0]);
    assert.equal(
      (await store.listObligations()).find(
        value => value.reporting_obligation_id === sourceFinal.reporting_obligation_id
      ).state,
      'terminal'
    );

    // Model a terminal obligation whose required revision is absent. The next
    // ordinary worker pass repairs it without changing the obligation row.
    store.revisions.delete(emptyRevision.reporting_revision_id);
    const repaired = await producer.runWorker({ now: () => new Date(anchor + 86_402_001), maxIterations: 2 });
    assert.equal(repaired.claimed, 1);
    assert.equal(repaired.failed, 0);
    assert.equal(repaired.revisionsCommitted, 1);
    assert.equal((await store.listRevisions(sourceFinal.reporting_obligation_id)).length, 1);
    assert.equal((await store.listRevisions(contractual.reporting_obligation_id)).length, 1);
    assert.equal((await store.listRevisions(active.reporting_obligation_id)).length, 1);

    const replay = await producer.runWorker({ now: () => new Date(anchor + 86_402_002), maxIterations: 2 });
    assert.equal(replay.claimed, 0);
    assert.equal(replay.revisionsCommitted, 0);
  });

  test('control totals use declared currency units rather than metric names', async () => {
    const store = new MemoryLedgerStore();
    const baseRequest = redactedReportingSourceRequestV1();
    const spend = redactedReportingSourceOfferingV1.metrics.find(metric => metric.name === 'spend');
    const offering = {
      ...redactedReportingSourceOfferingV1,
      metrics: [
        { ...spend, name: 'media_cost', unit: 'currency' },
        { ...spend, name: 'spend', unit: 'events' },
        { ...spend, name: 'spend_events', unit: 'events' },
      ],
    };
    const request = { ...baseRequest, requestedMetrics: ['media_cost', 'spend', 'spend_events'] };
    const source = createInlineReportingSourceExecutor(
      () => [{ media_buy_id: 'fixture-media-buy', media_cost: '1.25', spend: 2, spend_events: 3 }],
      offering
    );
    const producer = createReportingProducer({
      store,
      source,
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    await producer.installConfiguration({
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
        anchor: request.period.start,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
      sourceSettings: request.sourceSettings,
      contract: request.contract,
    });
    const anchor = Date.parse(request.period.start);
    [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
    const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
    const outcome = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 2 });
    assert.equal(outcome.revisionsCommitted, 1);
    const [revision] = await store.listRevisions(obligation.reporting_obligation_id);
    const totals = Object.fromEntries(revision.wireRevision.control_totals.map(total => [total.name, total]));
    assert.equal(totals.media_cost.unit, 'USD');
    assert.equal(totals.spend.unit, undefined);
    assert.equal(totals.spend_events.unit, undefined);
  });

  test('correction deltas retain both unitless and currency-stamped official revisions', async () => {
    for (const priorUnit of ['EUR', undefined]) {
      const store = new MemoryLedgerStore();
      const request = redactedReportingSourceRequestV1();
      const { cadence, ...base } = redactedReportingSourceOfferingV1;
      const offering = {
        ...base,
        publicationClass: 'AUTHORITATIVE',
        revisionSemantics: 'official_with_declared_correction_policy',
        finalization: {
          schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
          expectedAvailabilityLag: 'PT0S',
          worstCaseAvailabilityLag: 'P1D',
          triggerSupport: cadence.triggerSupport,
          correctionWindow: 'P3D',
          correctionPolicy: 'immutable_correction',
        },
      };
      const anchor = Date.parse(request.period.start);
      let publication = 0;
      const source = createInlineReportingSourceExecutor(input => {
        publication += 1;
        return {
          reporting_period: { start: input.start_date, end: input.end_date },
          currency: 'USD',
          media_buy_deliveries: [
            {
              media_buy_id: request.coverage.mediaBuyIds[0],
              totals: { impressions: publication, spend: `0.${publication}0` },
            },
          ],
          data_through: input.end_date,
          observed_at: publication === 1 ? input.end_date : new Date(anchor + 3 * 86_400_000 + 1).toISOString(),
          is_final: true,
          notification_type: publication === 1 ? 'final' : 'adjusted',
        };
      }, offering);
      const producer = createReportingProducer({
        store,
        source,
        offerings: [offering],
        contact: { name: 'Reporting operations' },
      });
      await producer.installConfiguration({
        account: request.account,
        sourceScope: request.sourceScope,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        offeringId: offering.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'billing',
        requiredFinality: 'official',
        finalityPolicy: {
          policyId: 'fixture-source-final-v1',
          basis: 'source_final',
          sourceSignal: 'get_media_buy_delivery.is_final',
        },
        canonicalization: {
          id: 'fixture-jcs-v1',
          uri: request.contract.schemaUri,
          sha256: request.contract.schemaSha256,
          primaryKeys: ['media_buy_id'],
        },
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone: 'UTC',
        schedule: {
          anchor: request.period.start,
          periodMilliseconds: 86_400_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 3 * 86_400_000,
          officialAfterMilliseconds: 0,
          restatementMilliseconds: [2 * 86_400_000],
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      });
      [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
      const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
      const officialOutcome = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 2 });
      assert.equal(officialOutcome.revisionsCommitted, 1);

      const official = [...store.revisions.values()][0];
      const spendTotal = official.wireRevision.control_totals.find(total => total.name === 'spend');
      if (priorUnit === undefined) delete spendTotal.unit;
      else spendTotal.unit = priorUnit;
      const content = canonicalJsonV1({
        reporting_revision_id: official.reporting_revision_id,
        row_count: official.rows.length,
        control_totals: official.wireRevision.control_totals,
        reporting_rows: official.rows,
      });
      const digest = createHash('sha256').update(content).digest('hex');
      official.binding.sha256 = digest;
      official.binding.byteCount = Buffer.byteLength(content);
      official.wireRevision.revision_content_sha256 = digest;

      const correctionOutcome = await producer.runWorker({
        now: () => new Date(anchor + 3 * 86_400_000),
        maxIterations: 2,
      });
      assert.equal(correctionOutcome.revisionsCommitted, 1);
      const [adjustment] = await store.listAdjustments(obligation.reporting_obligation_id);
      assert.equal(
        adjustment.wireAdjustment.control_total_deltas.find(total => total.name === 'spend').unit,
        priorUnit
      );
      assert.equal((await store.listRevisions(obligation.reporting_obligation_id))[0].binding.sha256, digest);
    }
  });
});

function offeringDeclaringSpend(offeringId, declaration, base = redactedReportingSourceOfferingV1) {
  const metrics = base.metrics.map(metric => {
    if (metric.name !== 'spend') return metric;
    const { unit: _unit, ...undeclared } = metric;
    return { ...undeclared, ...declaration };
  });
  return { ...base, offeringId, metrics };
}

function captureSpendWarnings(t) {
  const warn = t.mock.method(console, 'warn', () => {});
  return () => warn.mock.calls.map(call => String(call.arguments[0])).filter(message => message.includes('spend'));
}

async function publishOfficialThenCorrection(offeringId) {
  const store = new MemoryLedgerStore();
  const request = redactedReportingSourceRequestV1();
  const { cadence, ...base } = redactedReportingSourceOfferingV1;
  const offering = offeringDeclaringSpend(
    offeringId,
    {},
    {
      ...base,
      publicationClass: 'AUTHORITATIVE',
      revisionSemantics: 'official_with_declared_correction_policy',
      finalization: {
        schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT0S',
        worstCaseAvailabilityLag: 'P1D',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P3D',
        correctionPolicy: 'immutable_correction',
      },
    }
  );
  const anchor = Date.parse(request.period.start);
  let publication = 0;
  const source = createInlineReportingSourceExecutor(input => {
    publication += 1;
    return {
      reporting_period: { start: input.start_date, end: input.end_date },
      currency: 'USD',
      media_buy_deliveries: [
        {
          media_buy_id: request.coverage.mediaBuyIds[0],
          totals: { impressions: publication, spend: `${publication}.25` },
        },
      ],
      data_through: input.end_date,
      observed_at: publication === 1 ? input.end_date : new Date(anchor + 3 * 86_400_000 + 1).toISOString(),
      is_final: true,
      notification_type: publication === 1 ? 'final' : 'adjusted',
    };
  }, offering);
  const producer = createReportingProducer({
    store,
    source,
    offerings: [offering],
    contact: { name: 'Reporting operations' },
  });
  await producer.installConfiguration({
    account: request.account,
    sourceScope: request.sourceScope,
    delivery_config_id: request.delivery_config_id,
    delivery_config_version: request.delivery_config_version,
    offeringId: offering.offeringId,
    report_definition_id: request.report_definition_id,
    feedPurpose: 'billing',
    requiredFinality: 'official',
    finalityPolicy: {
      policyId: 'fixture-source-final-v1',
      basis: 'source_final',
      sourceSignal: 'get_media_buy_delivery.is_final',
    },
    canonicalization: {
      id: 'fixture-jcs-v1',
      uri: request.contract.schemaUri,
      sha256: request.contract.schemaSha256,
      primaryKeys: ['media_buy_id'],
    },
    requestedMetrics: request.requestedMetrics,
    requestedDimensions: request.requestedDimensions,
    constituents: request.coverage.constituents,
    mediaBuyIds: request.coverage.mediaBuyIds,
    sourceTimezone: 'UTC',
    schedule: {
      anchor: request.period.start,
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 3 * 86_400_000,
      officialAfterMilliseconds: 0,
      restatementMilliseconds: [2 * 86_400_000],
    },
    sourceSettings: request.sourceSettings,
    contract: request.contract,
  });
  [...store.configurations.values()][0].installedAt = new Date(anchor).toISOString();
  const [obligation] = await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
  await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 2 });
  await producer.runWorker({ now: () => new Date(anchor + 3 * 86_400_000), maxIterations: 2 });
  const revisions = await store.listRevisions(obligation.reporting_obligation_id);
  const adjustments = await store.listAdjustments(obligation.reporting_obligation_id);
  return { revisions, adjustments };
}

describe('spend declared without a currency unit', () => {
  test('warns once per offering at setup and says how to declare the currency', t => {
    const spendWarnings = captureSpendWarnings(t);
    const offerings = [
      offeringDeclaringSpend('spend-without-unit', {}),
      offeringDeclaringSpend('spend-with-a-non-currency-unit', { unit: 'dollars' }),
    ];
    for (let start = 0; start < 2; start += 1) {
      createReportingProducer({
        store: new MemoryLedgerStore(),
        source: createInlineReportingSourceExecutor(() => [], offerings[0]),
        offerings,
        contact: { name: 'Reporting operations' },
      });
    }
    const messages = spendWarnings();
    assert.equal(messages.length, 2);
    assert.match(messages[0], /"spend-without-unit"/);
    assert.match(messages[0], /buyers will refuse/);
    assert.match(messages[0], /unit: 'currency'/);
    assert.match(messages[0], /ISO 4217/);
    assert.match(messages[0], /confirming which currency the source reports in/);
    assert.match(messages[1], /"spend-with-a-non-currency-unit"/);
  });

  test('stays quiet for a declared currency and for spend the source cannot report', t => {
    const spendWarnings = captureSpendWarnings(t);
    for (const offering of [
      offeringDeclaringSpend('spend-in-obligation-currency', { unit: 'currency' }),
      offeringDeclaringSpend('spend-in-a-named-currency', { unit: 'ZAR' }),
      offeringDeclaringSpend('spend-unavailable', { support: 'unavailable', reason: 'The source has no spend' }),
    ]) {
      createReportingProducer({
        store: new MemoryLedgerStore(),
        source: createInlineReportingSourceExecutor(() => [], offering),
        offerings: [offering],
        contact: { name: 'Reporting operations' },
      });
    }
    assert.deepEqual(spendWarnings(), []);
  });

  test('keeps the published totals, digests and correction references unitless', async t => {
    captureSpendWarnings(t);
    const { revisions, adjustments } = await publishOfficialThenCorrection('unitless-spend-published');
    assert.equal(revisions.length, 1);
    assert.equal(adjustments.length, 1);
    const [official] = revisions;
    const [correction] = adjustments;
    const totals = [
      { name: 'impressions', value: '1', value_type: 'integer' },
      { name: 'spend', value: '1.25', value_type: 'decimal' },
    ];
    const digest = createHash('sha256')
      .update(
        canonicalJsonV1({
          reporting_revision_id: official.reporting_revision_id,
          row_count: 1,
          control_totals: totals,
          reporting_rows: official.rows,
        })
      )
      .digest('hex');
    assert.deepEqual(official.wireRevision.control_totals, totals);
    assert.equal(official.binding.sha256, digest);
    assert.equal(official.wireRevision.revision_content_sha256, digest);
    assert.equal(correction.adjusts_reporting_revision_id, official.reporting_revision_id);
    assert.equal(correction.wireAdjustment.adjusts_reporting_revision_id, official.reporting_revision_id);
    assert.deepEqual(correction.wireAdjustment.control_total_deltas, [
      { name: 'row_count', value: '0', value_type: 'integer' },
      { name: 'impressions', value: '1', value_type: 'integer' },
      { name: 'spend', value: '1', value_type: 'decimal' },
    ]);
  });

  test('does not repeat the warning for each published report', async t => {
    const spendWarnings = captureSpendWarnings(t);
    const published = await publishOfficialThenCorrection('unitless-spend-warned-at-setup');
    assert.equal(published.revisions.length + published.adjustments.length, 2);
    assert.equal(spendWarnings().length, 1);
  });
});

test('obligation claims can isolate and exclude a contended configuration generation', async () => {
  const store = new MemoryLedgerStore();
  const now = '2026-12-08T00:00:00.000Z';
  for (const configurationId of ['contended-generation', 'ready-generation']) {
    const obligation = {
      reporting_obligation_id: `obligation-${configurationId}`,
      configurationId,
      account: { account_id: 'one-account' },
      periodOrdinal: 0,
      offeringId: 'one-offering',
      state: 'pending',
      nextAttemptAt: now,
      semanticFingerprint: configurationId,
    };
    store.obligations.set(obligation.reporting_obligation_id, obligation);
  }
  const ready = await store.claimObligation({
    owner: 'worker',
    now,
    leaseMilliseconds: 60_000,
    account_id: 'one-account',
    excludeConfigurationIds: ['contended-generation'],
  });
  assert.equal(ready.obligation.configurationId, 'ready-generation');
  await store.releaseObligationLease(ready);
  const isolated = await store.claimObligation({
    owner: 'retry',
    now,
    leaseMilliseconds: 60_000,
    account_id: 'one-account',
    configurationId: 'contended-generation',
  });
  assert.equal(isolated.obligation.configurationId, 'contended-generation');
});

test('lock contention defers only its generation while another generation publishes', async () => {
  const store = new MemoryLedgerStore();
  const request = redactedReportingSourceRequestV1();
  const offering = redactedReportingSourceOfferingV1;
  const producer = createReportingProducer({
    store,
    source: createInlineReportingSourceExecutor(() => [], offering),
    offerings: [offering],
    contact: { name: 'Reporting operations' },
  });
  const anchor = Date.parse(request.period.start);
  const input = {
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
      anchor: request.period.start,
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 86_400_000,
    },
    sourceSettings: request.sourceSettings,
    contract: request.contract,
  };
  const contended = await producer.installConfiguration(input);
  const ready = await producer.installConfiguration({
    ...input,
    delivery_config_id: `${input.delivery_config_id}-ready`,
  });
  store.configurations.get(contended.configurationId).installedAt = new Date(anchor).toISOString();
  store.configurations.get(ready.configurationId).installedAt = new Date(anchor).toISOString();
  await producer.planObligations(new Date(anchor + 86_400_000).toISOString());
  const commitRevision = store.commitRevision.bind(store);
  store.commitRevision = async (revision, lease) => {
    if (lease.obligation.configurationId === contended.configurationId) {
      throw Object.assign(new Error('account lock timed out'), { name: 'ReportingProducerLockContentionError' });
    }
    return commitRevision(revision, lease);
  };
  const result = await producer.runWorker({ now: () => new Date(anchor + 86_400_001), maxIterations: 2 });
  assert.equal(result.failed, 0);
  assert.deepEqual(result.lockContendedConfigurationIds, [contended.configurationId]);
  const readyObligation = (await store.listObligations()).find(
    value => value.configurationId === ready.configurationId
  );
  assert.equal((await store.listRevisions(readyObligation.reporting_obligation_id)).length, 1);
});

function subdayProducerFixture({
  anchor = '2026-01-01T00:00:00.000Z',
  periodMilliseconds = 300_000,
  deliverySlaMilliseconds = 0,
  sourceTimezone = 'UTC',
  beforeExecute,
} = {}) {
  const store = new MemoryLedgerStore();
  const request = redactedReportingSourceRequestV1();
  const offering = structuredClone(redactedReportingSourceOfferingV1);
  offering.offeringId = `fixture-subday-${periodMilliseconds}`;
  offering.windowing.minimumWindow =
    periodMilliseconds === 300_000 ? 'PT5M' : periodMilliseconds === 86_400_000 ? 'P1D' : 'PT1H';
  offering.windowing.maximumWindow = offering.windowing.minimumWindow;
  offering.cadence.fastestSafeCadence = offering.windowing.minimumWindow;
  offering.sourceTimezone.ianaTimezone = sourceTimezone;
  const calls = [];
  let stagedBytes;
  const source = {
    capabilities: reportingSourceCapabilitiesV1([offering]),
    async execute(input) {
      calls.push(structuredClone(input));
      await beforeExecute?.(input, calls.length);
      stagedBytes = Buffer.from(
        `${JSON.stringify({ media_buy_id: input.coverage.mediaBuyIds[0], impressions: 1, spend: '0.01' })}\n`
      );
      const object = {
        ordinal: 0,
        objectRef: `subday-object-${calls.length}`,
        objectGeneration: `subday-generation-${calls.length}`,
        mediaType: 'application/x-ndjson',
        compression: 'none',
        sha256: createHash('sha256').update(stagedBytes).digest('hex'),
        byteCount: stagedBytes.length,
        rowCount: 1,
      };
      const built = buildReportingSourceManifestV1({
        level: 'basic',
        request: input,
        stagedCommitRef: `subday-manifest-${calls.length}`,
        objects: [object],
        metricAvailability: input.coverage.constituents.flatMap(constituent =>
          input.requestedMetrics.map(metric => {
            const declaration = offering.metrics.find(value => value.name === metric);
            return {
              constituentId: constituent.constituentId,
              metric,
              semanticContractId: declaration.semanticContractId,
              semanticContractVersion: declaration.semanticContractVersion,
              semanticContractSha256: declaration.semanticContractSha256,
              status: 'present',
              dataThrough: input.period.end,
            };
          })
        ),
        coverage: {
          status: 'full',
          constituents: input.coverage.constituents.map(constituent => ({
            ...constituent,
            status: 'present',
            dataThrough: input.period.end,
          })),
        },
        observedAt: input.period.end,
        dataThrough: input.period.end,
        finalityEvidence: { owner: 'adapter', basis: 'provisional_observation', observedAt: input.period.end },
        acquiredAt: input.period.end,
        explicitZero: false,
        eventTimeRange: { start: input.period.start, end: input.period.end },
        completeness: { terminal: true, rowsComplete: true, requestedGroupsComplete: true },
      });
      return {
        ok: true,
        response: completedReportingSourceResponseV1({ request: input, manifest: built.reference }),
        manifestBytes: built.manifestBytes,
      };
    },
    async read() {
      return stagedBytes;
    },
  };
  const producer = createReportingProducer({
    store,
    source,
    offerings: [offering],
    contact: { name: 'Reporting operations' },
  });
  const install = async ({ historyStart, restatementMilliseconds, deliveryConfigVersion = 1 } = {}) => {
    const configuration = await producer.installConfiguration(
      {
        account: request.account,
        sourceScope: request.sourceScope,
        delivery_config_id: `subday-${periodMilliseconds}`,
        delivery_config_version: deliveryConfigVersion,
        offeringId: offering.offeringId,
        report_definition_id: request.report_definition_id,
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        constituents: request.coverage.constituents,
        mediaBuyIds: request.coverage.mediaBuyIds,
        sourceTimezone,
        schedule: {
          anchor,
          periodMilliseconds,
          deliverySlaMilliseconds,
          recoveryWindowMilliseconds: 86_400_000,
          ...(restatementMilliseconds ? { restatementMilliseconds } : {}),
        },
        sourceSettings: request.sourceSettings,
        contract: request.contract,
      },
      historyStart ? { historyStart } : undefined
    );
    store.configurations.get(configuration.configurationId).installedAt = anchor;
    configuration.installedAt = anchor;
    return configuration;
  };
  return { calls, install, offering, producer, request, store };
}

test('planning end records once and distinguishes generation and integrity conflicts', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  const input = {
    account_id: configuration.account.account_id,
    configurationId: configuration.configurationId,
    planningEnd: '2026-01-01T00:05:00.000Z',
  };

  const recorded = await fixture.producer.endConfigurationPlanning(input);
  assert.equal(recorded.outcome, 'recorded');
  assert.equal(recorded.configuration.planningEnd, input.planningEnd);
  await assert.rejects(
    fixture.producer.endConfigurationPlanning({ ...input, planningEnd: '2026-01-01T00:10:00.001Z' }),
    error => error.code === 'REPORTING_CONFIGURATION_PLANNING_END_CONFLICT'
  );
  await assert.rejects(
    fixture.producer.endConfigurationPlanning({ ...input, planningEnd: '2026-01-01T00:05:00.0000Z' }),
    /millisecond precision/
  );
  await assert.rejects(
    fixture.store.endConfigurationPlanning({ ...input, planningEnd: '2026-01-01T00:05:00.0000Z' }),
    /millisecond precision/
  );

  await fixture.install({ deliveryConfigVersion: 2 });
  const unchanged = await fixture.producer.endConfigurationPlanning(input);
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal(unchanged.configuration.configurationId, configuration.configurationId);

  const changed = subdayProducerFixture();
  const predecessor = await changed.install();
  await changed.install({ deliveryConfigVersion: 2 });
  await assert.rejects(
    changed.producer.endConfigurationPlanning({
      account_id: predecessor.account.account_id,
      configurationId: predecessor.configurationId,
      planningEnd: '2026-01-01T00:05:00.000Z',
    }),
    error => error.code === 'REPORTING_CONFIGURATION_GENERATION_CHANGED'
  );
});

test('planning end is trusted metadata and ordinary configuration replay preserves immutable identity', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  await fixture.producer.endConfigurationPlanning({
    account_id: configuration.account.account_id,
    configurationId: configuration.configurationId,
    planningEnd: '2026-01-01T00:05:00.000Z',
  });

  const replay = await fixture.install();
  assert.equal(replay.configurationId, configuration.configurationId);
  assert.equal(replay.installedAt, configuration.installedAt);
  assert.equal(replay.semanticFingerprint, configuration.semanticFingerprint);
  assert.equal(replay.planningEnd, '2026-01-01T00:05:00.000Z');
  const ordinaryInput = structuredClone(configuration);
  for (const field of ['configurationId', 'installedAt', 'semanticFingerprint', 'calendarRules', 'planningEnd']) {
    delete ordinaryInput[field];
  }
  await assert.rejects(
    fixture.producer.installConfiguration({
      ...ordinaryInput,
      planningEnd: '2026-01-01T00:05:00.000Z',
    }),
    /trusted operations/
  );
});

test('planning end allows zero new periods and rejects unaligned or pre-coverage bounds', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  const base = { account_id: configuration.account.account_id, configurationId: configuration.configurationId };

  await assert.rejects(
    fixture.producer.endConfigurationPlanning({ ...base, planningEnd: '2025-12-31T23:55:00.000Z' }),
    /precedes owned coverage/
  );
  await assert.rejects(
    fixture.producer.endConfigurationPlanning({ ...base, planningEnd: '2026-01-01T00:05:00.001Z' }),
    /frozen schedule boundary/
  );
  await assert.rejects(
    fixture.producer.endConfigurationPlanning({ ...base, planningEnd: '2026-01-01T00:05:00.0001Z' }),
    /millisecond precision/
  );
  await assert.rejects(
    fixture.producer.endConfigurationPlanning({ ...base, planningEnd: '2026-01-01T00:04:59.000Z' }),
    /frozen schedule boundary/
  );
  assert.equal(
    (await fixture.producer.endConfigurationPlanning({ ...base, planningEnd: '2026-01-01T00:00:00.000Z' })).outcome,
    'recorded'
  );
  assert.deepEqual(await fixture.producer.planObligations('2026-01-03T00:00:00.000Z'), []);
});

test('planning end bounds extended history without removing valid earlier periods', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  const stored = fixture.store.configurations.get(configuration.configurationId);
  stored.historyStart = '2025-12-31T23:50:00.000Z';
  stored.historyStartOrdinal = -2;
  await fixture.producer.endConfigurationPlanning({
    account_id: configuration.account.account_id,
    configurationId: configuration.configurationId,
    planningEnd: '2026-01-01T00:05:00.000Z',
  });

  const planned = await fixture.producer.planObligations('2026-01-03T00:00:00.000Z');
  assert.deepEqual(planned.map(value => value.period.start).sort(), [
    '2025-12-31T23:50:00.000Z',
    '2025-12-31T23:55:00.000Z',
    '2026-01-01T00:00:00.000Z',
  ]);
});

test('the store fence suppresses an obligation from a stale planner snapshot', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  const putObligation = fixture.store.putObligation.bind(fixture.store);
  let fenced = false;
  fixture.store.putObligation = async obligation => {
    if (!fenced) {
      fenced = true;
      await fixture.store.endConfigurationPlanning({
        account_id: configuration.account.account_id,
        configurationId: configuration.configurationId,
        planningEnd: '2026-01-01T00:00:00.000Z',
      });
    }
    return putObligation(obligation);
  };

  assert.deepEqual(await fixture.producer.planObligations('2026-01-01T00:10:00.000Z'), []);
  assert.deepEqual(await fixture.store.listObligations(), []);
});

test('pending projections pause a family across successors until every projection completes', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  const [existing] = await fixture.producer.planObligations('2026-01-01T00:01:00.000Z', { maxObligations: 1 });
  const first = await fixture.store.recordConfigurationPlanningProjection({
    account_id: configuration.account.account_id,
    projectionId: 'projection-first',
    families: [
      {
        deliveryConfigId: configuration.delivery_config_id,
        expectedConfigurationId: configuration.configurationId,
        expectedPlanningEnd: null,
      },
    ],
  });
  const second = await fixture.store.recordConfigurationPlanningProjection({
    account_id: configuration.account.account_id,
    projectionId: 'projection-second',
    families: [{ deliveryConfigId: configuration.delivery_config_id }],
  });
  assert.equal(
    (
      await fixture.store.recordConfigurationPlanningProjection({
        account_id: configuration.account.account_id,
        projectionId: 'projection-first',
        families: [
          {
            deliveryConfigId: configuration.delivery_config_id,
            expectedConfigurationId: configuration.configurationId,
            expectedPlanningEnd: null,
          },
        ],
      })
    ).inserted,
    false
  );
  await assert.rejects(
    fixture.store.recordConfigurationPlanningProjection({
      account_id: configuration.account.account_id,
      projectionId: 'projection-first',
      families: [{ deliveryConfigId: configuration.delivery_config_id }],
    }),
    error => error.code === 'REPORTING_CONFIGURATION_PLANNING_PROJECTION_CONFLICT'
  );
  assert.deepEqual(await fixture.producer.planObligations('2026-01-01T00:11:00.000Z'), []);
  const recovered = await fixture.producer.runWorker({
    now: () => new Date('2026-01-01T00:11:00.000Z'),
    maxIterations: 1,
  });
  assert.equal(recovered.revisionsCommitted, 1);
  assert.equal((await fixture.store.listRevisions(existing.reporting_obligation_id)).length, 1);
  assert.equal((await fixture.store.putObligation(existing)).inserted, false);
  const subscription = {
    ...configuration,
    configurationId: 'projection-owed-set-generation',
    semanticFingerprint: `sha256:${'1'.repeat(64)}`,
    subscription: {
      tenantId: 'projection-tenant',
      principalId: 'projection-principal',
      subscriptionId: 'projection-subscription',
      offeringId: configuration.offeringId,
      ownership: 'owed_set',
    },
  };
  await fixture.store.putConfiguration(subscription);
  assert.equal(
    (
      await fixture.store.putObligation({
        ...existing,
        reporting_obligation_id: 'projection-owed-set-obligation',
        configurationId: subscription.configurationId,
        semanticFingerprint: `sha256:${'2'.repeat(64)}`,
      })
    ).inserted,
    true
  );

  const successor = await fixture.install({ deliveryConfigVersion: 2 });
  await fixture.store.completeConfigurationPlanningProjection({
    account_id: configuration.account.account_id,
    projectionId: 'projection-first',
    fenceRevision: first.fenceRevision,
  });
  assert.deepEqual(await fixture.producer.planObligations('2026-01-01T00:16:00.000Z'), []);
  await fixture.store.completeConfigurationPlanningProjection({
    account_id: configuration.account.account_id,
    projectionId: 'projection-second',
    fenceRevision: second.fenceRevision,
  });
  const resumed = await fixture.producer.planObligations('2026-01-01T00:16:00.000Z');
  assert.ok(resumed.some(obligation => obligation.configurationId === successor.configurationId));
});

test('an absent-generation projection fence pauses the first installed generation', async () => {
  const fixture = subdayProducerFixture();
  const accountId = fixture.request.account.account_id;
  const deliveryConfigId = 'subday-300000';
  const pending = await fixture.store.recordConfigurationPlanningProjection({
    account_id: accountId,
    projectionId: 'projection-before-install',
    families: [{ deliveryConfigId }],
  });
  await assert.rejects(
    fixture.store.putObligation({
      ...healthObligation(),
      reporting_obligation_id: 'projection-before-install-obligation',
      configurationId: 'projection-before-install-configuration',
      account: { account_id: accountId },
      delivery_config_id: deliveryConfigId,
      delivery_config_version: 1,
      semanticFingerprint: `sha256:${'3'.repeat(64)}`,
    }),
    { name: 'ReportingLedgerPlanningEndedError' }
  );
  await fixture.install();
  assert.deepEqual(await fixture.producer.planObligations('2026-01-01T00:06:00.000Z'), []);
  await fixture.store.completeConfigurationPlanningProjection({
    account_id: accountId,
    projectionId: 'projection-before-install',
    fenceRevision: pending.fenceRevision,
  });
  assert.equal((await fixture.producer.planObligations('2026-01-01T00:06:00.000Z')).length, 2);
});

test('a paused family does not consume another family planning budget', async () => {
  const fixture = subdayProducerFixture();
  const paused = await fixture.install();
  const ready = {
    ...paused,
    configurationId: `${paused.configurationId}-ready`,
    delivery_config_id: `${paused.delivery_config_id}-ready`,
    semanticFingerprint: `sha256:${'9'.repeat(64)}`,
  };
  await fixture.store.putConfiguration(ready);
  await fixture.store.recordConfigurationPlanningProjection({
    account_id: paused.account.account_id,
    projectionId: 'paused-family-budget',
    families: [{ deliveryConfigId: paused.delivery_config_id }],
  });

  const planned = await fixture.producer.planObligations('2026-01-01T00:06:00.000Z', { maxObligations: 1 });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].configurationId, ready.configurationId);
});

test('planning caps tighten only against the expected family generation and cap', async () => {
  const fixture = subdayProducerFixture();
  const predecessor = await fixture.install();
  const middle = await fixture.install({ deliveryConfigVersion: 2 });
  fixture.store.configurations.get(middle.configurationId).installedAt = '2026-01-01T00:30:00.000Z';
  middle.installedAt = '2026-01-01T00:30:00.000Z';
  const successor = await fixture.install({ deliveryConfigVersion: 3 });
  fixture.store.configurations.get(successor.configurationId).installedAt = '2026-01-01T00:45:00.000Z';
  successor.installedAt = '2026-01-01T00:45:00.000Z';
  const base = {
    account_id: predecessor.account.account_id,
    configurationId: predecessor.configurationId,
    expectedFamilyConfigurationId: successor.configurationId,
  };
  const recorded = await fixture.store.tightenConfigurationPlanning({
    ...base,
    expectedPlanningEnd: null,
    planningEnd: '2026-01-01T00:20:00.000Z',
  });
  assert.equal(recorded.outcome, 'recorded');
  const unchanged = await fixture.store.tightenConfigurationPlanning({
    ...base,
    expectedPlanningEnd: '2026-01-01T00:20:00.000Z',
    planningEnd: '2026-01-01T00:20:00.000Z',
  });
  assert.equal(unchanged.outcome, 'unchanged');
  await assert.rejects(
    fixture.store.tightenConfigurationPlanning({
      ...base,
      expectedPlanningEnd: null,
      planningEnd: '2026-01-01T00:10:00.000Z',
    }),
    error => error.code === 'REPORTING_CONFIGURATION_PLANNING_END_CONFLICT'
  );
  const tightened = await fixture.store.tightenConfigurationPlanning({
    ...base,
    expectedPlanningEnd: '2026-01-01T00:20:00.000Z',
    planningEnd: '2026-01-01T00:10:00.000Z',
  });
  assert.equal(tightened.configuration.planningEnd, '2026-01-01T00:10:00.000Z');
  await assert.rejects(
    fixture.store.tightenConfigurationPlanning({
      ...base,
      expectedPlanningEnd: '2026-01-01T00:10:00.000Z',
      planningEnd: '2026-01-01T00:15:00.000Z',
    }),
    error => error.code === 'REPORTING_CONFIGURATION_PLANNING_END_CONFLICT'
  );
  const middleCut = await fixture.store.tightenConfigurationPlanning({
    account_id: middle.account.account_id,
    configurationId: middle.configurationId,
    expectedFamilyConfigurationId: successor.configurationId,
    expectedPlanningEnd: null,
    planningEnd: '2026-01-01T00:40:00.000Z',
  });
  assert.equal(middleCut.configuration.planningEnd, '2026-01-01T00:40:00.000Z');
});

test('planning end re-evaluates the generation after a concurrent successor install', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();
  const endConfigurationPlanning = fixture.store.endConfigurationPlanning.bind(fixture.store);
  fixture.store.endConfigurationPlanning = async input => {
    const successor = await fixture.install({ deliveryConfigVersion: 2 });
    fixture.store.configurations.get(successor.configurationId).installedAt = '2025-12-31T23:55:00.000Z';
    return endConfigurationPlanning(input);
  };

  await assert.rejects(
    fixture.producer.endConfigurationPlanning({
      account_id: configuration.account.account_id,
      configurationId: configuration.configurationId,
      planningEnd: '2026-01-01T00:05:00.000Z',
    }),
    error => error.code === 'REPORTING_CONFIGURATION_GENERATION_CHANGED'
  );
  assert.equal(fixture.store.configurations.get(configuration.configurationId).planningEnd, undefined);
});

test('planning end suppresses only future inserts and preserves existing debt beyond it', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install({ restatementMilliseconds: [60_000] });
  const [beyond] = await fixture.producer.planObligations('2026-01-01T00:16:00.000Z', { maxObligations: 1 });
  assert.equal(beyond.period.start, '2026-01-01T00:15:00.000Z');
  const publicationOffsets = [...beyond.publicationOffsets];

  await fixture.producer.endConfigurationPlanning({
    account_id: configuration.account.account_id,
    configurationId: configuration.configurationId,
    planningEnd: '2026-01-01T00:05:00.000Z',
  });
  const planned = await fixture.producer.planObligations('2026-01-04T00:00:00.000Z');
  assert.deepEqual(
    planned.map(value => value.period.start),
    ['2026-01-01T00:00:00.000Z']
  );
  assert.deepEqual(
    (await fixture.store.getObligation(beyond.reporting_obligation_id)).publicationOffsets,
    publicationOffsets
  );
  fixture.store.ledgerAsOf = '2026-01-04T00:00:00.000Z';
  const statusHandler = createReportingStatusHandler(fixture.store);
  const overdue = await statusHandler(
    {
      account: configuration.account,
      view: 'periods',
      period: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:20:00.000Z' },
    },
    { account: configuration.account }
  );
  assert.equal(
    overdue.periods.find(value => value.reporting_obligation_id === beyond.reporting_obligation_id).health,
    'action_required'
  );

  const recovered = await fixture.producer.runWorker({
    now: () => new Date('2026-01-04T00:00:00.000Z'),
    maxIterations: 10,
  });
  assert.equal(recovered.failed, 0);
  assert.equal((await fixture.store.listRevisions(beyond.reporting_obligation_id)).length, 1);
  const status = await statusHandler(
    {
      account: configuration.account,
      view: 'periods',
      period: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:20:00.000Z' },
    },
    { account: configuration.account }
  );
  assert.deepEqual(status.periods.map(value => value.period.start).sort(), [
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:15:00.000Z',
  ]);
  assert.equal(status.scope.coverage_complete, true);
});

test('unsupported stores refuse the trusted planning operation explicitly', async () => {
  const store = new MemoryLedgerStore();
  store.endConfigurationPlanning = undefined;
  const producer = createReportingProducer({
    store,
    source: createInlineReportingSourceExecutor(() => [], redactedReportingSourceOfferingV1),
    offerings: [redactedReportingSourceOfferingV1],
    contact: { name: 'Reporting operations' },
  });
  await assert.rejects(
    producer.endConfigurationPlanning({
      account_id: 'unsupported-account',
      configurationId: 'unsupported-configuration',
      planningEnd: '2026-01-01T00:00:00.000Z',
    }),
    /does not support planning end updates/
  );
});

test('memory store refuses planning bounds for subscription generations', async () => {
  const store = new MemoryLedgerStore();
  const configuration = {
    configurationId: 'subscription-planning-target',
    account: { account_id: 'subscription-planning-account' },
    delivery_config_id: 'subscription-planning-family',
    delivery_config_version: 1,
    offeringId: 'subscription-planning-offering',
    sourceTimezone: 'UTC',
    installedAt: '2026-01-01T00:00:00.000Z',
    semanticFingerprint: `sha256:${'f'.repeat(64)}`,
    schedule: { anchor: '2026-01-01T00:00:00.000Z', periodMilliseconds: 300_000 },
    subscription: {
      tenantId: 'subscription-planning-tenant',
      principalId: 'subscription-planning-principal',
      subscriptionId: 'subscription-planning-family',
      offeringId: 'subscription-planning-offering',
      ownership: 'owed_set',
    },
  };
  await store.putConfiguration(configuration);
  await assert.rejects(
    store.endConfigurationPlanning({
      account_id: configuration.account.account_id,
      configurationId: configuration.configurationId,
      planningEnd: '2026-01-01T00:05:00.000Z',
    }),
    error => error.code === 'REPORTING_CONFIGURATION_GENERATION_CHANGED'
  );
});

test('planning before a PT5M boundary keeps the periods view continuous after close', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();

  await fixture.producer.planObligations('2026-01-01T00:04:59.000Z');
  assert.equal(fixture.calls.length, 0, 'the source is not executed before the period closes');
  const obligations = await fixture.store.listObligations();
  assert.equal(obligations.length, 1);
  assert.equal(obligations[0].period.end, '2026-01-01T00:05:00.000Z');
  assert.equal(obligations[0].nextAttemptAt, '2026-01-01T00:05:00.000Z');

  fixture.store.ledgerAsOf = '2026-01-01T00:05:00.001Z';
  const response = await createReportingStatusHandler(fixture.store)(
    {
      account: configuration.account,
      view: 'periods',
      period: {
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-01-01T00:05:00.000Z',
      },
    },
    { account: configuration.account }
  );
  assert.equal(response.status, 'completed');
});

test('scheduled planning reserves the open PT5M period before an elapsed backlog', async () => {
  const fixture = subdayProducerFixture();
  const configuration = await fixture.install();

  const planned = await fixture.producer.planObligations('2026-01-01T00:16:00.000Z', {
    maxObligations: 1,
  });

  assert.equal(planned.length, 1);
  assert.equal(planned[0].configurationId, configuration.configurationId);
  assert.equal(planned[0].period.start, '2026-01-01T00:15:00.000Z');
  assert.equal(planned[0].period.end, '2026-01-01T00:20:00.000Z');
  assert.equal(fixture.calls.length, 0);
});

describe('latest closed sub-day production', () => {
  test('publishes stored post-cutoff debt without inventing absent periods', async () => {
    for (const mode of ['latest', 'exact']) {
      const fixture = subdayProducerFixture();
      const configuration = await fixture.install();
      const [stored] = await fixture.producer.planObligations('2026-01-01T00:16:00.000Z', {
        maxObligations: 1,
      });
      await fixture.producer.endConfigurationPlanning({
        account_id: configuration.account.account_id,
        configurationId: configuration.configurationId,
        planningEnd: '2026-01-01T00:05:00.000Z',
      });

      const published =
        mode === 'latest'
          ? await fixture.producer.runLatestClosedPeriod({
              configurationId: configuration.configurationId,
              now: new Date('2026-01-01T00:20:00.000Z'),
            })
          : await fixture.producer.runSubdayPeriod({
              configurationId: configuration.configurationId,
              periodContaining: new Date('2026-01-01T00:16:00.000Z'),
              now: new Date('2026-01-01T00:20:00.000Z'),
            });
      assert.equal(published.planned, 0);
      assert.equal(published.revisionsCommitted, 1);
      assert.equal((await fixture.store.listRevisions(stored.reporting_obligation_id)).length, 1);

      const absent = await fixture.producer.runSubdayPeriod({
        configurationId: configuration.configurationId,
        periodContaining: new Date('2026-01-01T00:11:00.000Z'),
        now: new Date('2026-01-01T00:20:00.000Z'),
      });
      assert.equal(absent.planned, 0);
      assert.equal(absent.revisionsCommitted, 0);
      assert.equal(
        (await fixture.store.listObligations()).some(value => value.period.start === '2026-01-01T00:10:00.000Z'),
        false
      );
    }
  });

  test('publishes the period containing an observation only when its 20-minute SLA is due', async () => {
    const fixture = subdayProducerFixture({ deliverySlaMilliseconds: 1_200_000 });
    const configuration = await fixture.install();
    const older = await fixture.producer.runSubdayPeriod({
      configurationId: configuration.configurationId,
      periodContaining: new Date('2026-01-01T00:02:00.000Z'),
      now: new Date('2026-01-01T00:24:59.999Z'),
    });
    assert.equal(older.planned, 1);
    assert.equal(older.claimed, 0);

    const early = await fixture.producer.runSubdayPeriod({
      configurationId: configuration.configurationId,
      periodContaining: new Date('2026-01-01T00:07:00.000Z'),
      now: new Date('2026-01-01T00:29:59.999Z'),
    });

    assert.deepEqual(
      { planned: early.planned, claimed: early.claimed, revisionsCommitted: early.revisionsCommitted },
      { planned: 1, claimed: 0, revisionsCommitted: 0 }
    );
    assert.equal(fixture.calls.length, 0, 'the source remains untouched before period_end plus delivery_sla');
    const obligation = (await fixture.store.listObligations()).find(
      value => value.period.start === '2026-01-01T00:05:00.000Z'
    );
    assert.deepEqual(obligation.period, {
      start: '2026-01-01T00:05:00.000Z',
      end: '2026-01-01T00:10:00.000Z',
      sourceTimezone: 'UTC',
    });
    assert.equal(obligation.nextAttemptAt, '2026-01-01T00:30:00.000Z');

    const due = await fixture.producer.runSubdayPeriod({
      configurationId: configuration.configurationId,
      periodContaining: new Date('2026-01-01T00:07:00.000Z'),
      now: new Date('2026-01-01T00:30:00.000Z'),
    });

    assert.equal(due.claimed, 1);
    assert.equal(due.revisionsCommitted, 1);
    assert.deepEqual(
      fixture.calls.map(call => [call.period.start, call.period.end]),
      [['2026-01-01T00:05:00.000Z', '2026-01-01T00:10:00.000Z']]
    );
    assert.equal(
      (await fixture.store.listObligations()).length,
      2,
      'the older due obligation remains pending while the selected period publishes'
    );
  });

  test('does not run daily configurations through the exact sub-day path', async () => {
    const fixture = subdayProducerFixture({ periodMilliseconds: 86_400_000 });
    const configuration = await fixture.install();

    await assert.rejects(
      fixture.producer.runSubdayPeriod({
        configurationId: configuration.configurationId,
        periodContaining: new Date('2026-01-01T12:00:00.000Z'),
        now: new Date('2026-01-02T00:00:00.000Z'),
      }),
      /requires a sub-day reporting configuration/
    );
    assert.equal(fixture.calls.length, 0);
  });

  test('makes the current obligation durable before its period closes', async () => {
    const fixture = subdayProducerFixture();
    const configuration = await fixture.install();

    const beforeBoundary = await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-01-01T00:04:59.000Z'),
    });

    assert.equal(beforeBoundary.planned, 1);
    assert.equal(beforeBoundary.claimed, 0);
    assert.equal(fixture.calls.length, 0, 'the source is not executed before the period boundary');
    const [obligation] = await fixture.store.listObligations();
    assert.equal(obligation.period.end, '2026-01-01T00:05:00.000Z');
    fixture.store.ledgerAsOf = '2026-01-01T00:05:00.001Z';
    const response = await createReportingStatusHandler(fixture.store)(
      {
        account: configuration.account,
        view: 'summary',
        period: {
          start: '2026-01-01T00:00:00.000Z',
          end: '2026-01-01T00:05:00.000Z',
        },
      },
      { account: configuration.account }
    );

    assert.equal(response.failure_kind, undefined, 'the just-closed period has continuous obligation coverage');
  });

  test('reads only the target period instead of obligation or tombstone history', async () => {
    const fixture = subdayProducerFixture();
    const configuration = await fixture.install();
    fixture.store.listObligations = async () => {
      throw new Error('latest-period production must not scan obligation history');
    };
    fixture.store.listRetiredObligationOrdinals = async () => {
      throw new Error('latest-period production must not scan tombstone history');
    };

    const result = await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-01-01T00:05:01.000Z'),
    });

    assert.equal(result.revisionsCommitted, 1);
    assert.equal(fixture.calls.length, 1);
  });

  test('publishes only the latest elapsed UTC period without traversing history or corrections', async () => {
    const fixture = subdayProducerFixture();
    const configuration = await fixture.install({
      restatementMilliseconds: [420_000],
    });
    fixture.store.configurations.get(configuration.configurationId).historyStart = '2025-12-31T00:00:00.000Z';
    fixture.store.configurations.get(configuration.configurationId).historyStartOrdinal = -288;

    const first = await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-01-01T03:17:00.000Z'),
    });
    assert.deepEqual(
      { planned: first.planned, claimed: first.claimed, revisionsCommitted: first.revisionsCommitted },
      { planned: 2, claimed: 1, revisionsCommitted: 1 }
    );
    const obligations = await fixture.store.listObligations();
    assert.equal(obligations.length, 2, 'the current period is durable without being published');
    const obligation = obligations.find(value => value.period.end === '2026-01-01T03:15:00.000Z');
    assert.deepEqual(obligation.period, {
      start: '2026-01-01T03:10:00.000Z',
      end: '2026-01-01T03:15:00.000Z',
      sourceTimezone: 'UTC',
    });
    assert.equal(obligation.history, undefined);
    assert.equal(fixture.calls.length, 1);

    const replay = await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-01-01T03:19:00.000Z'),
    });
    assert.equal(replay.revisionsCommitted, 0, 'the latest-period runner never publishes a correction');
    assert.equal(fixture.calls.length, 1);
    assert.equal((await fixture.store.listObligations()).length, 2);
  });

  test('selects the period immediately before an exact UTC boundary', async () => {
    const fixture = subdayProducerFixture();
    const configuration = await fixture.install();
    await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-01-02T00:00:00.000Z'),
    });
    assert.deepEqual(
      fixture.calls.map(call => [call.period.start, call.period.end]),
      [['2026-01-01T23:55:00.000Z', '2026-01-02T00:00:00.000Z']]
    );
  });

  test('keeps distinct elapsed periods across the repeated DST hour', async () => {
    const fixture = subdayProducerFixture({
      anchor: '2026-11-01T04:00:00.000Z',
      periodMilliseconds: 3_600_000,
      sourceTimezone: 'America/New_York',
    });
    const configuration = await fixture.install();
    await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-11-01T06:00:00.000Z'),
    });
    await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-11-01T07:00:00.000Z'),
    });
    assert.deepEqual(
      fixture.calls.map(call => [call.period.start, call.period.end]),
      [
        ['2026-11-01T05:00:00.000Z', '2026-11-01T06:00:00.000Z'],
        ['2026-11-01T06:00:00.000Z', '2026-11-01T07:00:00.000Z'],
      ]
    );
  });

  test('shares the exact obligation lease with the ordinary worker and retries a failed attempt', async () => {
    let releaseFirstExecution;
    const firstExecution = new Promise(resolve => {
      releaseFirstExecution = resolve;
    });
    const fixture = subdayProducerFixture({
      beforeExecute: async (_input, callNumber) => {
        if (callNumber === 1) await firstExecution;
        if (callNumber === 2) throw new Error('source stopped during the period attempt');
      },
    });
    const configuration = await fixture.install();
    const now = new Date('2026-01-01T00:05:01.000Z');
    const latest = fixture.producer.runLatestClosedPeriod({ configurationId: configuration.configurationId, now });
    while (fixture.calls.length === 0) await new Promise(resolve => setImmediate(resolve));
    const overlapping = await fixture.producer.runWorker({ now: () => now, maxIterations: 1 });
    assert.equal(overlapping.claimed, 0, 'runCycle workers use the same period lease');
    releaseFirstExecution();
    assert.equal((await latest).revisionsCommitted, 1);

    const nextNow = new Date('2026-01-01T00:10:01.000Z');
    const failed = await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: nextNow,
    });
    assert.equal(failed.failed, 1);
    assert.equal((await fixture.store.listObligations()).length, 3);
    const retry = await fixture.producer.runLatestClosedPeriod({
      configurationId: configuration.configurationId,
      now: new Date('2026-01-01T00:10:31.000Z'),
    });
    assert.equal(retry.revisionsCommitted, 1);
    assert.equal((await fixture.store.listObligations()).length, 3, 'a failed attempt retries the same period');
  });
});
