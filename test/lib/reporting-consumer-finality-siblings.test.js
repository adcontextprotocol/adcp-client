/**
 * A seller can hold two obligations for one account, report and period that
 * differ only in `required_finality`: a provisional (snapshot) feed and an
 * official feed. A revision does not name its obligation
 * (`core/reporting-revision.json`), so the buyer joins revisions by logical
 * slice — and both obligations share one slice.
 *
 * Each obligation must still read its own revision: `complete` requires "a
 * published revision at required_finality" (`core/reporting-obligation.json`),
 * and `revision_missing` means "no required revision was available"
 * (`core/reporting-consumer-status.json`). Before the fix, the official
 * revision became the current revision of the snapshot obligation too, failed
 * its finality check, and the buyer superseded the snapshot obligation's
 * `received` with `revision_missing`.
 */
const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const {
  createReportingDeliveryHandler,
  createReportingProducer,
  createReportingStatusHandler,
  createSyncReportingStatusHandler,
} = require('../../dist/lib/reporting/ledger/index.js');
const {
  createInlineReportingSourceExecutor,
  redactedReportingSourceOfferingV1,
  redactedReportingSourceRequestV1,
} = require('../../dist/lib/reporting/source/index.js');
const { evaluateReportingLedger, reconcileReporting } = require('../../dist/lib/reporting/reconciliation.js');
const { reconcileReportingCoreV1 } = require('../../dist/lib/reporting/core-reconciliation.js');
const { MemoryLedgerStore } = require('../helpers/memory-reporting-ledger-store.js');

const DAY = 86_400_000;
const HOUR = 3_600_000;
const RECOVERY_SECONDS = 3_600;
const SNAPSHOT_SLA_SECONDS = 3_600;
const OFFICIAL_SLA_SECONDS = 6 * 3_600;
const FINALITY_POLICY = { policyId: 'fixture-source-final', basis: 'source_final' };

function authoritativeOffering() {
  const { cadence, ...base } = structuredClone(redactedReportingSourceOfferingV1);
  return {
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
}

/**
 * One SDK seller ledger holding a snapshot generation and an official
 * generation for the same report, account, media buys and period. Each
 * generation has its own producer and source; they share the store, so the
 * buyer sees one ledger with both obligations.
 */
async function harness({ official = true } = {}) {
  const store = new MemoryLedgerStore();
  const request = redactedReportingSourceRequestV1();
  const anchor = Date.parse(request.period.start);
  const rows = [{ media_buy_id: 'fixture-media-buy', impressions: 3, spend: '1.2500' }];
  const officialRows = [{ media_buy_id: 'fixture-media-buy', impressions: 4, spend: '1.5000' }];

  const snapshotProducer = createReportingProducer({
    store,
    source: createInlineReportingSourceExecutor(() => rows, redactedReportingSourceOfferingV1),
    offerings: [redactedReportingSourceOfferingV1],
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
      anchor: request.period.start,
      periodMilliseconds: DAY,
      deliverySlaMilliseconds: slaSeconds * 1_000,
      recoveryWindowMilliseconds: RECOVERY_SECONDS * 1_000,
    },
    sourceSettings: request.sourceSettings,
    contract: request.contract,
  });
  await snapshotProducer.installConfiguration({
    ...generation('pacing-snapshot', SNAPSHOT_SLA_SECONDS),
    offeringId: redactedReportingSourceOfferingV1.offeringId,
    requiredFinality: 'snapshot',
  });

  let officialProducer;
  if (official) {
    const offering = authoritativeOffering();
    officialProducer = createReportingProducer({
      store,
      source: createInlineReportingSourceExecutor(
        (slice, context) => ({
          reporting_period: { start: slice.start_date, end: slice.end_date },
          currency: context.sourceSettings.currency,
          reporting_rows: officialRows,
          is_final: true,
        }),
        offering
      ),
      offerings: [offering],
      contact: { name: 'Reporting operations' },
    });
    await officialProducer.installConfiguration({
      ...generation('billing-official', OFFICIAL_SLA_SECONDS),
      offeringId: offering.offeringId,
      requiredFinality: 'official',
      finalityPolicy: { ...FINALITY_POLICY, sourceSignal: 'get_media_buy_delivery.is_final' },
    });
  }
  // The install clock is later than the fixture period; move the immutable
  // generations to a controlled period without changing their semantics.
  for (const configuration of store.configurations.values()) {
    configuration.installedAt = new Date(anchor).toISOString();
  }

  const context = { account: { account_id: request.account.account_id }, sessionKey: 'buyer-1' };
  const resolveConsumerId = ctx => `session:${ctx.sessionKey}`;
  const getReportingStatus = createReportingStatusHandler(store, { resolveConsumerId });
  const getMediaBuyDelivery = createReportingDeliveryHandler(store);
  const syncReportingStatus = createSyncReportingStatusHandler(store, { resolveConsumerId });
  const reads = [];
  const client = {
    getReportingStatus: params => getReportingStatus(params, context),
    getMediaBuyDelivery: (params, options) => {
      reads.push({ revisionId: params.reporting_revision_id, reportingObligation: options?.reportingObligation });
      // The obligation is local context; the wire request is unchanged.
      assert.deepEqual(Object.keys(params).sort(), ['account', 'pagination', 'reporting_revision_id']);
      return getMediaBuyDelivery(params, context);
    },
    syncReportingStatus: params => syncReportingStatus(params, context),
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
    periodStart: new Date(anchor).toISOString(),
    periodEnd: new Date(anchor + DAY).toISOString(),
    automatedRecoveryWindowSeconds: RECOVERY_SECONDS,
    ...overrides,
  });
  const expected = [
    // The pacing feed's generation pins no official finality rule: it never
    // accepts an official revision as its own.
    expectedFor('pacing-snapshot', { requiredFinality: 'snapshot', deliverySlaSeconds: SNAPSHOT_SLA_SECONDS }),
    ...(official
      ? [
          expectedFor('billing-official', {
            requiredFinality: 'official',
            deliverySlaSeconds: OFFICIAL_SLA_SECONDS,
            officialFinality: FINALITY_POLICY,
          }),
        ]
      : []),
  ];

  return {
    store,
    request,
    anchor,
    snapshotProducer,
    officialProducer,
    client,
    reads,
    expected,
    observeAt(ms) {
      store.ledgerAsOf = new Date(ms).toISOString();
    },
    reconcile(now) {
      return reconcileReporting({
        client,
        request: { account: request.account },
        expectedPeriods: expected,
        now: new Date(now),
        inspect: async () => ({ rowCount: 0, controlTotals: [] }),
      });
    },
    obligationFor(deliveryConfigId) {
      return [...store.obligations.values()].find(value => value.delivery_config_id === deliveryConfigId);
    },
  };
}

/** Both obligations planned and both revisions published; returns the buyer's loaded ledger. */
async function publishedSiblings() {
  const seller = await harness();
  const end = seller.anchor + DAY;
  await seller.snapshotProducer.planObligations(new Date(end).toISOString());
  await seller.snapshotProducer.runWorker({ now: () => new Date(end + HOUR), maxIterations: 2 });
  await seller.officialProducer.runWorker({ now: () => new Date(end + 7 * HOUR), maxIterations: 2 });
  const at = end + 8 * HOUR;
  seller.observeAt(at);
  const { ledger } = await seller.reconcile(at);
  assert.equal(ledger.obligations.length, 2);
  assert.equal(ledger.revisions.length, 2);
  return { ...seller, ledger, at };
}

const planFor = (result, deliveryConfigId) =>
  result.consumerStatuses.find(plan => plan.deliveryConfigId === deliveryConfigId);
const obligationResultFor = (result, obligation) =>
  result.obligations.find(value => value.reportingObligationId === obligation.reporting_obligation_id);

describe('snapshot and official obligations for one slice', () => {
  test('each obligation reads and acknowledges its own revision, and the snapshot one is never revision_missing', async () => {
    const seller = await harness();
    const end = seller.anchor + DAY;
    await seller.snapshotProducer.planObligations(new Date(end).toISOString());
    const snapshotObligation = seller.obligationFor('pacing-snapshot');
    const officialObligation = seller.obligationFor('billing-official');
    assert.ok(snapshotObligation && officialObligation);

    // The pacing feed publishes at its expected_at; the official close is not due yet.
    const snapshotRun = await seller.snapshotProducer.runWorker({ now: () => new Date(end + HOUR), maxIterations: 2 });
    assert.equal(snapshotRun.revisionsCommitted, 1);
    const [snapshotRevision] = await seller.store.listRevisions(snapshotObligation.reporting_obligation_id);
    assert.equal(snapshotRevision.finality, 'snapshot');

    seller.observeAt(end + 2 * HOUR);
    const early = await seller.reconcile(end + 2 * HOUR);
    assert.deepEqual(early.failedConsumerStatuses, []);
    assert.deepEqual(
      early.postedConsumerStatuses.map(plan => [plan.deliveryConfigId, plan.consumerStatus, plan.reportingRevisionId]),
      [['pacing-snapshot', 'received', snapshotRevision.reporting_revision_id]]
    );
    // The official obligation has no official revision; the snapshot is not its own.
    assert.equal(planFor(early, 'billing-official').consumerStatus, 'revision_missing');
    assert.equal(planFor(early, 'billing-official').reportingRevisionId, undefined);
    assert.ok(obligationResultFor(early, officialObligation).reasons.includes('MISSING_CURRENT_REVISION'));

    // The official close publishes.
    const officialRun = await seller.officialProducer.runWorker({
      now: () => new Date(end + 7 * HOUR),
      maxIterations: 2,
    });
    assert.equal(officialRun.revisionsCommitted, 1);
    const [officialRevision] = await seller.store.listRevisions(officialObligation.reporting_obligation_id);
    assert.equal(officialRevision.finality, 'official');

    // Both obligations are past their consumer-status deadline, so a wrong
    // revision_missing would be posted now.
    seller.reads.length = 0;
    seller.observeAt(end + 8 * HOUR);
    const late = await seller.reconcile(end + 8 * HOUR);
    assert.deepEqual(late.failedConsumerStatuses, []);
    assert.equal(late.ledger.revisions.length, 2, 'the buyer sees both revisions in the one slice');

    const snapshotPlan = planFor(late, 'pacing-snapshot');
    assert.equal(snapshotPlan.consumerStatus, 'received');
    assert.equal(snapshotPlan.reportingRevisionId, snapshotRevision.reporting_revision_id);
    assert.equal(snapshotPlan.suppressed, 'unchanged', 'the earlier received stands');
    assert.deepEqual(
      late.postedConsumerStatuses.map(plan => [plan.deliveryConfigId, plan.consumerStatus, plan.reportingRevisionId]),
      [['billing-official', 'received', officialRevision.reporting_revision_id]]
    );
    assert.equal(
      late.postedConsumerStatuses[0].observedRevisionContentSha256,
      officialRevision.wireRevision.revision_content_sha256
    );

    // Each obligation's selection is its own revision, with complete history.
    for (const [obligation, revision] of [
      [snapshotObligation, snapshotRevision],
      [officialObligation, officialRevision],
    ]) {
      const selected = obligationResultFor(late, obligation);
      assert.equal(selected.reportingRevisionId, revision.reporting_revision_id);
      for (const reason of [
        'ASSOCIATED_HISTORY_INCOMPLETE',
        'EXPECTED_FINALITY_POLICY_MISMATCH',
        'FINALITY_NOT_MET',
        'AMBIGUOUS_REVISION_CHAIN',
        'REVISION_PREDECESSOR_MISSING',
      ]) {
        assert.ok(!selected.reasons.includes(reason), `${obligation.delivery_config_id}: ${reason}`);
      }
    }

    // Every read names the obligation it is for, and each revision is read
    // only for its own obligation.
    const readFor = (revision, obligation) => ({
      revisionId: revision.reporting_revision_id,
      reportingObligation: {
        reportingObligationId: obligation.reporting_obligation_id,
        deliveryConfigId: obligation.delivery_config_id,
        deliveryConfigVersion: 1,
      },
    });
    assert.deepEqual(
      [...seller.reads].sort((left, right) => left.revisionId.localeCompare(right.revisionId)),
      [readFor(snapshotRevision, snapshotObligation), readFor(officialRevision, officialObligation)].sort(
        (left, right) => left.revisionId.localeCompare(right.revisionId)
      )
    );

    // The seller's chains: one received per obligation, nothing superseded.
    const statements = seller.store.consumerStatements.map(item => [
      item.delivery_config_id,
      item.consumer_status,
      item.reporting_revision_id,
    ]);
    assert.deepEqual(statements, [
      ['pacing-snapshot', 'received', snapshotRevision.reporting_revision_id],
      ['billing-official', 'received', officialRevision.reporting_revision_id],
    ]);
    assert.ok(!statements.some(([, status]) => status === 'revision_missing'));

    // And it stays said.
    const again = await seller.reconcile(end + 9 * HOUR);
    assert.deepEqual(again.postedConsumerStatuses, []);
    assert.equal(planFor(again, 'pacing-snapshot').suppressed, 'unchanged');
    assert.equal(planFor(again, 'billing-official').suppressed, 'unchanged');
  });

  test('a seller that fans one chain out to both obligations: each still reads the head at its own finality', async () => {
    const seller = await publishedSiblings();
    // `core/reporting-revision.json`: one canonical revision may fan out to many
    // obligations. Model that seller: the official close names the snapshot it
    // replaces, and both obligations count the whole slice.
    const ledger = structuredClone(seller.ledger);
    const snapshot = ledger.revisions.find(item => item.finality === 'snapshot');
    const official = ledger.revisions.find(item => item.finality === 'official');
    official.supersedes_reporting_revision_id = snapshot.reporting_revision_id;
    for (const obligation of ledger.obligations) obligation.revision_count = 2;

    const result = evaluateReportingLedger(ledger, seller.expected, new Date(seller.at));
    for (const [finality, revision] of [
      ['snapshot', snapshot],
      ['official', official],
    ]) {
      const obligation = ledger.obligations.find(item => item.required_finality === finality);
      const selected = obligationResultFor(result, obligation);
      assert.equal(selected.reportingRevisionId, revision.reporting_revision_id, finality);
      for (const reason of [
        'REVISION_PREDECESSOR_MISSING',
        'ASSOCIATED_HISTORY_INCOMPLETE',
        'AMBIGUOUS_REVISION_CHAIN',
      ]) {
        assert.ok(!selected.reasons.includes(reason), `${finality}: ${reason}`);
      }
    }
    assert.equal(planFor(result, 'pacing-snapshot').reportingRevisionId, snapshot.reporting_revision_id);
    assert.equal(planFor(result, 'pacing-snapshot').consumerStatus, 'received');
  });

  test('with no sibling, an official close still takes precedence for a snapshot obligation', async () => {
    const seller = await publishedSiblings();
    // The same slice owned by the snapshot obligation alone, whose chain closes
    // officially and whose generation pins the official finality rule.
    const ledger = structuredClone(seller.ledger);
    const snapshotObligation = ledger.obligations.find(item => item.required_finality === 'snapshot');
    ledger.obligations = [snapshotObligation];
    snapshotObligation.revision_count = 2;
    const snapshot = ledger.revisions.find(item => item.finality === 'snapshot');
    const official = ledger.revisions.find(item => item.finality === 'official');
    official.supersedes_reporting_revision_id = snapshot.reporting_revision_id;
    const expected = [{ ...seller.expected[0], officialFinality: FINALITY_POLICY }];

    const result = evaluateReportingLedger(ledger, expected, new Date(seller.at));
    const selected = obligationResultFor(result, snapshotObligation);
    assert.equal(selected.reportingRevisionId, official.reporting_revision_id);
    assert.ok(!selected.reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE'));
    assert.ok(!selected.reasons.includes('EXPECTED_FINALITY_POLICY_MISMATCH'));
    assert.equal(planFor(result, 'pacing-snapshot').reportingRevisionId, official.reporting_revision_id);
  });

  test('the Core reconciler joins each obligation to its own finality', async () => {
    const seller = await harness();
    const end = seller.anchor + DAY;
    await seller.snapshotProducer.planObligations(new Date(end).toISOString());
    await seller.snapshotProducer.runWorker({ now: () => new Date(end + HOUR), maxIterations: 2 });
    await seller.officialProducer.runWorker({ now: () => new Date(end + 7 * HOUR), maxIterations: 2 });
    seller.observeAt(end + 8 * HOUR);
    const page = await seller.client.getReportingStatus({
      account: seller.request.account,
      view: 'periods',
      period: { start: new Date(seller.anchor).toISOString(), end: new Date(end).toISOString() },
      pagination: { max_results: 100 },
    });
    assert.equal(page.periods.length, 2);
    assert.equal(page.revisions.length, 2);

    const result = reconcileReportingCoreV1({
      obligations: page.periods,
      revisions: page.revisions,
      scope: { closed: true, coverageComplete: true, recordsComplete: true },
      clocks: { ledgerAsOf: page.ledger_as_of, automatedRecoveryWindowSeconds: RECOVERY_SECONDS },
    });
    const byFinality = Object.fromEntries(
      page.periods.map(period => [
        period.required_finality,
        result.obligations.find(value => value.reportingObligationId === period.reporting_obligation_id),
      ])
    );
    const revisionOf = finality => page.revisions.find(revision => revision.finality === finality);
    assert.deepEqual(byFinality.snapshot.reportingRevisionIds, [revisionOf('snapshot').reporting_revision_id]);
    assert.deepEqual(byFinality.official.reportingRevisionIds, [revisionOf('official').reporting_revision_id]);
    assert.equal(byFinality.snapshot.satisfied, true);
    assert.equal(byFinality.official.satisfied, true);
  });

  test('one obligation per slice selects, reads and posts exactly as before', async () => {
    const seller = await harness({ official: false });
    const end = seller.anchor + DAY;
    await seller.snapshotProducer.planObligations(new Date(end).toISOString());
    const obligation = seller.obligationFor('pacing-snapshot');
    await seller.snapshotProducer.runWorker({ now: () => new Date(end + HOUR), maxIterations: 2 });
    const [revision] = await seller.store.listRevisions(obligation.reporting_obligation_id);

    seller.observeAt(end + 3 * HOUR);
    const result = await seller.reconcile(end + 3 * HOUR);
    assert.deepEqual(result.failedConsumerStatuses, []);
    assert.deepEqual(
      result.postedConsumerStatuses.map(plan => [plan.consumerStatus, plan.reportingRevisionId]),
      [['received', revision.reporting_revision_id]]
    );
    assert.equal(obligationResultFor(result, obligation).reportingRevisionId, revision.reporting_revision_id);
    assert.ok(!obligationResultFor(result, obligation).reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE'));
    assert.deepEqual(seller.reads, [
      {
        revisionId: revision.reporting_revision_id,
        reportingObligation: {
          reportingObligationId: obligation.reporting_obligation_id,
          deliveryConfigId: 'pacing-snapshot',
          deliveryConfigVersion: 1,
        },
      },
    ]);
  });
});
