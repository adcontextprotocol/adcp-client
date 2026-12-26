const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const {
  AgentClient,
  buildReportingAdjustmentReceipt,
  buildReportingReceipt,
  canonicalJsonSha256,
  createHttpsReportingResourceReader,
  createReportingManifestInspector,
  evaluateReportingLedger,
  loadReportingLedger,
  loadReportingLedgerVerificationScope,
  reconcileReporting,
  ReportingClient,
  ReportingInspectionError,
  ReportingReconciliationError,
  withMCPConnectionScope,
} = require('@adcp/sdk');
const { TOOL_RESPONSE_SCHEMAS, getCanonicalToolValidator } = require('@adcp/sdk/schemas');
const { startRefusingSeller } = require('./helpers/reporting-refusal-seller.js');

test('verification reads one configuration and period from a larger account window', async () => {
  const requested = [];
  const client = {
    async getReportingStatus(request) {
      requested.push(request);
      const page = response();
      page.ledger_snapshot_id = 'verification-snapshot';
      page.ledger_as_of = '2026-09-02T00:01:00Z';
      page.pagination.total_count = 3;
      return page;
    },
  };
  const ledger = await loadReportingLedgerVerificationScope(
    client,
    { account: { account_id: 'account-1' } },
    { accountId: 'account-1', ledgerSnapshotId: 'previous-snapshot', ledgerAsOf: '2026-09-02T00:00:00Z' },
    { deliveryConfigId: 'billing-feed', period: { start: period.start, end: period.end } },
    { maxPages: 12, maxLoadMs: 15_000 }
  );
  assert.equal(requested.length, 1);
  assert.deepEqual(requested[0].delivery_config_ids, ['billing-feed']);
  assert.deepEqual(requested[0].period, { start: period.start, end: period.end });
  assert.equal(ledger.ledgerSnapshotId, 'verification-snapshot');
  assert.equal(ledger.obligations.length, 1);
});

for (const [name, previous] of [
  [
    'a different account',
    { accountId: 'account-2', ledgerSnapshotId: 'previous-snapshot', ledgerAsOf: '2026-09-02T00:00:00Z' },
  ],
  [
    'a reused snapshot',
    { accountId: 'account-1', ledgerSnapshotId: 'snapshot-before-receipt', ledgerAsOf: '2026-09-02T00:00:00Z' },
  ],
  [
    'an earlier ledger timestamp',
    { accountId: 'account-1', ledgerSnapshotId: 'previous-snapshot', ledgerAsOf: '2026-09-02T00:00:07Z' },
  ],
]) {
  test(`verification rejects ${name}`, async () => {
    const client = {
      async getReportingStatus() {
        return response();
      },
    };
    await assert.rejects(
      loadReportingLedgerVerificationScope(
        client,
        { account: { account_id: 'account-1' } },
        previous,
        { deliveryConfigId: 'billing-feed', period: { start: period.start, end: period.end } },
        { maxPages: 12, maxLoadMs: 15_000 }
      ),
      error => error.code === 'SNAPSHOT_CHANGED'
    );
  });
}

for (const [name, ledgerAsOf, advances] of [
  ['equal within one millisecond', '2026-09-02T00:00:00.000900Z', false],
  ['reversed within one millisecond', '2026-09-02T00:00:00.000100Z', false],
  ['advanced within one millisecond', '2026-09-02T00:00:00.000901Z', true],
  ['advanced with a bare offset', '2026-09-02T00:00:00.000901+00', true],
]) {
  test(`verification ${advances ? 'accepts' : 'rejects'} ${name} timestamp`, async () => {
    const client = {
      async getReportingStatus() {
        const page = response();
        page.ledger_as_of = ledgerAsOf;
        return page;
      },
    };
    const load = loadReportingLedgerVerificationScope(
      client,
      { account: { account_id: 'account-1' } },
      { accountId: 'account-1', ledgerSnapshotId: 'previous-snapshot', ledgerAsOf: '2026-09-02T00:00:00.000900Z' },
      { deliveryConfigId: 'billing-feed', period: { start: period.start, end: period.end } },
      { maxPages: 12, maxLoadMs: 15_000 }
    );
    if (advances) {
      assert.equal((await load).ledgerAsOf, ledgerAsOf);
    } else {
      await assert.rejects(load, error => error.code === 'SNAPSHOT_CHANGED');
    }
  });
}

test('verification refuses an invalid previous calendar instant', async () => {
  const client = {
    async getReportingStatus() {
      return response();
    },
  };
  await assert.rejects(
    loadReportingLedgerVerificationScope(
      client,
      { account: { account_id: 'account-1' } },
      { accountId: 'account-1', ledgerSnapshotId: 'previous-snapshot', ledgerAsOf: '2026-02-30T00:00:00Z' },
      { deliveryConfigId: 'billing-feed', period: { start: period.start, end: period.end } },
      { maxPages: 12, maxLoadMs: 15_000 }
    ),
    TypeError
  );
});

const period = {
  start: '2026-08-01T00:00:00Z',
  end: '2026-09-01T00:00:00Z',
  source_timezone: 'UTC',
};
const coverage = {
  status: 'full',
  evaluated_at: period.end,
  media_buy_ids: ['buy-1', 'buy-2'],
  fully_covered_media_buy_ids: ['buy-1', 'buy-2'],
  partially_covered_media_buy_ids: [],
  unsupported_media_buy_ids: [],
  unknown_media_buy_ids: [],
  package_ids: ['package-1', 'package-2'],
  covered_package_ids: ['package-1', 'package-2'],
  unsupported_package_ids: [],
  unknown_package_ids: [],
  limitations: [],
};
const totals = [
  { name: 'impressions', value: '4200', value_type: 'integer', unit: 'impressions' },
  { name: 'spend', value: '7000.00', value_type: 'decimal', unit: 'USD' },
];
const digest = {
  algorithm: 'sha256',
  value: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  canonicalization_id: 'rows-v1',
  canonicalization_uri: 'https://schemas.example/canonicalization/rows-v1.json',
  canonicalization_sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
};
const revision = {
  reporting_revision_id: 'revision-august-official',
  revision_content_sha256: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  report_definition_id: 'billing-v1',
  report_definition_uri: 'https://schemas.example/report-definitions/billing-v1.json',
  report_definition_sha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
  reporting_profile: 'billing-v1',
  schema_version: '1',
  schema_uri: 'https://schemas.example/billing-v1.json',
  schema_sha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
  schema_ref_policy: 'local_fragment_only',
  account_id: 'account-1',
  media_buy_ids: ['buy-1', 'buy-2'],
  coverage: structuredClone(coverage),
  period,
  finality: 'official',
  finality_basis: 'contractual_cutoff',
  finality_policy_id: 'billing-close-v1',
  finalized_at: '2026-09-02T00:00:00Z',
  observed_at: '2026-09-02T00:00:00Z',
  data_through: '2026-09-01T00:00:00Z',
  data_through_precision: 'exact',
  row_count: 7,
  control_totals: totals,
  canonical_content_digest: digest,
  created_at: '2026-09-02T00:00:00Z',
};

function obligation(id = 'obligation-billing') {
  return {
    reporting_obligation_id: id,
    delivery_config_id: 'billing-feed',
    delivery_config_version: 1,
    report_definition_id: 'billing-v1',
    feed_purpose: 'billing',
    reporting_profile: 'billing-v1',
    account_id: 'account-1',
    media_buy_ids: ['buy-1', 'buy-2'],
    scope_resolved_at: period.end,
    coverage: structuredClone(coverage),
    period,
    expected_at: '2026-09-02T00:00:00Z',
    schedule: {
      period_duration: 'P1M',
      alignment: 'billing_cycle',
      period_anchor: '2026-01-01T00:00:00Z',
      period_timezone: 'UTC',
      delivery_sla: 'P1D',
    },
    destination_ref: `destination-${id}`,
    required_finality: 'official',
    reconciliation_mode: 'consumer_receipt',
    reconciliation_status: 'pending',
    health: 'waiting',
    production_status: 'published',
    revision_count: 1,
    materialization_count: 1,
    successful_materialization_count: 1,
    receipt_count: 0,
    accepted_receipt_count: 0,
    issues: [],
    resource_retained_until: '2026-12-01T00:00:00Z',
  };
}

function expectedPeriod(overrides = {}) {
  return {
    deliveryConfigId: 'billing-feed',
    deliveryConfigVersion: 1,
    reportDefinitionId: 'billing-v1',
    feedPurpose: 'billing',
    reportingProfile: 'billing-v1',
    mediaBuyIds: ['buy-1', 'buy-2'],
    destinationRef: 'destination-obligation-billing',
    deliveryMethod: 'dataset_share',
    requiredFinality: 'official',
    reconciliationMode: 'consumer_receipt',
    coverageRequirement: 'full',
    coverage: {
      status: coverage.status,
      media_buy_ids: coverage.media_buy_ids,
      fully_covered_media_buy_ids: coverage.fully_covered_media_buy_ids,
      partially_covered_media_buy_ids: coverage.partially_covered_media_buy_ids,
      unsupported_media_buy_ids: coverage.unsupported_media_buy_ids,
      unknown_media_buy_ids: coverage.unknown_media_buy_ids,
      package_ids: coverage.package_ids,
      covered_package_ids: coverage.covered_package_ids,
      unsupported_package_ids: coverage.unsupported_package_ids,
      unknown_package_ids: coverage.unknown_package_ids,
    },
    reportDefinitionUri: revision.report_definition_uri,
    reportDefinitionSha256: revision.report_definition_sha256,
    schemaVersion: revision.schema_version,
    schemaUri: revision.schema_uri,
    schemaSha256: revision.schema_sha256,
    schemaDialect: revision.schema_dialect,
    schemaRefPolicy: revision.schema_ref_policy,
    officialFinality: {
      policyId: revision.finality_policy_id,
      basis: revision.finality_basis,
    },
    verificationProfile: 'canonical_digest',
    canonicalization: {
      id: digest.canonicalization_id,
      uri: digest.canonicalization_uri,
      sha256: digest.canonicalization_sha256,
      primaryKeys: ['media_buy_id'],
    },
    periodStart: period.start,
    periodEnd: period.end,
    ...overrides,
  };
}

function materialization(id = 'materialization-billing', obligationId = 'obligation-billing') {
  return {
    reporting_materialization_id: id,
    reporting_revision_id: revision.reporting_revision_id,
    reporting_obligation_id: obligationId,
    delivery_config_id: 'billing-feed',
    delivery_config_version: 1,
    destination_ref: `destination-${obligationId}`,
    feed_purpose: 'billing',
    method: 'dataset_share',
    transport: 'delta_sharing',
    attempt: 1,
    status: 'available',
    ready_at: '2026-09-02T00:00:05Z',
    resource: {
      resource_ref: `resource-${id}`,
      kind: 'dataset',
      location: 'share.billing',
      native_version_ref: 'version-42',
      immutability: 'native_version',
      expires_at: '2026-12-01T00:00:00Z',
    },
    verification: {
      verified_at: '2026-09-02T00:00:05Z',
      verification_path: 'representative_consumer',
      verification_profile: 'canonical_digest',
      row_count: 7,
      control_totals: totals,
      canonical_content_digest: digest,
    },
    created_at: '2026-09-02T00:00:01Z',
  };
}

function reportingAdjustment(overrides = {}) {
  const unsigned = {
    reporting_adjustment_id: 'adjustment-august-1',
    adjusts_reporting_revision_id: revision.reporting_revision_id,
    reason_code: 'late_attribution',
    accounting_period: { start: period.start, end: period.end },
    control_total_deltas: [{ name: 'impressions', value: '12', value_type: 'integer', unit: 'impressions' }],
    correction_observed_at: '2026-09-02T01:00:00Z',
    created_at: '2026-09-02T01:00:01Z',
    ...overrides,
  };
  return { ...unsigned, canonical_adjustment_sha256: canonicalJsonSha256(unsigned) };
}

function response(receipts = []) {
  const item = obligation();
  if (receipts.length) {
    item.reconciliation_status = 'accepted';
    item.health = 'complete';
    item.receipt_count = 1;
    item.accepted_receipt_count = 1;
  }
  return {
    status: 'completed',
    view: 'periods',
    ledger_snapshot_id: receipts.length ? 'snapshot-after-receipt' : 'snapshot-before-receipt',
    ledger_as_of: receipts.length ? '2026-09-02T00:01:01Z' : '2026-09-02T00:00:06Z',
    account_id: 'account-1',
    scope: {
      period_start: period.start,
      period_end: period.end,
      scope_closed: true,
      media_buy_ids: ['buy-1', 'buy-2'],
      all_accessible_media_buys: true,
      delivery_config_generations: [
        { delivery_config_id: 'billing-feed', delivery_config_version: 1, feed_purpose: 'billing' },
      ],
      feed_purposes: ['billing'],
      finality: ['official'],
      ledger_retained_from: '2026-07-01T00:00:00Z',
      coverage_complete: true,
    },
    periods: [item],
    revisions: [structuredClone(revision)],
    materializations: [structuredClone(materialization())],
    receipts,
    pagination: { has_more: false, total_count: 3 + receipts.length },
  };
}

function officialHistory({
  requiredFinality = 'official',
  officialArtifact = true,
  linked = false,
  reversed = false,
  singleOfficial = false,
} = {}) {
  const raw = response();
  const expected = expectedPeriod({ requiredFinality });
  const item = raw.periods[0];
  item.required_finality = requiredFinality;
  raw.scope.finality = ['snapshot', 'official'];
  raw.ledger_as_of = '2026-09-02T00:02:00Z';
  const official = raw.revisions[0];
  const snapshot = {
    ...structuredClone(official),
    reporting_revision_id: 'revision-august-snapshot',
    finality: 'snapshot',
    observed_at: period.end,
    created_at: period.end,
  };
  delete snapshot.finality_basis;
  delete snapshot.finality_policy_id;
  delete snapshot.finalized_at;
  if (linked) official.supersedes_reporting_revision_id = snapshot.reporting_revision_id;
  const officialMaterialization = raw.materializations[0];
  raw.revisions = singleOfficial ? [official] : [snapshot, official];
  raw.materializations = singleOfficial
    ? [officialMaterialization]
    : [
        {
          ...structuredClone(officialMaterialization),
          reporting_materialization_id: 'materialization-snapshot',
          reporting_revision_id: snapshot.reporting_revision_id,
        },
        ...(officialArtifact ? [officialMaterialization] : []),
      ];
  raw.receipts = raw.materializations.map((artifact, index) =>
    buildReportingReceipt(
      {
        obligation: item,
        revision: raw.revisions.find(candidate => candidate.reporting_revision_id === artifact.reporting_revision_id),
        materialization: artifact,
        expected,
      },
      { rowCount: 7, controlTotals: structuredClone(totals), canonicalContentDigest: structuredClone(digest) },
      `reporting-receipt-history-${index}`,
      '2026-09-02T00:01:00Z'
    )
  );
  Object.assign(item, {
    revision_count: raw.revisions.length,
    materialization_count: raw.materializations.length,
    successful_materialization_count: raw.materializations.length,
    receipt_count: raw.receipts.length,
    accepted_receipt_count: raw.receipts.length,
    pending_adjustment_count: 0,
    reconciliation_status: officialArtifact ? 'accepted' : 'pending',
    health: officialArtifact ? 'complete' : 'action_required',
    issues: officialArtifact
      ? []
      : [
          {
            issue_id: 'official-receipt-required',
            code: 'RECEIPT_REQUIRED',
            severity: 'action_required',
            responsible_party: 'seller',
            recommended_action: 'contact_seller',
            reporting_obligation_id: item.reporting_obligation_id,
          },
        ],
  });
  if (reversed) for (const key of ['revisions', 'materializations', 'receipts']) raw[key].reverse();
  raw.pagination.total_count =
    raw.periods.length + raw.revisions.length + raw.materializations.length + raw.receipts.length;
  return { raw, expected };
}

function asLedger(raw) {
  return {
    ledgerSnapshotId: raw.ledger_snapshot_id,
    ledgerAsOf: raw.ledger_as_of,
    accountId: raw.account_id,
    scope: raw.scope,
    obligations: raw.periods,
    revisions: raw.revisions,
    materializations: raw.materializations,
    receipts: raw.receipts,
  };
}

const reportingNow = new Date('2026-09-03T00:00:00Z');

function deliveryOnlyPacingObligations(count) {
  return Array.from({ length: count }, (_, index) => {
    const periodStart = new Date(Date.UTC(2026, 0, 1, 0, index * 5)).toISOString();
    const periodEnd = new Date(Date.UTC(2026, 0, 1, 0, (index + 1) * 5)).toISOString();
    const item = {
      ...obligation(`obligation-${index}`),
      period: { start: periodStart, end: periodEnd, source_timezone: 'UTC' },
      scope_resolved_at: periodEnd,
      coverage: { ...structuredClone(coverage), evaluated_at: periodEnd },
      expected_at: periodEnd,
      required_finality: index % 2 === 0 ? 'snapshot' : 'official',
      reconciliation_mode: 'delivery_only',
      reconciliation_status: 'not_required',
      production_status: 'pending',
      revision_count: 0,
      issues: [],
    };
    for (const field of [
      'destination_ref',
      'materialization_count',
      'successful_materialization_count',
      'receipt_count',
      'accepted_receipt_count',
    ]) {
      delete item[field];
    }
    return item;
  });
}

test('matches staging-sized reporting histories with bounded period comparisons', () => {
  const periodCount = 2_000;
  let periodStartReads = 0;
  let consumerStatusPeriodStartReads = 0;
  const obligations = [];
  const consumerStatuses = [];
  const expectedPeriods = [];
  for (let index = 0; index < periodCount; index += 1) {
    const periodStart = new Date(Date.UTC(2025, 0, 1, 0, index * 5)).toISOString();
    const periodEnd = new Date(Date.UTC(2025, 0, 1, 0, (index + 1) * 5)).toISOString();
    const obligationPeriod = { end: periodEnd, source_timezone: 'UTC' };
    Object.defineProperty(obligationPeriod, 'start', {
      enumerable: true,
      get() {
        periodStartReads += 1;
        return periodStart;
      },
    });
    const reportingStatusId = `reporting-status-${index}`;
    obligations.push({
      ...obligation(`obligation-${index}`),
      destination_ref: 'destination-ledger',
      period: obligationPeriod,
      current_consumer_status_id: reportingStatusId,
      scope_resolved_at: periodEnd,
      expected_at: periodEnd,
      revision_count: 0,
      materialization_count: 0,
      successful_materialization_count: 0,
    });
    const consumerStatusPeriod = { end: periodEnd, source_timezone: 'UTC' };
    Object.defineProperty(consumerStatusPeriod, 'start', {
      enumerable: true,
      get() {
        consumerStatusPeriodStartReads += 1;
        return periodStart;
      },
    });
    consumerStatuses.push({
      reporting_status_id: reportingStatusId,
      delivery_config_id: 'billing-feed',
      delivery_config_version: 1,
      report_definition_id: 'billing-v1',
      period: consumerStatusPeriod,
      consumer_status: 'revision_missing',
      status_as_of: periodEnd,
    });
    expectedPeriods.push(
      expectedPeriod({
        destinationRef: 'destination-ledger',
        periodStart,
        periodEnd,
      })
    );
  }
  const raw = response([]);
  const ledger = {
    ...asLedger(raw),
    obligations,
    revisions: [],
    materializations: [],
    consumerStatuses,
  };

  const result = evaluateReportingLedger(ledger, expectedPeriods, reportingNow);

  assert.equal(result.missingExpectedPeriods.length, 0);
  assert.equal(result.consumerStatuses.length, periodCount);
  assert.ok(
    periodStartReads <= periodCount * 20,
    `expected at most ${periodCount * 20} period-start reads, got ${periodStartReads}`
  );
  assert.ok(
    consumerStatusPeriodStartReads <= periodCount * 10,
    `expected at most ${periodCount * 10} consumer-status period-start reads, got ${consumerStatusPeriodStartReads}`
  );
});

test('preserves mixed-finality slice selection and result order', () => {
  const raw = response([]);
  const snapshotObligation = raw.periods[0];
  Object.assign(snapshotObligation, {
    reporting_obligation_id: 'obligation-snapshot',
    required_finality: 'snapshot',
    reconciliation_mode: 'delivery_only',
    reconciliation_status: 'not_required',
    revision_count: 1,
  });
  for (const field of [
    'destination_ref',
    'materialization_count',
    'successful_materialization_count',
    'receipt_count',
    'accepted_receipt_count',
  ]) {
    delete snapshotObligation[field];
  }
  const officialObligation = {
    ...structuredClone(snapshotObligation),
    reporting_obligation_id: 'obligation-official',
    required_finality: 'official',
  };
  const officialRevision = raw.revisions[0];
  const snapshotRevision = {
    ...structuredClone(officialRevision),
    reporting_revision_id: 'revision-august-snapshot',
    finality: 'snapshot',
  };
  delete snapshotRevision.finality_basis;
  delete snapshotRevision.finality_policy_id;
  delete snapshotRevision.finalized_at;
  raw.periods = [snapshotObligation, officialObligation];
  raw.revisions = [snapshotRevision, officialRevision];
  raw.materializations = [];
  raw.pagination.total_count = raw.periods.length + raw.revisions.length;

  const result = evaluateReportingLedger(asLedger(raw), undefined, reportingNow);

  assert.deepEqual(
    result.obligations.map(item => [item.reportingObligationId, item.reportingRevisionId]),
    [
      ['obligation-snapshot', 'revision-august-snapshot'],
      ['obligation-official', 'revision-august-official'],
    ]
  );
  assert.deepEqual(
    result.totalsByRevision.map(item => item.reportingRevisionId),
    ['revision-august-snapshot', 'revision-august-official']
  );
});

test('selects current revisions from 7,000 mixed-finality slices within one event-loop budget', () => {
  const obligations = deliveryOnlyPacingObligations(7_000);
  const raw = response([]);
  const ledger = {
    ...asLedger(raw),
    obligations,
    revisions: [],
    materializations: [],
    receipts: [],
  };

  const startedAt = performance.now();
  const result = evaluateReportingLedger(ledger, undefined, reportingNow);
  const elapsedMilliseconds = performance.now() - startedAt;

  assert.equal(result.obligations.length, obligations.length);
  assert.ok(
    elapsedMilliseconds < 1_000,
    `expected 7,000 obligations in under 1,000ms, took ${elapsedMilliseconds.toFixed(1)}ms`
  );
});

test('yields to the event loop while reconciling a long obligation batch', async () => {
  const raw = response([]);
  raw.periods = deliveryOnlyPacingObligations(512);
  raw.revisions = [];
  raw.materializations = [];
  raw.receipts = [];
  raw.pagination.total_count = raw.periods.length;
  let eventLoopTurnObserved = false;
  const eventLoopTurn = new Promise(resolve =>
    setImmediate(() => {
      eventLoopTurnObserved = true;
      resolve();
    })
  );

  await reconcileReporting({
    client: {
      async getReportingStatus() {
        return raw;
      },
    },
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [],
    inspect: async () => assert.fail('delivery-only obligations must not be inspected'),
    now: reportingNow,
  });

  assert.equal(eventLoopTurnObserved, true);
  await eventLoopTurn;
});

test('preserves declared and inferred consumer-status leaf semantics', () => {
  const statement = (id, overrides = {}) => ({
    reporting_status_id: id,
    delivery_config_id: 'billing-feed',
    delivery_config_version: 1,
    report_definition_id: 'billing-v1',
    period: structuredClone(period),
    consumer_status: 'unreadable',
    failure_code: 'resource_unavailable',
    status_as_of: '2026-09-02T00:00:00Z',
    ...overrides,
  });
  const first = statement('status-first');
  const second = statement('status-second', { supersedes_reporting_status_id: first.reporting_status_id });
  const fork = statement('status-fork');
  const cases = [
    {
      name: 'declared leaf',
      declaredLeafId: first.reporting_status_id,
      consumerStatuses: [first, second],
      expectedSupersedes: first.reporting_status_id,
    },
    {
      name: 'missing declared leaf',
      declaredLeafId: 'status-undisclosed',
      consumerStatuses: [first],
      expectedSupersedes: 'status-undisclosed',
      expectedSuppression: 'leaf_undisclosed',
    },
    {
      name: 'single inferred leaf',
      consumerStatuses: [first, second],
      expectedSupersedes: second.reporting_status_id,
    },
    {
      name: 'fork',
      consumerStatuses: [first, fork],
      expectedSuppression: 'leaf_undisclosed',
    },
  ];

  for (const leafCase of cases) {
    const raw = response([]);
    if (leafCase.declaredLeafId) raw.periods[0].current_consumer_status_id = leafCase.declaredLeafId;
    const result = evaluateReportingLedger(
      { ...asLedger(raw), consumerStatuses: leafCase.consumerStatuses },
      [expectedPeriod({ automatedRecoveryWindowSeconds: 3_600 })],
      reportingNow
    );
    const plan = result.consumerStatuses[0];

    assert.equal(plan.supersedesReportingStatusId, leafCase.expectedSupersedes, leafCase.name);
    assert.equal(plan.suppressed, leafCase.expectedSuppression, leafCase.name);
  }
});

async function evaluateBothWithoutEffects(raw, expected) {
  const before = structuredClone(raw);
  const expectedBefore = structuredClone(expected);
  const effects = [];
  let statusReads = 0;
  const results = await Promise.allSettled([
    Promise.resolve().then(() => evaluateReportingLedger(asLedger(raw), [expected], reportingNow)),
    reconcileReporting({
      client: {
        async getReportingStatus(params, options) {
          statusReads += 1;
          assert.deepEqual(params, {
            account: { account_id: 'account-1' },
            view: 'periods',
            pagination: { max_results: 100 },
          });
          assert.ok(options.signal instanceof AbortSignal);
          return raw;
        },
        async syncReportingReceipts() {
          effects.push('receipt');
          throw new Error('unexpected receipt submission');
        },
      },
      request: { account: { account_id: 'account-1' } },
      expectedPeriods: [expected],
      async inspect(context) {
        effects.push(`inspect:${context.revision.reporting_revision_id}`);
        throw new Error('unexpected inspection');
      },
      now: reportingNow,
    }),
  ]);
  assert.equal(statusReads, 1);
  assert.deepEqual(effects, []);
  assert.deepEqual(raw, before, 'caller-owned history must remain unchanged');
  assert.deepEqual(expected, expectedBefore, 'consumer expectation must remain unchanged');
  assert.equal(results[0].status, results[1].status, 'public APIs must agree');
  if (results[0].status === 'fulfilled') {
    assert.deepEqual(results[0].value.obligations, results[1].value.obligations);
    assert.equal(results[0].value.definitive, results[1].value.definitive);
    assert.deepEqual(results[1].value.submittedReceipts, []);
  } else {
    assert.equal(results[0].reason.code, results[1].reason.code);
  }
  return results;
}

test('unique official takes precedence across complete managed reporting histories', async t => {
  const canonical = getCanonicalToolValidator('get_reporting_status', 'sync', { adcpVersion: '3.2.1' });
  assert.equal(typeof canonical, 'function');
  const cases = [];
  for (const requiredFinality of ['snapshot', 'official']) {
    for (const officialArtifact of [true, false]) {
      for (const linked of [false, true]) {
        for (const reversed of [false, true]) cases.push({ requiredFinality, officialArtifact, linked, reversed });
      }
    }
  }
  cases.push({ requiredFinality: 'official', officialArtifact: true, singleOfficial: true });
  for (const parameters of cases) {
    await t.test(JSON.stringify(parameters), async () => {
      const { raw, expected } = officialHistory(parameters);
      const parsed = TOOL_RESPONSE_SCHEMAS.get_reporting_status.safeParse(raw);
      assert.equal(parsed.success, true, parsed.error?.message);
      assert.equal(canonical(raw), true, JSON.stringify(canonical.errors));
      assert.equal(raw.account_id, 'account-1');
      assert.equal(raw.scope.scope_closed, true);
      assert.equal(raw.scope.coverage_complete, true);
      assert.deepEqual(raw.scope.finality, ['snapshot', 'official']);
      assert.deepEqual(raw.scope.delivery_config_generations, [
        {
          delivery_config_id: 'billing-feed',
          delivery_config_version: 1,
          feed_purpose: 'billing',
        },
      ]);
      const evidenceCount = parameters.singleOfficial || !parameters.officialArtifact ? 1 : 2;
      assert.deepEqual(
        [
          raw.periods[0].revision_count,
          raw.periods[0].materialization_count,
          raw.periods[0].successful_materialization_count,
          raw.periods[0].receipt_count,
          raw.periods[0].accepted_receipt_count,
        ],
        [parameters.singleOfficial ? 1 : 2, evidenceCount, evidenceCount, evidenceCount, evidenceCount]
      );
      assert.deepEqual(raw.pagination, { has_more: false, total_count: 1 + raw.revisions.length + 2 * evidenceCount });
      for (const [key, id] of [
        ['revisions', 'reporting_revision_id'],
        ['materializations', 'reporting_materialization_id'],
        ['receipts', 'reporting_receipt_id'],
      ]) {
        assert.equal(new Set(raw[key].map(item => item[id])).size, raw[key].length);
      }
      for (const item of raw.revisions) {
        for (const key of [
          'account_id',
          'report_definition_id',
          'reporting_profile',
          'media_buy_ids',
          'coverage',
          'period',
        ]) {
          assert.deepEqual(item[key], raw.periods[0][key]);
        }
        assert.ok(Date.parse(item.created_at) <= Date.parse(raw.ledger_as_of));
      }
      for (const artifact of raw.materializations) {
        for (const key of [
          'reporting_obligation_id',
          'delivery_config_id',
          'delivery_config_version',
          'destination_ref',
          'feed_purpose',
        ]) {
          assert.equal(artifact[key], raw.periods[0][key]);
        }
      }
      for (const receipt of raw.receipts) {
        assert.equal(receipt.status, 'accepted');
        const artifact = raw.materializations.find(
          item => item.reporting_materialization_id === receipt.reporting_materialization_id
        );
        assert.equal(receipt.reporting_obligation_id, artifact.reporting_obligation_id);
        assert.equal(receipt.reporting_revision_id, artifact.reporting_revision_id);
        assert.equal(receipt.observed_row_count, 7);
        assert.deepEqual(receipt.observed_control_totals, totals);
        assert.deepEqual(receipt.observed_canonical_content_digest, digest);
        assert.ok(Date.parse(receipt.observed_at) <= Date.parse(raw.ledger_as_of));
      }
      for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
        assert.equal(outcome.status, 'fulfilled', outcome.reason?.message);
        const result = outcome.value;
        assert.equal(result.obligations.length, 1);
        assert.equal(result.obligations[0].reportingRevisionId, revision.reporting_revision_id);
        assert.equal(
          result.obligations[0].reportingMaterializationId,
          parameters.officialArtifact ? 'materialization-billing' : undefined
        );
        assert.equal(result.obligations[0].definitive, parameters.officialArtifact);
        assert.equal(result.definitive, parameters.officialArtifact);
        assert.deepEqual(
          result.obligations[0].reasons,
          parameters.officialArtifact ? [] : ['MISSING_VERIFIED_MATERIALIZATION', 'OBLIGATION_ACTION_REQUIRED']
        );
        assert.deepEqual(
          result.totalsByRevision.map(item => item.reportingRevisionId),
          [revision.reporting_revision_id]
        );
      }
    });
  }
});

test('official precedence preserves ambiguous and corrupt revision history', async t => {
  const variants = [
    [
      'multiple officials',
      raw => {
        raw.revisions.push({ ...structuredClone(raw.revisions[1]), reporting_revision_id: 'second-official' });
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'linked officials',
      raw => {
        raw.revisions.push({
          ...structuredClone(raw.revisions[1]),
          reporting_revision_id: 'second-official',
          supersedes_reporting_revision_id: raw.revisions[1].reporting_revision_id,
        });
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'unlinked snapshot heads',
      raw => {
        raw.revisions.push({ ...structuredClone(raw.revisions[0]), reporting_revision_id: 'second-snapshot' });
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'snapshot fork beside an official',
      raw => {
        raw.revisions[1].supersedes_reporting_revision_id = raw.revisions[0].reporting_revision_id;
        raw.revisions.push({
          ...structuredClone(raw.revisions[0]),
          reporting_revision_id: 'fork-snapshot',
          supersedes_reporting_revision_id: raw.revisions[0].reporting_revision_id,
        });
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'self-cycle beside an official',
      raw => {
        raw.revisions[0].supersedes_reporting_revision_id = raw.revisions[0].reporting_revision_id;
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'snapshot cycle beside an official',
      raw => {
        raw.revisions[0].supersedes_reporting_revision_id = 'cycle-snapshot';
        raw.revisions.push({
          ...structuredClone(raw.revisions[0]),
          reporting_revision_id: 'cycle-snapshot',
          supersedes_reporting_revision_id: raw.revisions[0].reporting_revision_id,
        });
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'superseded terminal official',
      raw => {
        raw.revisions[0].supersedes_reporting_revision_id = raw.revisions[1].reporting_revision_id;
      },
      'AMBIGUOUS_REVISION_CHAIN',
    ],
    [
      'missing predecessor',
      raw => {
        raw.revisions[1].supersedes_reporting_revision_id = 'missing-revision';
      },
      'REVISION_PREDECESSOR_MISSING',
    ],
    [
      'cross-slice predecessor',
      raw => {
        raw.revisions[0].reporting_profile = 'different-profile';
        raw.revisions[1].supersedes_reporting_revision_id = raw.revisions[0].reporting_revision_id;
      },
      'REVISION_CHAIN_SCOPE_MISMATCH',
    ],
  ];
  for (const [name, mutate, reason] of variants) {
    await t.test(name, async () => {
      const { raw, expected } = officialHistory();
      mutate(raw);
      raw.periods[0].revision_count = raw.revisions.length;
      raw.pagination.total_count =
        raw.periods.length + raw.revisions.length + raw.materializations.length + raw.receipts.length;
      for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
        assert.equal(outcome.status, 'fulfilled', outcome.reason?.message);
        assert.equal(outcome.value.definitive, false);
        assert.ok(outcome.value.obligations[0].reasons.includes(reason));
        if (reason === 'AMBIGUOUS_REVISION_CHAIN') {
          assert.equal(outcome.value.obligations[0].reportingRevisionId, undefined);
          assert.equal(outcome.value.obligations[0].reportingMaterializationId, undefined);
        }
        assert.deepEqual(outcome.value.ledger.revisions, raw.revisions);
      }
    });
  }
});

test('unmaterialized official revisions still require an owned logical slice', async t => {
  const variants = [
    [
      'account',
      official => {
        official.account_id = 'other-account';
      },
    ],
    [
      'definition',
      official => {
        official.report_definition_id = 'other-definition';
      },
    ],
    [
      'profile',
      official => {
        official.reporting_profile = 'other-profile';
      },
    ],
    [
      'media buys',
      official => {
        official.media_buy_ids = ['other-buy'];
      },
    ],
    [
      'period',
      official => {
        official.period.start = '2026-08-02T00:00:00Z';
      },
    ],
    [
      'timezone',
      official => {
        official.period.source_timezone = 'America/New_York';
      },
    ],
  ];
  for (const [name, mutate] of variants) {
    await t.test(name, async () => {
      const { raw, expected } = officialHistory({ officialArtifact: false, linked: true });
      mutate(raw.revisions[1]);
      for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason.code, 'LEDGER_GRAPH_INTEGRITY_FAILED');
      }
    });
  }
});

test('official precedence cannot hide a materialization ownership mismatch', async t => {
  for (const [key, value] of [
    ['reporting_obligation_id', 'other-obligation'],
    ['reporting_revision_id', 'other-revision'],
    ['delivery_config_id', 'other-config'],
    ['delivery_config_version', 2],
    ['destination_ref', 'other-destination'],
    ['feed_purpose', 'analytics'],
  ]) {
    await t.test(key, async () => {
      const { raw, expected } = officialHistory();
      raw.materializations[0][key] = value;
      for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason.code, 'LEDGER_GRAPH_INTEGRITY_FAILED');
      }
    });
  }
});

test('official precedence does not relax history counts, finality, or the expected contract', async t => {
  const variants = [
    [
      'revision count',
      raw => {
        raw.periods[0].revision_count += 1;
      },
      'ASSOCIATED_HISTORY_INCOMPLETE',
    ],
    [
      'materialization count',
      raw => {
        raw.periods[0].materialization_count += 1;
      },
      'ASSOCIATED_HISTORY_INCOMPLETE',
    ],
    [
      'receipt count',
      raw => {
        raw.periods[0].receipt_count += 1;
      },
      'ASSOCIATED_HISTORY_INCOMPLETE',
    ],
    [
      'official policy',
      raw => {
        raw.revisions[1].finality_policy_id = 'different-policy';
      },
      'EXPECTED_FINALITY_POLICY_MISMATCH',
    ],
    [
      'official basis',
      raw => {
        raw.revisions[1].finality_basis = 'source_final';
      },
      'EXPECTED_FINALITY_POLICY_MISMATCH',
    ],
    [
      'official time',
      raw => {
        raw.revisions[1].finalized_at = '2026-08-31T00:00:00Z';
      },
      'FINALITY_NOT_MET',
    ],
    [
      'contract',
      raw => {
        raw.revisions[1].schema_sha256 = 'f'.repeat(64);
      },
      'EXPECTED_CONTRACT_MISMATCH',
    ],
    [
      'coverage',
      raw => {
        raw.revisions[1].coverage.covered_package_ids.pop();
      },
      'COVERAGE_SCOPE_MISMATCH',
    ],
  ];
  for (const [name, mutate, reason] of variants) {
    await t.test(name, async () => {
      const { raw, expected } = officialHistory({ requiredFinality: 'snapshot' });
      mutate(raw);
      for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
        assert.equal(outcome.status, 'fulfilled', outcome.reason?.message);
        assert.equal(outcome.value.definitive, false);
        assert.equal(outcome.value.obligations[0].reportingRevisionId, revision.reporting_revision_id);
        assert.ok(outcome.value.obligations[0].reasons.includes(reason));
      }
    });
  }
});

test('an official without an artifact never inspects even an unreceipted snapshot', async () => {
  for (const linked of [false, true]) {
    const { raw, expected } = officialHistory({ officialArtifact: false, linked });
    raw.receipts = [];
    raw.periods[0].receipt_count = 0;
    raw.periods[0].accepted_receipt_count = 0;
    raw.pagination.total_count -= 1;
    for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
      assert.equal(outcome.status, 'fulfilled', outcome.reason?.message);
      assert.equal(outcome.value.definitive, false);
      assert.equal(outcome.value.obligations[0].reportingRevisionId, revision.reporting_revision_id);
      assert.equal(outcome.value.obligations[0].reportingMaterializationId, undefined);
    }
  }
});

test('official precedence still requires a closed, completely retained ledger scope', async () => {
  for (const key of ['scope_closed', 'coverage_complete']) {
    const { raw, expected } = officialHistory();
    raw.scope[key] = false;
    for (const outcome of await evaluateBothWithoutEffects(raw, expected)) {
      assert.equal(outcome.status, 'fulfilled', outcome.reason?.message);
      assert.equal(outcome.value.definitive, false);
    }
  }
});

test('official selection drains every page and rejects looping or rewritten history before inspection', async t => {
  for (const variant of ['complete', 'missing cursor', 'rewritten revision']) {
    await t.test(variant, async () => {
      const { raw, expected } = officialHistory({ officialArtifact: false });
      const first = structuredClone(raw);
      first.revisions = [first.revisions[0]];
      first.pagination = { ...raw.pagination, has_more: true, cursor: 'official-page' };
      const second = {
        ...structuredClone(raw),
        periods: [],
        revisions: [raw.revisions[1]],
        materializations: [],
        receipts: [],
      };
      if (variant === 'missing cursor') delete first.pagination.cursor;
      if (variant === 'rewritten revision') {
        second.revisions.push({ ...structuredClone(raw.revisions[0]), row_count: 8 });
      }
      const before = structuredClone([first, second]);
      let reads = 0;
      const effects = [];
      const action = reconcileReporting({
        client: {
          async getReportingStatus(params, options) {
            assert.ok(options.signal instanceof AbortSignal);
            assert.deepEqual(params, {
              account: { account_id: 'account-1' },
              view: 'periods',
              pagination: { max_results: 100, ...(reads ? { cursor: 'official-page' } : {}) },
            });
            assert.ok(reads < 2);
            return reads++ === 0 ? first : second;
          },
          async syncReportingReceipts() {
            effects.push('receipt');
            throw new Error('unexpected receipt');
          },
        },
        request: { account: { account_id: 'account-1' } },
        expectedPeriods: [expected],
        async inspect() {
          effects.push('inspect');
          throw new Error('unexpected inspection');
        },
        now: reportingNow,
      });
      if (variant === 'complete') {
        const result = await action;
        assert.equal(result.obligations[0].reportingRevisionId, revision.reporting_revision_id);
        assert.equal(result.obligations[0].reportingMaterializationId, undefined);
        assert.equal(result.definitive, false);
        assert.deepEqual(result.ledger.revisions, raw.revisions);
      } else {
        const code = {
          'missing cursor': 'CURSOR_LOOP',
          'rewritten revision': 'IMMUTABLE_RECORD_CHANGED',
        }[variant];
        await assert.rejects(action, error => error.code === code);
      }
      assert.equal(reads, variant === 'missing cursor' ? 1 : 2);
      assert.deepEqual(effects, []);
      assert.deepEqual([first, second], before);
    });
  }
});

test('an unreceipted official uses the exact public inspection and receipt callbacks', async () => {
  const { raw, expected } = officialHistory();
  raw.receipts = raw.receipts.filter(item => item.reporting_revision_id !== revision.reporting_revision_id);
  raw.periods[0].receipt_count = raw.receipts.length;
  raw.periods[0].accepted_receipt_count = raw.receipts.length;
  raw.periods[0].reconciliation_status = 'pending';
  raw.periods[0].health = 'action_required';
  raw.periods[0].issues = officialHistory({ officialArtifact: false }).raw.periods[0].issues;
  raw.pagination.total_count -= 1;
  const before = structuredClone(raw);
  const observed = {
    rowCount: 7,
    controlTotals: structuredClone(totals),
    canonicalContentDigest: structuredClone(digest),
  };
  const effects = [];
  let storedReceipt;
  const result = await reconcileReporting({
    client: {
      async getReportingStatus(params, options) {
        effects.push('status');
        assert.deepEqual(params, {
          account: { account_id: 'account-1' },
          view: 'periods',
          pagination: { max_results: 100 },
        });
        assert.ok(options.signal instanceof AbortSignal);
        const page = structuredClone(raw);
        if (storedReceipt) {
          page.receipts.push(storedReceipt);
          page.periods[0].receipt_count += 1;
          page.periods[0].accepted_receipt_count += 1;
          page.periods[0].reconciliation_status = 'accepted';
          page.periods[0].health = 'complete';
          page.periods[0].issues = [];
          page.pagination.total_count += 1;
          page.ledger_snapshot_id = 'after-official-receipt';
          page.ledger_as_of = storedReceipt.observed_at;
        }
        return page;
      },
      async syncReportingReceipts(params, options) {
        effects.push('receipt');
        assert.deepEqual(params.account, { account_id: 'account-1' });
        assert.equal(typeof params.idempotency_key, 'string');
        assert.ok(params.idempotency_key.length > 0);
        assert.ok(options.signal instanceof AbortSignal);
        assert.equal(params.receipts.length, 1);
        const receipt = params.receipts[0];
        assert.equal(receipt.reporting_revision_id, revision.reporting_revision_id);
        assert.equal(receipt.reporting_materialization_id, 'materialization-billing');
        assert.equal(receipt.status, 'accepted');
        assert.equal(receipt.observed_row_count, observed.rowCount);
        assert.deepEqual(receipt.observed_control_totals, observed.controlTotals);
        assert.deepEqual(receipt.observed_canonical_content_digest, observed.canonicalContentDigest);
        storedReceipt = structuredClone(receipt);
        return { status: 'completed', results: [{ result: 'recorded', receipt: storedReceipt }] };
      },
    },
    request: { account: { account_id: 'account-1' } },
    expectedPeriods: [expected],
    async inspect(context) {
      effects.push('inspect');
      assert.deepEqual(Object.keys(context).sort(), ['expected', 'materialization', 'obligation', 'revision']);
      assert.deepEqual(context, {
        obligation: raw.periods[0],
        revision: raw.revisions[1],
        materialization: raw.materializations[1],
        expected,
      });
      return observed;
    },
    now: reportingNow,
  });
  assert.deepEqual(effects, ['status', 'inspect', 'receipt', 'status']);
  assert.equal(result.definitive, true);
  assert.deepEqual(result.submittedReceipts, [storedReceipt]);
  assert.deepEqual(raw, before);
});

test('runtime response validation requires the current reporting evidence overlay', () => {
  const schema = TOOL_RESPONSE_SCHEMAS.get_reporting_status;
  const valid = response([]);
  valid.periods[0].health = 'action_required';
  valid.periods[0].issues = [
    {
      issue_id: 'receipt-required-billing',
      code: 'RECEIPT_REQUIRED',
      severity: 'action_required',
      responsible_party: 'buyer',
      recommended_action: 'wait_for_retry',
    },
  ];
  assert.equal(schema.safeParse(valid).success, true);

  const missingCoverage = response([]);
  delete missingCoverage.periods[0].coverage;
  assert.equal(schema.safeParse(missingCoverage).success, false);

  const invalidCoverageBoundary = response([]);
  delete invalidCoverageBoundary.periods[0].coverage.evaluated_at;
  assert.equal(schema.safeParse(invalidCoverageBoundary).success, false);

  const coverageWithExtraField = response([]);
  coverageWithExtraField.periods[0].coverage.untrusted_extra = true;
  assert.equal(schema.safeParse(coverageWithExtraField).success, false);

  const missingCanonicalizationUri = response([]);
  delete missingCanonicalizationUri.revisions[0].canonical_content_digest.canonicalization_uri;
  assert.equal(schema.safeParse(missingCanonicalizationUri).success, false);

  const missingMaterializations = response([]);
  delete missingMaterializations.materializations;
  assert.equal(schema.safeParse(missingMaterializations).success, false);

  const missingMediaBuyDenominator = response([]);
  delete missingMediaBuyDenominator.periods[0].media_buy_ids;
  assert.equal(schema.safeParse(missingMediaBuyDenominator).success, false);

  const invalidSchedule = response([]);
  invalidSchedule.periods[0].schedule.alignment = 'whenever';
  assert.equal(schema.safeParse(invalidSchedule).success, false);

  const missingProducerTotals = response([]);
  delete missingProducerTotals.materializations[0].verification.control_totals;
  assert.equal(schema.safeParse(missingProducerTotals).success, false);

  const optionalTransport = response([]);
  delete optionalTransport.materializations[0].transport;
  assert.equal(schema.safeParse(optionalTransport).success, true);

  const invalidControlTotal = response([]);
  invalidControlTotal.revisions[0].control_totals[0].value = 'NaN';
  assert.equal(schema.safeParse(invalidControlTotal).success, false);

  const currentCoverageIssue = response([]);
  currentCoverageIssue.periods[0].health = 'action_required';
  currentCoverageIssue.periods[0].issues = [
    {
      issue_id: 'coverage-incomplete-1',
      code: 'REPORTING_COVERAGE_INCOMPLETE',
      severity: 'action_required',
      responsible_party: 'seller',
      recommended_action: 'change_reporting_scope',
      message: 'The selected reporting offering does not cover the full denominator.',
    },
  ];
  const currentCoverageResult = schema.safeParse(currentCoverageIssue);
  assert.equal(currentCoverageResult.success, true, currentCoverageResult.error?.message);

  assert.equal(schema.safeParse({ status: 'completed', view: 'summary' }).success, false);
  const summary = response([]);
  summary.view = 'summary';
  delete summary.periods;
  delete summary.revisions;
  delete summary.materializations;
  delete summary.receipts;
  delete summary.pagination;
  summary.health = 'complete';
  summary.coverage = structuredClone(coverage);
  summary.data_through = null;
  summary.obligation_counts = {
    total: 1,
    waiting: 0,
    healthy: 0,
    delayed: 0,
    action_required: 0,
    complete: 1,
  };
  summary.issues = [];
  assert.equal(schema.safeParse(summary).success, true);
  assert.equal(schema.safeParse({ ...summary, periods: [] }).success, false);
  assert.equal(schema.safeParse({ ...summary, next_expected_at: '2026-09-04T00:00:00Z' }).success, true);

  const snapshotWithOfficialEvidence = response([]);
  snapshotWithOfficialEvidence.revisions[0].finality = 'snapshot';
  assert.equal(schema.safeParse(snapshotWithOfficialEvidence).success, false);

  assert.equal(
    schema.safeParse({
      status: 'failed',
      view: 'periods',
      failure_kind: 'operational',
      errors: [{ code: 'INTERNAL_ERROR', message: 'Reporting status failed.' }],
    }).success,
    true
  );
  assert.equal(
    schema.safeParse({
      status: 'failed',
      view: 'summary',
      failure_kind: 'lookup_unavailable',
      errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
      periods: [{ private: 'must not leak' }],
    }).success,
    false
  );
  assert.equal(
    schema.safeParse({
      status: 'failed',
      view: 'summary',
      failure_kind: 'lookup_unavailable',
      errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
    }).success,
    true
  );
});

for (const failure of [
  {
    failure_kind: 'operational',
    errors: [{ code: 'HISTORY_UNAVAILABLE', message: 'Reporting history is temporarily unavailable.' }],
  },
  {
    failure_kind: 'lookup_unavailable',
    errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
  },
]) {
  test(`preserves ${failure.failure_kind} status failure details during reconciliation`, async () => {
    let reads = 0;
    await assert.rejects(
      loadReportingLedger(
        {
          async getReportingStatus() {
            reads += 1;
            return { status: 'failed', view: 'periods', ...failure };
          },
        },
        { account: { account_id: 'account-1' } }
      ),
      error => {
        assert.equal(error.code, 'STATUS_READ_FAILED');
        assert.equal(error.failure_kind, failure.failure_kind);
        assert.deepEqual(error.errors, failure.errors);
        assert.equal(error.retryable, true);
        return true;
      }
    );
    assert.equal(reads, 1);
  });
}

test('keeps a completed non-periods status response as a generic status read failure', async () => {
  await assert.rejects(
    loadReportingLedger(
      {
        async getReportingStatus() {
          return { status: 'completed', view: 'summary' };
        },
      },
      { account: { account_id: 'account-1' } }
    ),
    error => {
      assert.equal(error.code, 'STATUS_READ_FAILED');
      assert.equal(error.failure_kind, undefined);
      assert.equal(error.errors, undefined);
      assert.equal(error.retryable, undefined);
      return true;
    }
  );
});

test('rejects out-of-scope and orphan records before evaluating ledger completeness', async () => {
  const variants = [
    raw => {
      raw.revisions[0].control_totals[0].value = 'NaN';
      raw.materializations[0].verification.control_totals[0].value = 'NaN';
    },
    raw => {
      raw.revisions.push({
        ...structuredClone(revision),
        reporting_revision_id: 'orphan-cross-account',
        account_id: 'account-2',
      });
    },
    raw => {
      raw.revisions.push({
        ...structuredClone(revision),
        reporting_revision_id: 'orphan-unowned-scope',
        reporting_profile: 'unowned-profile',
      });
    },
    raw => {
      raw.materializations.push({
        ...structuredClone(materialization('orphan-materialization')),
        reporting_obligation_id: 'missing-obligation',
      });
    },
    raw => {
      raw.receipts.push({
        reporting_receipt_id: 'reporting-receipt:orphan',
        reporting_obligation_id: 'missing-obligation',
        reporting_revision_id: revision.reporting_revision_id,
        reporting_materialization_id: 'materialization-billing',
        status: 'accepted',
        verification_profile: 'canonical_digest',
        observed_row_count: revision.row_count,
        observed_control_totals: totals,
        observed_canonical_content_digest: digest,
        observed_at: '2026-09-02T00:01:00Z',
      });
    },
  ];

  for (const mutate of variants) {
    const raw = response([]);
    mutate(raw);
    raw.pagination.total_count =
      raw.periods.length + raw.revisions.length + raw.materializations.length + raw.receipts.length;
    await assert.rejects(
      loadReportingLedger(
        {
          async getReportingStatus() {
            return raw;
          },
        },
        { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
      ),
      error => error.code === 'LEDGER_GRAPH_INTEGRITY_FAILED'
    );
    assert.throws(
      () =>
        evaluateReportingLedger(
          {
            ledgerSnapshotId: raw.ledger_snapshot_id,
            ledgerAsOf: raw.ledger_as_of,
            accountId: raw.account_id,
            scope: raw.scope,
            obligations: raw.periods,
            revisions: raw.revisions,
            materializations: raw.materializations,
            receipts: raw.receipts,
          },
          [expectedPeriod()]
        ),
      error => error.code === 'LEDGER_GRAPH_INTEGRITY_FAILED'
    );
  }
});

test('loads a scope-matched Core revision without a managed materialization', async () => {
  const raw = response([]);
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  delete raw.periods[0].destination_ref;
  delete raw.periods[0].materialization_count;
  delete raw.periods[0].successful_materialization_count;
  delete raw.periods[0].receipt_count;
  delete raw.periods[0].accepted_receipt_count;
  raw.materializations = [];
  raw.pagination.total_count = raw.periods.length + raw.revisions.length;

  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
    },
    { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
  );

  assert.equal(ledger.obligations.length, 1);
  assert.equal(ledger.revisions.length, 1);
  assert.equal(ledger.materializations.length, 0);
  const evaluated = evaluateReportingLedger(ledger, [expectedPeriod()]);
  assert.ok(!evaluated.obligations[0].reasons.includes('MISSING_CURRENT_REVISION'));
  assert.ok(evaluated.obligations[0].reasons.includes('MISSING_VERIFIED_MATERIALIZATION'));
});

test('reuses one canonical direct-Core revision across feed purposes for the same logical slice', async () => {
  const raw = response([]);
  const first = raw.periods[0];
  first.reconciliation_mode = 'delivery_only';
  first.reconciliation_status = 'not_required';
  delete first.destination_ref;
  delete first.materialization_count;
  delete first.successful_materialization_count;
  delete first.receipt_count;
  delete first.accepted_receipt_count;
  const second = structuredClone(first);
  second.reporting_obligation_id = 'obligation-analytics';
  second.feed_purpose = 'analytics';
  raw.periods.push(second);
  raw.materializations = [];
  raw.pagination.total_count = raw.periods.length + raw.revisions.length;

  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
    },
    { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
  );
  assert.equal(ledger.obligations.length, 2);
  assert.equal(ledger.revisions.length, 1);
});

test('reuses one canonical revision for direct-Core and managed materialization consumers', async () => {
  const raw = response([]);
  const directCore = feedPurpose => {
    const item = obligation(`obligation-direct-${feedPurpose}`);
    item.feed_purpose = feedPurpose;
    item.reconciliation_mode = 'delivery_only';
    item.reconciliation_status = 'not_required';
    delete item.destination_ref;
    delete item.materialization_count;
    delete item.successful_materialization_count;
    delete item.receipt_count;
    delete item.accepted_receipt_count;
    return item;
  };
  raw.periods.push(directCore('analytics'));
  raw.pagination.total_count = raw.periods.length + raw.revisions.length + raw.materializations.length;

  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
    },
    { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
  );
  assert.equal(ledger.obligations.length, 2);
  assert.equal(ledger.revisions.length, 1);
  assert.equal(ledger.materializations.length, 1);
});

test('fails closed when healthy obligations omit conditionally required history counts', () => {
  const item = obligation();
  item.health = 'complete';
  delete item.materialization_count;
  delete item.successful_materialization_count;
  delete item.receipt_count;
  delete item.accepted_receipt_count;
  const ledger = {
    ledgerSnapshotId: 'snapshot-missing-required-counts',
    ledgerAsOf: '2026-09-02T00:00:06Z',
    accountId: 'account-1',
    scope: response([]).scope,
    obligations: [item],
    revisions: [structuredClone(revision)],
    materializations: [structuredClone(materialization())],
    receipts: [],
  };

  const result = evaluateReportingLedger(ledger, [expectedPeriod()]);
  assert.ok(result.obligations[0].reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE'));
});

test('rejects unbounded ledger loading and snapshot restart policies', async () => {
  const client = {
    async getReportingStatus() {
      throw new Error('must reject limits before transport');
    },
  };
  const request = { account: { account_id: 'account-1' } };
  const cases = [
    { restarts: -1, limits: {} },
    { restarts: 11, limits: {} },
    { restarts: 0, limits: { maxPages: 0 } },
    { restarts: 0, limits: { maxPages: Number.POSITIVE_INFINITY } },
    { restarts: 0, limits: { maxRecords: 1_000_001 } },
    { restarts: 0, limits: { maxLoadMs: Number.NaN } },
  ];

  for (const testCase of cases) {
    await assert.rejects(
      loadReportingLedger(client, request, testCase.restarts, testCase.limits),
      error => error.code === 'INVALID_LEDGER_LIMITS'
    );
  }
});

test('reuses MCP discovery across pages only within one reporting ledger walk', async t => {
  const { createMcpHandler, McpServer } = require('@modelcontextprotocol/server');
  const { tryCallModernMCPTool } = require('../dist/lib/protocols/mcp-modern.js');
  const { z } = require('zod');
  const cursors = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'reporting', version: '1.0.0' });
    const inputSchema = { pagination: z.object({ cursor: z.string().optional() }) };
    server.registerTool('get_reporting_status', { inputSchema }, async ({ pagination }) => {
      cursors.push(pagination.cursor);
      const page = response();
      if (!pagination.cursor) page.pagination = { ...page.pagination, has_more: true, cursor: 'second' };
      return { content: [], structuredContent: page };
    });
    return server;
  });
  t.after(() => handler.close());
  let discoveries = 0;
  const transport = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'POST' && (await request.clone().json()).method === 'server/discover') discoveries++;
    return handler.fetch(request);
  };
  const client = {
    getReportingStatus(args, { signal }) {
      // Each SDK task owns a scope unless the caller supplies one.
      return withMCPConnectionScope(async () => {
        const result = await tryCallModernMCPTool(
          'https://seller.example/mcp',
          'get_reporting_status',
          args,
          undefined,
          [],
          undefined,
          {
            fetchFn: transport,
            signal,
          }
        );
        return result.response.structuredContent;
      });
    },
  };
  const load = () => loadReportingLedger(client, { account: { account_id: 'account-1' } });
  await load();
  assert.equal(discoveries, 1);
  await withMCPConnectionScope(async () => {
    await load();
    await load();
  });
  assert.equal(discoveries, 3);
  assert.deepEqual(cursors, [undefined, 'second', undefined, 'second', undefined, 'second']);
});

test('keeps the last complete page across repeated ledger deadlines without saving every page', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const pages = [];
  const saves = [];
  const walk = {
    async save(checkpoint) {
      saves.push(checkpoint?.pageCount);
      this.checkpoint = structuredClone(checkpoint);
    },
  };
  const client = {
    async getReportingStatus({ pagination }) {
      const page = Number(pagination.cursor ?? 1);
      pages.push(page);
      now += 10;
      return {
        ...response(),
        pagination: { total_count: 7255, has_more: page < 128, ...(page < 128 ? { cursor: String(page + 1) } : {}) },
      };
    },
  };
  const load = () =>
    loadReportingLedger(client, { account: { account_id: 'account-1' } }, 0, { maxLoadMs: 630, maxPages: 128 }, walk);

  for (const completed of [63, 126]) {
    await assert.rejects(load(), error => error.code === 'LEDGER_LIMIT_EXCEEDED');
    assert.equal(walk.checkpoint.pageCount, completed);
    assert.equal(walk.checkpoint.cursor, String(completed + 1));
  }
  const ledger = await load();
  assert.equal(ledger.revisions.length, 1);
  assert.deepEqual(
    pages,
    Array.from({ length: 128 }, (_, index) => index + 1)
  );
  assert.deepEqual(saves, [1, 63, 64, 126, 127, undefined]);
});

test('aborts a hung reporting-status request at the ledger deadline', async () => {
  let aborted = false;
  const client = {
    async getReportingStatus(_request, options) {
      return await new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('seller request aborted'));
          },
          { once: true }
        );
      });
    },
  };

  await assert.rejects(
    loadReportingLedger(client, { account: { account_id: 'account-1' } }, 0, { maxLoadMs: 20 }),
    error => error.code === 'LEDGER_LIMIT_EXCEEDED'
  );
  assert.equal(aborted, true);
});

test('aborts a hung receipt write at the reporting request deadline', async () => {
  let aborted = false;
  const client = {
    async getReportingStatus() {
      return response([]);
    },
    async syncReportingReceipts(_request, options) {
      return await new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('seller request aborted'));
          },
          { once: true }
        );
      });
    },
  };

  await assert.rejects(
    reconcileReporting({
      client,
      request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
      expectedPeriods: [expectedPeriod()],
      ledgerLimits: { maxLoadMs: 20 },
      now: new Date('2026-09-03T00:00:00Z'),
      async inspect() {
        return {
          rowCount: 7,
          controlTotals: totals,
          canonicalContentDigest: digest,
          consumerCommitRef: 'buyer-ledger-timeout',
        };
      },
    }),
    error => error.code === 'RECEIPT_WRITE_FAILED'
  );
  assert.equal(aborted, true);
});

test('reads a fresh snapshot after posting receipts while retaining the validated retry cursor', async () => {
  const cursors = [];
  let retained;
  let receipt;
  const result = await reconcileReporting({
    client: {
      async getReportingStatus({ pagination }) {
        cursors.push(pagination.cursor);
        if (receipt) return response([receipt]);
        if (pagination.cursor) return { ...response(), periods: [] };
        return {
          ...response(),
          revisions: [],
          materializations: [],
          pagination: { has_more: true, cursor: 'before-receipt', total_count: 3 },
        };
      },
      async syncReportingReceipts(request) {
        receipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
        return { status: 'completed', results: [{ result: 'recorded', receipt }] };
      },
    },
    ledgerWalk: {
      async save(checkpoint) {
        retained = checkpoint;
      },
      async validated(checkpoint) {
        retained = checkpoint;
      },
    },
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expectedPeriod()],
    now: new Date('2026-09-03T00:00:00Z'),
    async inspect() {
      return {
        rowCount: 7,
        controlTotals: totals,
        canonicalContentDigest: digest,
        consumerCommitRef: 'buyer-ledger-42',
      };
    },
  });
  assert.deepEqual(cursors, [undefined, 'before-receipt', undefined]);
  assert.equal(retained?.cursor, 'before-receipt');
  assert.equal(result.ledger.ledgerSnapshotId, 'snapshot-after-receipt');
  assert.equal(result.definitive, true);
});

test('reconciles a closed billing period, retries inspection, and records a matching receipt', async () => {
  let recordedReceipt;
  let inspections = 0;
  const client = {
    async getReportingStatus() {
      return response(recordedReceipt ? [recordedReceipt] : []);
    },
    async syncReportingReceipts(request) {
      recordedReceipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
      return { status: 'completed', results: [{ result: 'recorded', receipt: recordedReceipt }] };
    },
  };

  const result = await reconcileReporting({
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expectedPeriod()],
    now: new Date('2026-09-03T00:00:00Z'),
    async inspect() {
      inspections += 1;
      if (inspections === 1) throw new Error('transient warehouse read');
      return {
        rowCount: 7,
        controlTotals: totals,
        canonicalContentDigest: digest,
        consumerCommitRef: 'buyer-ledger-42',
      };
    },
  });

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.equal(inspections, 2);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(result.submittedReceipts[0].status, 'accepted');
  assert.deepEqual(result.totalsByRevision, [
    {
      reportingRevisionId: revision.reporting_revision_id,
      rowCount: 7,
      controlTotals: totals,
      coverageStatus: 'full',
      coveredPackageIds: ['package-1', 'package-2'],
      packageIds: ['package-1', 'package-2'],
    },
  ]);
});

test('records a rejected receipt when consumer billing evidence differs', () => {
  const raw = response([]);
  const receipt = buildReportingReceipt(
    {
      obligation: raw.periods[0],
      revision: raw.revisions[0],
      materialization: raw.materializations[0],
    },
    {
      rowCount: 8,
      controlTotals: [
        { name: 'impressions', value: '4199', value_type: 'integer', unit: 'impressions' },
        { name: 'spend', value: '7000.00', value_type: 'decimal', unit: 'USD' },
      ],
      canonicalContentDigest: { ...digest, value: 'd'.repeat(64) },
      consumerCommitRef: 'buyer-ledger-disputed-42',
    },
    'reporting-receipt:billing-dispute',
    '2026-09-02T00:01:00Z'
  );

  assert.equal(receipt.status, 'rejected');
  assert.deepEqual(receipt.rejection_codes, [
    'ROW_COUNT_MISMATCH',
    'CONTROL_TOTAL_MISMATCH',
    'CANONICAL_DIGEST_MISMATCH',
  ]);
});

test('reconciles post-official adjustments with an independently verified durable receipt', async () => {
  const base = response([]);
  const revisionReceipt = buildReportingReceipt(
    {
      obligation: base.periods[0],
      revision: base.revisions[0],
      materialization: base.materializations[0],
    },
    { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest },
    'reporting-receipt:official-adjustment-base',
    '2026-09-02T00:01:00Z'
  );
  const mediaBuyDeltas = [
    {
      media_buy_id: 'buy-1',
      control_total_deltas: [{ name: 'impressions', value: '7', value_type: 'integer', unit: 'impressions' }],
    },
    {
      media_buy_id: 'buy-2',
      control_total_deltas: [{ name: 'impressions', value: '5', value_type: 'integer', unit: 'impressions' }],
    },
  ];
  const adjustment = reportingAdjustment({ media_buy_deltas: mediaBuyDeltas });
  const recordedAdjustmentReceipts = [];
  const checkpointValues = new Map();
  const checkpointStore = {
    async get() {},
    async put() {},
    async getAdjustment(key) {
      return checkpointValues.get(JSON.stringify(key));
    },
    async putAdjustment(key, value) {
      checkpointValues.set(JSON.stringify(key), structuredClone(value));
    },
  };
  const client = {
    async getReportingStatus() {
      const raw = response([revisionReceipt]);
      raw.adjustments = [adjustment];
      raw.adjustment_receipts = recordedAdjustmentReceipts;
      Object.assign(raw.periods[0], {
        adjustment_count: 1,
        adjustment_receipt_count: raw.adjustment_receipts.length,
        accepted_adjustment_receipt_count: recordedAdjustmentReceipts.filter(receipt => receipt.status === 'accepted')
          .length,
        pending_adjustment_count: recordedAdjustmentReceipts.some(receipt => receipt.status === 'accepted') ? 0 : 1,
      });
      raw.pagination.total_count += 1 + raw.adjustment_receipts.length;
      return raw;
    },
    async syncReportingReceipts(request) {
      assert.equal(request.receipts, undefined);
      const recordedAdjustmentReceipt = {
        ...request.adjustment_receipts[0],
        received_at: '2026-09-02T01:01:00Z',
      };
      recordedAdjustmentReceipts.push(recordedAdjustmentReceipt);
      return {
        status: 'completed',
        results: [{ result: 'recorded', adjustment_receipt: recordedAdjustmentReceipt }],
      };
    },
  };

  const reconcileOptions = {
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expectedPeriod()],
    checkpointStore,
    checkpointScope: 'seller.example/principal-1',
    now: new Date('2026-09-03T00:00:00Z'),
    async inspect() {
      throw new Error('the accepted official receipt must prevent a resource reread');
    },
  };
  const deferred = await reconcileReporting(reconcileOptions);
  assert.equal(deferred.definitive, false, 'a valid adjustment needs an explicit buyer policy decision');
  assert.equal(deferred.submittedAdjustmentReceipts.length, 0);

  const policyRejected = await reconcileReporting({ ...reconcileOptions, evaluateAdjustment: () => 'reject' });
  assert.equal(policyRejected.definitive, false);
  assert.equal(policyRejected.submittedAdjustmentReceipts[0].status, 'rejected');
  assert.deepEqual(policyRejected.submittedAdjustmentReceipts[0].rejection_codes, ['ADJUSTMENT_POLICY_REJECTED']);

  const result = await reconcileReporting({
    ...reconcileOptions,
    evaluateAdjustment: async ({ adjustment: received }) => {
      assert.deepEqual(received.media_buy_deltas, mediaBuyDeltas);
      return 'accept';
    },
  });

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.equal(result.submittedReceipts.length, 0);
  assert.equal(result.submittedAdjustmentReceipts.length, 1);
  assert.equal(result.submittedAdjustmentReceipts[0].status, 'accepted');
  assert.equal(
    result.submittedAdjustmentReceipts[0].observed_adjustment_sha256,
    adjustment.canonical_adjustment_sha256
  );
});

test('rejects a tampered adjustment digest instead of accepting seller-authored evidence', () => {
  const adjustment = reportingAdjustment({ reason_detail: 'source corrected after close' });
  adjustment.canonical_adjustment_sha256 = '0'.repeat(64);
  const receipt = buildReportingAdjustmentReceipt(adjustment, revision, {
    reportingReceiptId: 'reporting-adjustment-receipt:tampered',
    observedAt: '2026-09-02T01:01:00Z',
  });

  assert.equal(receipt.status, 'rejected');
  assert.deepEqual(receipt.rejection_codes, ['CANONICAL_ADJUSTMENT_DIGEST_MISMATCH']);
  assert.notEqual(receipt.observed_adjustment_sha256, adjustment.canonical_adjustment_sha256);
});

test('rejects invalid adjustment control-total values even when their digest matches', () => {
  for (const delta of [
    { name: 'impressions', value: 'NaN', value_type: 'integer', unit: 'impressions' },
    { name: 'impressions', value: '1e1000000', value_type: 'decimal', unit: 'impressions' },
    { name: 'impressions', value_type: 'integer', unit: 'impressions' },
  ]) {
    const adjustment = reportingAdjustment({ control_total_deltas: [delta] });
    const receipt = buildReportingAdjustmentReceipt(adjustment, revision);
    assert.equal(receipt.status, 'rejected');
    assert.ok(receipt.rejection_codes.includes('CONTROL_TOTAL_DELTA_MISMATCH'));
  }
});

test('accepts a package-qualified adjustment whose buy deltas exactly cover the total', () => {
  const adjustment = reportingAdjustment({
    media_buy_deltas: [
      {
        media_buy_id: 'buy-1',
        package_id: 'package-1',
        control_total_deltas: [{ name: 'impressions', value: '7', value_type: 'integer', unit: 'impressions' }],
      },
      {
        media_buy_id: 'buy-2',
        package_id: 'package-2',
        control_total_deltas: [{ name: 'impressions', value: '5', value_type: 'integer', unit: 'impressions' }],
      },
    ],
  });
  assert.equal(buildReportingAdjustmentReceipt(adjustment, revision).status, 'accepted');
});

test('rejects a media-buy adjustment breakdown that cannot reconcile to its total', () => {
  const adjustment = reportingAdjustment({
    media_buy_deltas: [
      {
        media_buy_id: 'buy-1',
        package_id: 'package-1',
        control_total_deltas: [{ name: 'impressions', value: '7', value_type: 'integer', unit: 'impressions' }],
      },
      {
        media_buy_id: 'buy-2',
        package_id: 'package-2',
        control_total_deltas: [{ name: 'impressions', value: '4', value_type: 'integer', unit: 'impressions' }],
      },
    ],
  });
  const receipt = buildReportingAdjustmentReceipt(adjustment, revision);
  assert.equal(receipt.status, 'rejected');
  assert.ok(receipt.rejection_codes.includes('MEDIA_BUY_DELTA_MISMATCH'));
});

test('rejects adjustment deltas for a buy outside the covered scope', () => {
  const adjustment = reportingAdjustment({
    media_buy_deltas: [
      {
        media_buy_id: 'buy-2',
        control_total_deltas: [{ name: 'impressions', value: '12', value_type: 'integer', unit: 'impressions' }],
      },
    ],
  });
  const partialRevision = {
    ...revision,
    coverage: {
      ...revision.coverage,
      status: 'partial',
      fully_covered_media_buy_ids: ['buy-1'],
      unsupported_media_buy_ids: ['buy-2'],
    },
  };
  const receipt = buildReportingAdjustmentReceipt(adjustment, partialRevision);
  assert.equal(receipt.status, 'rejected');
  assert.ok(receipt.rejection_codes.includes('MEDIA_BUY_DELTA_MISMATCH'));
});

test('allows a zero aggregate with offsetting nonzero entries and refuses zero entries', () => {
  const total = { name: 'impressions', value: '0', value_type: 'integer', unit: 'impressions' };
  const entries = [
    { media_buy_id: 'buy-1', control_total_deltas: [{ ...total, value: '5' }] },
    { media_buy_id: 'buy-2', control_total_deltas: [{ ...total, value: '-5' }] },
  ];
  assert.equal(
    buildReportingAdjustmentReceipt(
      reportingAdjustment({ control_total_deltas: [total], media_buy_deltas: entries }),
      revision
    ).status,
    'accepted'
  );
  const spend = { name: 'spend', value: '3', value_type: 'integer', unit: 'USD' };
  const zeroEntry = {
    media_buy_id: 'buy-2',
    control_total_deltas: [
      { ...total, value: '-5' },
      { ...spend, value: '0' },
    ],
  };
  const receipt = buildReportingAdjustmentReceipt(
    reportingAdjustment({
      control_total_deltas: [total, spend],
      media_buy_deltas: [
        { ...entries[0], control_total_deltas: [...entries[0].control_total_deltas, spend] },
        zeroEntry,
      ],
    }),
    revision
  );
  assert.equal(receipt.status, 'rejected');
  assert.ok(receipt.rejection_codes.includes('MEDIA_BUY_DELTA_MISMATCH'));
});

test('sums decimal media-buy deltas exactly', () => {
  const spend = { name: 'spend', value: '0.3', value_type: 'decimal', unit: 'USD' };
  const adjustment = reportingAdjustment({
    control_total_deltas: [spend],
    media_buy_deltas: [
      {
        media_buy_id: 'buy-1',
        control_total_deltas: [{ ...spend, value: '0.1' }],
      },
      {
        media_buy_id: 'buy-2',
        control_total_deltas: [{ ...spend, value: '0.2' }],
      },
    ],
  });
  const spendRevision = { ...revision, control_totals: [{ ...spend, value: '10.0' }] };
  assert.equal(buildReportingAdjustmentReceipt(adjustment, spendRevision).status, 'accepted');
});

test('rejects a breakdown that mixes package and buy entries', () => {
  const adjustment = reportingAdjustment({
    media_buy_deltas: [
      {
        media_buy_id: 'buy-1',
        package_id: 'package-1',
        control_total_deltas: [{ name: 'impressions', value: '7', value_type: 'integer', unit: 'impressions' }],
      },
      {
        media_buy_id: 'buy-2',
        control_total_deltas: [{ name: 'impressions', value: '5', value_type: 'integer', unit: 'impressions' }],
      },
    ],
  });
  const receipt = buildReportingAdjustmentReceipt(adjustment, revision);
  assert.equal(receipt.status, 'rejected');
  assert.ok(receipt.rejection_codes.includes('MEDIA_BUY_DELTA_MISMATCH'));
});

test('rejects a package attributed to two covered buys', () => {
  const adjustment = reportingAdjustment({
    media_buy_deltas: [
      {
        media_buy_id: 'buy-1',
        package_id: 'package-1',
        control_total_deltas: [{ name: 'impressions', value: '7', value_type: 'integer', unit: 'impressions' }],
      },
      {
        media_buy_id: 'buy-2',
        package_id: 'package-1',
        control_total_deltas: [{ name: 'impressions', value: '5', value_type: 'integer', unit: 'impressions' }],
      },
    ],
  });
  const receipt = buildReportingAdjustmentReceipt(adjustment, revision);
  assert.equal(receipt.status, 'rejected');
  assert.ok(receipt.rejection_codes.includes('MEDIA_BUY_DELTA_MISMATCH'));
});

test('accepts an adjustment without a media-buy breakdown', () => {
  const adjustment = reportingAdjustment();
  assert.equal(Object.hasOwn(adjustment, 'media_buy_deltas'), false);
  assert.equal(buildReportingAdjustmentReceipt(adjustment, revision).status, 'accepted');
});

test('handles a rejected adjustment receipt that omits optional rejection codes', async () => {
  const base = response([]);
  const revisionReceipt = buildReportingReceipt(
    {
      obligation: base.periods[0],
      revision: base.revisions[0],
      materialization: base.materializations[0],
    },
    { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest },
    'reporting-receipt:optional-adjustment-rejection-codes',
    '2026-09-02T00:01:00Z'
  );
  const adjustment = reportingAdjustment({ reason_detail: 'source corrected after close' });
  adjustment.canonical_adjustment_sha256 = '0'.repeat(64);
  const rejected = buildReportingAdjustmentReceipt(adjustment, base.revisions[0], {
    reportingReceiptId: 'reporting-adjustment-receipt:without-rejection-codes',
    observedAt: '2026-09-02T01:01:00Z',
  });
  delete rejected.rejection_codes;
  rejected.received_at = '2026-09-02T01:01:01Z';
  let submitted;

  const result = await reconcileReporting({
    client: {
      async getReportingStatus() {
        const raw = response([revisionReceipt]);
        raw.adjustments = [adjustment];
        raw.adjustment_receipts = [rejected];
        Object.assign(raw.periods[0], {
          adjustment_count: 1,
          adjustment_receipt_count: 1,
          accepted_adjustment_receipt_count: 0,
          pending_adjustment_count: 1,
        });
        raw.pagination.total_count += 2;
        return raw;
      },
      async syncReportingReceipts(request) {
        submitted = request.adjustment_receipts[0];
        const recorded = { ...submitted, received_at: '2026-09-02T01:02:00Z' };
        return { status: 'completed', results: [{ result: 'recorded', adjustment_receipt: recorded }] };
      },
    },
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expectedPeriod()],
    now: new Date('2026-09-03T00:00:00Z'),
    async inspect() {
      throw new Error('the accepted revision receipt must prevent a resource reread');
    },
  });

  assert.equal(submitted.supersedes_reporting_receipt_id, rejected.reporting_receipt_id);
  assert.deepEqual(submitted.rejection_codes, ['CANONICAL_ADJUSTMENT_DIGEST_MISMATCH']);
  assert.equal(result.submittedAdjustmentReceipts.length, 1);
});

test('never treats a semantically invalid accepted adjustment receipt as definitive or forks it', async () => {
  const base = response([]);
  const revisionReceipt = buildReportingReceipt(
    {
      obligation: base.periods[0],
      revision: base.revisions[0],
      materialization: base.materializations[0],
    },
    { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest },
    'reporting-receipt:terminal-adjustment-base',
    '2026-09-02T00:01:00Z'
  );
  const adjustment = reportingAdjustment({
    control_total_deltas: [{ name: 'impressions', value: '12', value_type: 'integer', unit: 'EUR' }],
  });
  const { rejection_codes: _rejectionCodes, ...rejectedBase } = buildReportingAdjustmentReceipt(
    adjustment,
    base.revisions[0],
    {
      reportingReceiptId: 'reporting-adjustment-receipt:terminal',
      observedAt: '2026-09-02T01:01:00Z',
    }
  );
  const accepted = { ...rejectedBase, status: 'accepted', received_at: '2026-09-02T01:01:01Z' };
  let submissions = 0;
  const result = await reconcileReporting({
    client: {
      async getReportingStatus() {
        const raw = response([revisionReceipt]);
        raw.adjustments = [adjustment];
        raw.adjustment_receipts = [accepted];
        Object.assign(raw.periods[0], {
          adjustment_count: 1,
          adjustment_receipt_count: 1,
          accepted_adjustment_receipt_count: 1,
          pending_adjustment_count: 0,
        });
        raw.pagination.total_count += 2;
        return raw;
      },
      async syncReportingReceipts() {
        submissions += 1;
        throw new Error('an accepted adjustment leaf must never be superseded or forked');
      },
    },
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expectedPeriod()],
    now: new Date('2026-09-03T00:00:00Z'),
    async inspect() {
      throw new Error('the accepted revision receipt must prevent a resource reread');
    },
  });
  assert.equal(submissions, 0);
  assert.equal(result.submittedAdjustmentReceipts.length, 0);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('MISSING_MATCHING_ADJUSTMENT_RECEIPT'));
});

test('treats a positive pending adjustment count as incomplete even when detail arrays are empty', async () => {
  const base = response([]);
  const revisionReceipt = buildReportingReceipt(
    {
      obligation: base.periods[0],
      revision: base.revisions[0],
      materialization: base.materializations[0],
    },
    { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest },
    'reporting-receipt:pending-adjustment-count',
    '2026-09-02T00:01:00Z'
  );
  const raw = response([revisionReceipt]);
  raw.periods[0].pending_adjustment_count = 3;
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, [expectedPeriod()]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE'));
});

test('does not claim completeness when an expected seller obligation is missing', async () => {
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        // The seller answered for July too, so the July period's absence counts.
        const raw = response([]);
        raw.scope.period_start = '2026-07-01T00:00:00Z';
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(
    ledger,
    [
      expectedPeriod({
        deliveryMethod: 'file_transfer',
        periodStart: '2026-07-01T00:00:00Z',
        periodEnd: '2026-08-01T00:00:00Z',
      }),
    ],
    new Date('2026-09-03T00:00:00Z')
  );
  assert.equal(result.definitive, false);
  assert.equal(result.missingExpectedPeriods.length, 1);
});

test('does not accept a seller downgrade from consumer receipt to delivery only', () => {
  const raw = response([]);
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  const ledger = {
    ledgerSnapshotId: raw.ledger_snapshot_id,
    ledgerAsOf: raw.ledger_as_of,
    accountId: raw.account_id,
    scope: raw.scope,
    obligations: raw.periods,
    revisions: raw.revisions,
    materializations: raw.materializations,
    receipts: raw.receipts,
  };
  const result = evaluateReportingLedger(ledger, [expectedPeriod()]);

  assert.equal(result.definitive, false);
  assert.equal(result.missingExpectedPeriods.length, 1);
});

test('does not let one campaign satisfy another campaign in the same feed period', async () => {
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return response([]);
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, [expectedPeriod({ mediaBuyIds: ['buy-1', 'buy-3'] })]);
  assert.equal(result.definitive, false);
  assert.equal(result.missingExpectedPeriods.length, 1);
});

test('rejects a revision whose campaign scope differs from its obligation', async () => {
  const raw = response([]);
  raw.revisions[0] = { ...raw.revisions[0], media_buy_ids: ['buy-1'] };
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, [expectedPeriod()]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('REVISION_SCOPE_MISMATCH'));
});

test('rejects a period whose campaign denominator was not frozen at period end', async () => {
  const raw = response([]);
  raw.periods[0].scope_resolved_at = '2026-08-31T23:59:59Z';
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, []);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('SCOPE_CUTOFF_MISMATCH'));
});

test('rejects full coverage whose package partition contains an unsupported package', async () => {
  const raw = response([]);
  for (const record of [raw.periods[0].coverage, raw.revisions[0].coverage]) {
    record.covered_package_ids = ['package-1'];
    record.unsupported_package_ids = ['package-2'];
  }
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );

  const result = evaluateReportingLedger(ledger, [expectedPeriod()]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('COVERAGE_SCOPE_MISMATCH'));
});

for (const invalidCoverage of [
  {
    ...coverage,
    status: 'none',
    fully_covered_media_buy_ids: [],
    unsupported_media_buy_ids: ['buy-1'],
    unknown_media_buy_ids: ['buy-2'],
    covered_package_ids: [],
    unsupported_package_ids: ['package-1'],
    unknown_package_ids: ['package-2'],
  },
  {
    ...coverage,
    status: 'unknown',
    fully_covered_media_buy_ids: ['buy-1'],
    unknown_media_buy_ids: ['buy-2'],
    covered_package_ids: ['package-1'],
    unknown_package_ids: ['package-2'],
  },
  {
    ...coverage,
    limitations: [{ reason: 'provider_limitation', media_buy_id: 'buy-outside-denominator' }],
  },
]) {
  test(`rejects protocol-invalid ${invalidCoverage.status} coverage partitions and limitations`, async () => {
    const raw = response([]);
    raw.periods[0].coverage = structuredClone(invalidCoverage);
    raw.revisions[0].coverage = structuredClone(invalidCoverage);
    const ledger = await loadReportingLedger(
      {
        async getReportingStatus() {
          return raw;
        },
        async syncReportingReceipts() {
          throw new Error('not called');
        },
      },
      { account: { account_id: 'account-1' } }
    );
    const expectedCoverage = structuredClone(invalidCoverage);
    delete expectedCoverage.evaluated_at;
    delete expectedCoverage.limitations;

    const result = evaluateReportingLedger(ledger, [expectedPeriod({ coverage: expectedCoverage })]);
    assert.equal(result.definitive, false);
    assert.ok(result.obligations[0].reasons.includes('COVERAGE_SCOPE_MISMATCH'));
  });
}

test('rejects a ledger returned for a different requested account', async () => {
  const raw = response([]);
  raw.account_id = 'account-attacker';
  await assert.rejects(
    loadReportingLedger(
      {
        async getReportingStatus() {
          return raw;
        },
        async syncReportingReceipts() {
          throw new Error('not called');
        },
      },
      { account: { account_id: 'account-1' } }
    ),
    error => error.code === 'ACCOUNT_SCOPE_MISMATCH'
  );
});

test('rejects a response denominator whose period differs from the request', async () => {
  const raw = response([]);
  raw.scope.period_start = '2026-08-02T00:00:00Z';
  await assert.rejects(
    loadReportingLedger(
      {
        async getReportingStatus() {
          return raw;
        },
        async syncReportingReceipts() {
          throw new Error('not called');
        },
      },
      { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
    ),
    error => error.code === 'REQUEST_SCOPE_MISMATCH'
  );
});

for (const [label, start, end] of [
  ['zero fractional seconds', '2026-08-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'],
  ['UTC offset', '2026-08-01T00:00:00+00:00', '2026-09-01T00:00:00+00:00'],
]) {
  test(`accepts a response scope with equivalent ${label}`, async () => {
    const raw = response([]);
    raw.scope.period_start = start;
    raw.scope.period_end = end;
    const ledger = await loadReportingLedger(
      {
        async getReportingStatus() {
          return raw;
        },
      },
      { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
    );
    assert.equal(ledger.scope.period_start, start);
    assert.equal(ledger.scope.period_end, end);
  });
}

test('rejects an invalid response scope timestamp', async () => {
  const raw = response([]);
  raw.scope.period_start = 'not-a-timestamp';
  await assert.rejects(
    loadReportingLedger(
      {
        async getReportingStatus() {
          return raw;
        },
      },
      { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } }
    ),
    error => error.code === 'REQUEST_SCOPE_MISMATCH'
  );
});

test('matches an expected obligation with equivalent period timestamps', () => {
  const raw = response([]);
  raw.periods[0].period = { ...period, start: '2026-08-01T00:00:00.000Z', end: '2026-09-01T00:00:00+00:00' };
  raw.revisions[0].period = structuredClone(period);
  const result = evaluateReportingLedger(asLedger(raw), [expectedPeriod()], new Date('2026-09-03T00:00:00Z'));
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.ok(!result.obligations[0].reasons.includes('EXPECTED_CONTRACT_MISSING'));
  assert.ok(!result.obligations[0].reasons.includes('SCOPE_CUTOFF_MISMATCH'));
  assert.ok(!result.obligations[0].reasons.includes('REVISION_SCOPE_MISMATCH'));
  assert.ok(!result.obligations[0].reasons.includes('REVISION_CHAIN_SCOPE_MISMATCH'));
});

test('does not accept partial coverage for a full-coverage configuration', async () => {
  const raw = response([]);
  const partial = {
    ...coverage,
    status: 'partial',
    fully_covered_media_buy_ids: ['buy-1'],
    partially_covered_media_buy_ids: ['buy-2'],
    covered_package_ids: ['package-1'],
    unsupported_package_ids: ['package-2'],
  };
  raw.periods[0].coverage = structuredClone(partial);
  raw.revisions[0].coverage = structuredClone(partial);
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const expectedCoverage = structuredClone(partial);
  delete expectedCoverage.evaluated_at;
  delete expectedCoverage.limitations;

  const result = evaluateReportingLedger(ledger, [expectedPeriod({ coverage: expectedCoverage })]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('COVERAGE_REQUIREMENT_NOT_MET'));
});

test('rejects official data without auditable finality evidence', async () => {
  const raw = response([]);
  delete raw.revisions[0].finality_policy_id;
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, []);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('FINALITY_NOT_MET'));
});

test('requires evidence on an official revision even when only snapshot finality was requested', async () => {
  const raw = response([]);
  raw.periods[0].required_finality = 'snapshot';
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  delete raw.revisions[0].finality_policy_id;
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, [
    expectedPeriod({ requiredFinality: 'snapshot', reconciliationMode: 'delivery_only' }),
  ]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('FINALITY_NOT_MET'));
});

test('binds official finality to the consumer-pinned policy and basis', async () => {
  const raw = response([]);
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, [
    expectedPeriod({ officialFinality: { policyId: 'untrusted-policy', basis: 'source_final' } }),
  ]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('EXPECTED_FINALITY_POLICY_MISMATCH'));
});

test('rejects a revision whose semantic report definition is not pinned', async () => {
  const raw = response([]);
  delete raw.revisions[0].report_definition_sha256;
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, []);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('REPORT_DEFINITION_NOT_PINNED'));
});

test('does not claim completeness without an independent expected-period denominator', async () => {
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return response([]);
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, undefined, new Date('2026-09-03T00:00:00Z'));
  assert.equal(result.definitive, false);
  assert.deepEqual(result.missingExpectedPeriods, []);
});

test('does not claim completeness when obligation history counts exceed returned records', async () => {
  const raw = response([]);
  raw.periods[0].revision_count = 2;
  const ledger = await loadReportingLedger(
    {
      async getReportingStatus() {
        return raw;
      },
      async syncReportingReceipts() {
        throw new Error('not called');
      },
    },
    { account: { account_id: 'account-1' } }
  );
  const result = evaluateReportingLedger(ledger, [], new Date('2026-09-03T00:00:00Z'));
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE'));
});

test('deduplicates one canonical revision fanned out to two destinations', () => {
  const first = obligation('obligation-a');
  const second = obligation('obligation-b');
  for (const item of [first, second]) {
    item.reconciliation_mode = 'delivery_only';
    item.reconciliation_status = 'not_required';
    item.health = 'complete';
  }
  const ledger = {
    ledgerSnapshotId: 'snapshot-fanout',
    ledgerAsOf: '2026-09-02T00:00:06Z',
    accountId: 'account-1',
    scope: response([]).scope,
    obligations: [first, second],
    revisions: [structuredClone(revision)],
    materializations: [
      materialization('materialization-a', 'obligation-a'),
      materialization('materialization-b', 'obligation-b'),
    ],
    receipts: [],
  };
  const result = evaluateReportingLedger(
    ledger,
    [
      expectedPeriod({ destinationRef: 'destination-obligation-a', reconciliationMode: 'delivery_only' }),
      expectedPeriod({ destinationRef: 'destination-obligation-b', reconciliationMode: 'delivery_only' }),
    ],
    new Date('2026-09-03T00:00:00Z')
  );
  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.equal(result.totalsByRevision.length, 1);
});

test('requires expected periods and seller obligations to match bijectively', () => {
  const first = obligation();
  const duplicate = obligation('obligation-duplicate');
  duplicate.destination_ref = first.destination_ref;
  for (const item of [first, duplicate]) {
    item.reconciliation_mode = 'delivery_only';
    item.reconciliation_status = 'not_required';
    item.health = 'complete';
  }
  const duplicateMaterialization = materialization('materialization-duplicate', duplicate.reporting_obligation_id);
  duplicateMaterialization.destination_ref = first.destination_ref;
  const ledger = {
    ledgerSnapshotId: 'snapshot-duplicate-obligation',
    ledgerAsOf: '2026-09-02T00:00:06Z',
    accountId: 'account-1',
    scope: response([]).scope,
    obligations: [first, duplicate],
    revisions: [structuredClone(revision)],
    materializations: [materialization(), duplicateMaterialization],
    receipts: [],
  };

  const result = evaluateReportingLedger(ledger, [expectedPeriod({ reconciliationMode: 'delivery_only' })]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations.every(item => item.reasons.includes('EXPECTED_PERIOD_NOT_BIJECTIVE')));
});

test('does not inspect or submit receipts for a non-bijective expected period', async () => {
  let inspections = 0;
  let submissions = 0;
  const client = {
    async getReportingStatus() {
      return response([]);
    },
    async syncReportingReceipts() {
      submissions += 1;
      throw new Error('must not submit');
    },
  };
  const expected = expectedPeriod();
  const result = await reconcileReporting({
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expected, structuredClone(expected)],
    async inspect() {
      inspections += 1;
      return { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest };
    },
  });

  assert.equal(result.definitive, false);
  assert.equal(inspections, 0);
  assert.equal(submissions, 0);
  assert.ok(result.obligations[0].reasons.includes('EXPECTED_PERIOD_NOT_BIJECTIVE'));
});

test('does not inspect or submit a receipt through the wrong delivery method', async () => {
  let inspections = 0;
  let submissions = 0;
  const client = {
    async getReportingStatus() {
      return response([]);
    },
    async syncReportingReceipts() {
      submissions += 1;
      throw new Error('must not submit');
    },
  };
  const result = await reconcileReporting({
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expectedPeriod({ deliveryMethod: 'warehouse_materialization' })],
    async inspect() {
      inspections += 1;
      return { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest };
    },
  });

  assert.equal(result.definitive, false);
  assert.equal(inspections, 0);
  assert.equal(submissions, 0);
  assert.ok(result.obligations[0].reasons.includes('EXPECTED_DELIVERY_METHOD_MISMATCH'));
});

test('rejects producer-native evidence that does not identify the delivered version', () => {
  const item = obligation();
  item.reconciliation_mode = 'delivery_only';
  item.reconciliation_status = 'not_required';
  item.health = 'complete';
  const attempt = materialization();
  attempt.verification = {
    ...attempt.verification,
    verification_profile: 'native_commit',
    verification_path: 'representative_consumer',
    canonical_content_digest: undefined,
    native_commit_evidence: {
      native_version_ref: 'version-incorrect',
      observed_through: 'representative_consumer',
    },
  };
  const ledger = {
    ledgerSnapshotId: 'snapshot-native-mismatch',
    ledgerAsOf: '2026-09-02T00:00:06Z',
    accountId: 'account-1',
    scope: response([]).scope,
    obligations: [item],
    revisions: [revision],
    materializations: [attempt],
    receipts: [],
  };
  const result = evaluateReportingLedger(ledger, [], new Date('2026-09-03T00:00:00Z'));
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('PRODUCER_NATIVE_EVIDENCE_MISMATCH'));
});

test('accepts a non-billing native-commit period without canonical digest evidence', () => {
  const item = obligation();
  item.feed_purpose = 'analytics';
  item.required_finality = 'snapshot';
  item.reconciliation_mode = 'delivery_only';
  item.reconciliation_status = 'not_required';
  item.health = 'complete';
  const snapshotRevision = structuredClone(revision);
  snapshotRevision.finality = 'snapshot';
  delete snapshotRevision.finality_basis;
  delete snapshotRevision.finality_policy_id;
  delete snapshotRevision.finalized_at;
  delete snapshotRevision.canonical_content_digest;
  const attempt = materialization();
  attempt.feed_purpose = 'analytics';
  attempt.verification = {
    verified_at: attempt.verification.verified_at,
    verification_path: 'representative_consumer',
    verification_profile: 'native_commit',
    row_count: snapshotRevision.row_count,
    control_totals: snapshotRevision.control_totals,
    native_commit_evidence: {
      native_version_ref: attempt.resource.native_version_ref,
      observed_through: 'representative_consumer',
    },
  };
  const ledger = {
    ledgerSnapshotId: 'snapshot-native-valid',
    ledgerAsOf: '2026-09-02T00:00:06Z',
    accountId: 'account-1',
    scope: response([]).scope,
    obligations: [item],
    revisions: [snapshotRevision],
    materializations: [attempt],
    receipts: [],
  };
  const result = evaluateReportingLedger(
    ledger,
    [
      expectedPeriod({
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        reconciliationMode: 'delivery_only',
        verificationProfile: 'native_commit',
        canonicalization: undefined,
      }),
    ],
    new Date('2026-09-03T00:00:00Z')
  );

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
});

for (const invalidMaterialization of [
  { method: 'file_transfer', resourceKind: 'dataset', verificationPath: 'representative_consumer' },
  { method: 'dataset_share', resourceKind: 'manifest', verificationPath: 'representative_consumer' },
  {
    method: 'warehouse_materialization',
    resourceKind: 'warehouse_relation',
    verificationPath: 'representative_consumer',
  },
]) {
  test(`rejects invalid ${invalidMaterialization.method} resource/path evidence`, () => {
    const item = obligation();
    item.reconciliation_mode = 'delivery_only';
    item.reconciliation_status = 'not_required';
    item.health = 'complete';
    const attempt = materialization();
    attempt.method = invalidMaterialization.method;
    attempt.resource.kind = invalidMaterialization.resourceKind;
    attempt.verification.verification_path = invalidMaterialization.verificationPath;
    attempt.verification.physical_checksums = [
      { object_ref: 'rows.jsonl', algorithm: 'sha256', value: 'a'.repeat(64) },
    ];
    const ledger = {
      ledgerSnapshotId: `snapshot-${invalidMaterialization.method}`,
      ledgerAsOf: '2026-09-02T00:00:06Z',
      accountId: 'account-1',
      scope: response([]).scope,
      obligations: [item],
      revisions: [structuredClone(revision)],
      materializations: [attempt],
      receipts: [],
    };
    const result = evaluateReportingLedger(ledger, [
      expectedPeriod({
        deliveryMethod: invalidMaterialization.method,
        reconciliationMode: 'delivery_only',
      }),
    ]);

    assert.equal(result.definitive, false);
    assert.ok(result.obligations[0].reasons.includes('MATERIALIZATION_METHOD_EVIDENCE_MISMATCH'));
  });
}

test('rejects successful materialization evidence without ready_at', () => {
  const raw = response([]);
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  delete raw.materializations[0].ready_at;
  const ledger = {
    ledgerSnapshotId: raw.ledger_snapshot_id,
    ledgerAsOf: raw.ledger_as_of,
    accountId: raw.account_id,
    scope: raw.scope,
    obligations: raw.periods,
    revisions: raw.revisions,
    materializations: raw.materializations,
    receipts: raw.receipts,
  };
  const result = evaluateReportingLedger(ledger, [expectedPeriod({ reconciliationMode: 'delivery_only' })]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('MATERIALIZATION_METHOD_EVIDENCE_MISMATCH'));
});

test('rejects native-version resources without an immutable version reference', () => {
  const raw = response([]);
  raw.periods[0].reconciliation_mode = 'delivery_only';
  raw.periods[0].reconciliation_status = 'not_required';
  delete raw.materializations[0].resource.native_version_ref;
  const ledger = {
    ledgerSnapshotId: raw.ledger_snapshot_id,
    ledgerAsOf: raw.ledger_as_of,
    accountId: raw.account_id,
    scope: raw.scope,
    obligations: raw.periods,
    revisions: raw.revisions,
    materializations: raw.materializations,
    receipts: raw.receipts,
  };
  const result = evaluateReportingLedger(ledger, [expectedPeriod({ reconciliationMode: 'delivery_only' })]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('MATERIALIZATION_RESOURCE_EVIDENCE_MISMATCH'));
});

const reportingFixtureDir = path.join(__dirname, 'fixtures', 'reporting-reconciliation');
const reportingFixture = JSON.parse(fs.readFileSync(path.join(reportingFixtureDir, 'fixture.json'), 'utf8'));
const fixtureUrls = {
  'https://schemas.fixture.example.net/row-schema.json': 'row-schema.json',
  'https://schemas.fixture.example.net/report-definition.json': 'report-definition.json',
  'https://schemas.fixture.example.net/canonicalization.json': 'canonicalization.json',
};

function fixtureBytes(name) {
  return fs.readFileSync(path.join(reportingFixtureDir, name));
}

function fixtureResolver() {
  return {
    cache: { get() {}, set() {} },
    async resolve(ref) {
      const name = fixtureUrls[ref.uri];
      assert.ok(name, `unexpected fixture reference ${ref.uri}`);
      const body = fixtureBytes(name);
      assert.equal(ref.digest, `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`);
      return {
        ok: true,
        status: 'resolved',
        kind: 'generic',
        ref,
        cacheKey: `${ref.uri}@${ref.digest}`,
        fromCache: false,
        document: JSON.parse(body.toString('utf8')),
        body,
        text: body.toString('utf8'),
        contentType:
          name === 'row-schema.json'
            ? 'application/schema+json'
            : name === 'report-definition.json'
              ? 'application/vnd.adcp.reporting-definition+json'
              : 'application/vnd.adcp.reporting-canonicalization+json',
        httpStatus: 200,
      };
    },
  };
}

function fixtureLedgerResponse(receipts = []) {
  const raw = response(receipts);
  const expected = reportingFixture.expected;
  raw.revisions[0] = {
    ...raw.revisions[0],
    report_definition_uri: 'https://schemas.fixture.example.net/report-definition.json',
    report_definition_sha256: reportingFixture.files['report-definition.json'].sha256,
    schema_uri: 'https://schemas.fixture.example.net/row-schema.json',
    schema_sha256: reportingFixture.files['row-schema.json'].sha256,
    row_count: expected.row_count,
    control_totals: expected.control_totals,
    canonical_content_digest: {
      algorithm: 'sha256',
      value: expected.canonical_content_sha256,
      canonicalization_id: 'billing-rows-v1',
      canonicalization_uri: 'https://schemas.fixture.example.net/canonicalization.json',
      canonicalization_sha256: reportingFixture.files['canonicalization.json'].sha256,
    },
  };
  raw.materializations[0] = {
    ...raw.materializations[0],
    method: 'file_transfer',
    transport: 'https',
    resource: {
      resource_ref: 'fixture-resource',
      kind: 'manifest',
      location: 'https://bucket.fixture.example.net/reporting/manifest.json',
      manifest_version: '1.0',
      manifest_sha256: reportingFixture.files['manifest.json'].sha256,
      immutability: 'immutable_location',
      expires_at: '2026-12-01T00:00:00Z',
    },
    verification: {
      verified_at: '2026-09-02T00:00:05Z',
      verification_path: 'representative_consumer',
      verification_profile: 'canonical_digest',
      row_count: expected.row_count,
      control_totals: expected.control_totals,
      canonical_content_digest: raw.revisions[0].canonical_content_digest,
      physical_checksums: [
        {
          object_ref: 'rows.jsonl',
          algorithm: 'sha256',
          value: reportingFixture.files['rows.jsonl'].sha256,
        },
      ],
    },
  };
  return raw;
}

function fixtureExpectedPeriod() {
  return expectedPeriod({
    deliveryMethod: 'file_transfer',
    reportDefinitionUri: 'https://schemas.fixture.example.net/report-definition.json',
    reportDefinitionSha256: reportingFixture.files['report-definition.json'].sha256,
    schemaUri: 'https://schemas.fixture.example.net/row-schema.json',
    schemaSha256: reportingFixture.files['row-schema.json'].sha256,
    canonicalization: {
      id: 'billing-rows-v1',
      uri: 'https://schemas.fixture.example.net/canonicalization.json',
      sha256: reportingFixture.files['canonicalization.json'].sha256,
      primaryKeys: ['media_buy_id', 'date'],
    },
  });
}

test('ledger evaluation stays byte-identical for the reporting reconciliation fixture', () => {
  const evaluated = evaluateReportingLedger(asLedger(fixtureLedgerResponse()), [fixtureExpectedPeriod()], reportingNow);
  const outputDigest = crypto.createHash('sha256').update(JSON.stringify(evaluated)).digest('hex');

  assert.equal(outputDigest, 'c724bf6cc95badc722530624e6fcb6b73ac0b95f76fd20d910118bebcb76e0aa');
});

test('rejects file-transfer manifests without immutable manifest pins', () => {
  const raw = fixtureLedgerResponse();
  delete raw.materializations[0].resource.manifest_sha256;
  const ledger = {
    ledgerSnapshotId: raw.ledger_snapshot_id,
    ledgerAsOf: raw.ledger_as_of,
    accountId: raw.account_id,
    scope: raw.scope,
    obligations: raw.periods,
    revisions: raw.revisions,
    materializations: raw.materializations,
    receipts: raw.receipts,
  };

  const result = evaluateReportingLedger(ledger, [fixtureExpectedPeriod()]);
  assert.equal(result.definitive, false);
  assert.ok(result.obligations[0].reasons.includes('MATERIALIZATION_METHOD_EVIDENCE_MISMATCH'));
});

function fixtureReader(options = {}) {
  return {
    attempts: 0,
    async read(request) {
      this.attempts += 1;
      assert.deepEqual(request.credential, { token: 'fixture-reader-token' });
      if (options.transientFirst && this.attempts === 1) {
        throw new ReportingInspectionError('RESOURCE_NOT_READY', 'manifest has not propagated', true);
      }
      if (options.missingObject && request.role === 'object') {
        throw new ReportingInspectionError('RESOURCE_READ_FAILED', 'complete manifest names a missing object', false);
      }
      const body = request.role === 'manifest' ? fixtureBytes('manifest.json') : fixtureBytes('rows.jsonl');
      if (options.corruptObject && request.role === 'object') body[0] ^= 1;
      return { body };
    },
  };
}

test('HTTPS reader binds credentials to a consumer-approved origin', async () => {
  const raw = fixtureLedgerResponse();
  const context = {
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
  };
  let fetchCalls = 0;
  const reader = createHttpsReportingResourceReader({
    trustedFetchFn: async () => {
      fetchCalls += 1;
      return new Response(null, { status: 200 });
    },
  });

  await assert.rejects(
    reader.read({
      role: 'manifest',
      location: 'https://attacker.example.net/manifest.json',
      maxBytes: 1024,
      credential: {
        headers: { authorization: 'Bearer must-not-leak' },
        allowedOrigins: ['https://bucket.fixture.example.net'],
      },
      context,
    }),
    error => error instanceof ReportingInspectionError && error.code === 'RESOURCE_READ_FAILED' && !error.retryable
  );
  assert.equal(fetchCalls, 0);

  let forwardedAuthorization;
  const authorizedReader = createHttpsReportingResourceReader({
    trustedFetchFn: async (_url, init) => {
      forwardedAuthorization = new Headers(init.headers).get('authorization');
      return new Response('manifest bytes', { status: 200 });
    },
  });
  await authorizedReader.read({
    role: 'manifest',
    location: 'https://bucket.fixture.example.net/manifest.json',
    maxBytes: 1024,
    credential: {
      headers: { authorization: 'Bearer scoped-token' },
      allowedOrigins: ['https://bucket.fixture.example.net'],
    },
    context,
  });
  assert.equal(forwardedAuthorization, 'Bearer scoped-token');

  const mtlsReader = createHttpsReportingResourceReader({
    tls: { cert: 'client certificate' },
    tlsAllowedOrigins: ['https://bucket.fixture.example.net'],
  });
  await assert.rejects(
    mtlsReader.read({
      role: 'manifest',
      location: 'https://attacker.example.net/manifest.json',
      maxBytes: 1024,
      context,
    }),
    error => error instanceof ReportingInspectionError && error.code === 'RESOURCE_READ_FAILED'
  );

  await assert.rejects(
    reader.read({
      role: 'manifest',
      location: 'https://user:password@bucket.fixture.example.net/manifest.json',
      maxBytes: 1024,
      context,
    }),
    error => error instanceof ReportingInspectionError && error.code === 'RESOURCE_READ_FAILED'
  );
});

test('HTTPS reader treats an object missing after the manifest commit as permanent', async () => {
  const raw = fixtureLedgerResponse();
  const context = {
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
  };
  const reader = createHttpsReportingResourceReader({
    trustedFetchFn: async () => new Response(null, { status: 404 }),
  });

  await assert.rejects(
    reader.read({
      role: 'object',
      location: 'https://bucket.fixture.example.net/manifest.json',
      objectRef: 'missing.jsonl',
      maxBytes: 1024,
      context,
    }),
    error => error instanceof ReportingInspectionError && error.code === 'RESOURCE_READ_FAILED' && !error.retryable
  );
});

test('uses the built-in reader to verify a manifest and submit a matching receipt', async () => {
  let recordedReceipt;
  const reader = fixtureReader({ transientFirst: true });
  const client = {
    async getReportingStatus() {
      return fixtureLedgerResponse(recordedReceipt ? [recordedReceipt] : []);
    },
    async syncReportingReceipts(request) {
      recordedReceipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
      return { status: 'completed', results: [{ result: 'recorded', receipt: recordedReceipt }] };
    },
  };

  const result = await reconcileReporting({
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [fixtureExpectedPeriod()],
    now: new Date('2026-09-03T00:00:00Z'),
    resourceReader: reader,
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    manifestInspectorOptions: {
      referenceResolver: fixtureResolver(),
      referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
      consumerCommitRef: 'fixture-consumer-commit',
    },
  });

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  const retryScenario = reportingFixture.scenarios.find(scenario => scenario.id === 'retry');
  assert.equal(
    reader.attempts,
    retryScenario.expected_manifest_attempts + 1,
    'one transient manifest read plus manifest and object reads'
  );
  assert.equal(result.submittedReceipts[0].observed_manifest_sha256, reportingFixture.files['manifest.json'].sha256);
  assert.equal(
    result.submittedReceipts[0].observed_canonical_content_digest.value,
    reportingFixture.expected.canonical_content_sha256
  );
});

test('bounds a custom manifest reader with the aggregate inspection deadline', async () => {
  const raw = fixtureLedgerResponse();
  const inspect = createReportingManifestInspector({
    reader: {
      async read() {
        return new Promise(() => {});
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    maxInspectionMs: 10,
  });

  await assert.rejects(
    inspect({
      obligation: raw.periods[0],
      revision: raw.revisions[0],
      materialization: raw.materializations[0],
      expected: fixtureExpectedPeriod(),
    }),
    error => error instanceof ReportingInspectionError && error.code === 'INSPECTION_TIMEOUT' && error.retryable
  );
});

test('an expired deadline never starts a failing decoder or leaks its rejection', async () => {
  const raw = fixtureLedgerResponse();
  const base = fixtureReader();
  const realNow = Date.now;
  let clock = realNow();
  let decoderCalls = 0;
  const inspect = createReportingManifestInspector({
    reader: {
      async read(request) {
        const result = await base.read(request);
        if (request.role === 'object') clock += 100_001;
        return result;
      },
    },
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    maxInspectionMs: 100_000,
    compressionDecoders: {
      none() {
        decoderCalls += 1;
        throw new Error('decoder must never start');
      },
    },
  });
  try {
    Date.now = () => clock;
    await assert.rejects(
      inspect({
        obligation: raw.periods[0],
        revision: raw.revisions[0],
        materialization: raw.materializations[0],
        expected: fixtureExpectedPeriod(),
      }),
      error => error instanceof ReportingInspectionError && error.code === 'INSPECTION_TIMEOUT'
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(decoderCalls, 0);
  } finally {
    Date.now = realNow;
  }
});

test('enforces the decoded-byte cap after a custom decompressor returns', async () => {
  const raw = fixtureLedgerResponse();
  const inspect = createReportingManifestInspector({
    reader: fixtureReader(),
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    compressionDecoders: { none: () => new Uint8Array(11) },
    maxDecodedObjectBytes: 10,
  });

  await assert.rejects(
    inspect({
      obligation: raw.periods[0],
      revision: raw.revisions[0],
      materialization: raw.materializations[0],
      expected: fixtureExpectedPeriod(),
    }),
    error => error instanceof ReportingInspectionError && error.code === 'RESOURCE_TOO_LARGE'
  );
});

test('rejects invalid byte, row, and file budgets before any reader work', () => {
  for (const name of [
    'maxManifestBytes',
    'maxObjectBytes',
    'maxTotalBytes',
    'maxRows',
    'maxFiles',
    'maxDecodedObjectBytes',
    'maxDecodedTotalBytes',
    'maxRowBytes',
  ]) {
    for (const value of [NaN, Infinity, 0, -1, 0.5]) {
      assert.throws(
        () =>
          createReportingManifestInspector({
            reader: {
              async read() {
                assert.fail('invalid budgets must fail before reading');
              },
            },
            referenceAllowedOrigins: [],
            [name]: value,
          }),
        { name: 'TypeError' },
        `${name}=${value}`
      );
    }
  }
});

test('does not forward resolver diagnostic text into reporting inspection errors', async () => {
  const raw = fixtureLedgerResponse();
  const inspect = createReportingManifestInspector({
    reader: {
      async read() {
        return { body: fixtureBytes('manifest.json') };
      },
    },
    referenceResolver: {
      cache: { get() {}, set() {} },
      async resolve() {
        return { ok: false, error: { code: 'FETCH_FAILED', retryable: false, message: 'private-credential-marker' } };
      },
    },
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
  });
  await assert.rejects(
    inspect({
      obligation: raw.periods[0],
      revision: raw.revisions[0],
      materialization: raw.materializations[0],
      expected: fixtureExpectedPeriod(),
    }),
    error => {
      assert.equal(error.code, 'ROW_SCHEMA_FETCH_FAILED');
      assert.ok(!error.message.includes('private-credential-marker'));
      return true;
    }
  );
});

async function inspectWithOverrides(overrides = {}, mutateDefinition = () => {}, mutateContext = () => {}) {
  const raw = fixtureLedgerResponse();
  const expected = fixtureExpectedPeriod();
  mutateContext(raw, expected);
  const definition = JSON.parse(fixtureBytes('report-definition.json'));
  mutateDefinition(definition);
  const body = Buffer.from(JSON.stringify(definition));
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  raw.revisions[0].report_definition_sha256 = hash;
  expected.reportDefinitionSha256 = hash;
  const resolver = fixtureResolver();
  const inspect = createReportingManifestInspector({
    reader: fixtureReader(),
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: {
      cache: resolver.cache,
      async resolve(ref) {
        if (ref.uri !== raw.revisions[0].report_definition_uri) return resolver.resolve(ref);
        return {
          ok: true,
          status: 'resolved',
          kind: 'generic',
          ref,
          cacheKey: ref.uri,
          fromCache: false,
          document: definition,
          body,
          text: body.toString('utf8'),
          contentType: 'application/vnd.adcp.reporting-definition+json',
          httpStatus: 200,
        };
      },
    },
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    ...overrides,
  });
  return inspect({
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
    expected,
  });
}

test('rejects ambiguous metric definitions and declared control-total unit conflicts', async () => {
  await assert.rejects(
    inspectWithOverrides({}, definition => {
      definition.metrics.push({ ...definition.metrics[1], unit: 'EUR' });
    }),
    error => error.code === 'REPORT_DEFINITION_INVALID'
  );
  await assert.rejects(
    inspectWithOverrides({}, definition => {
      definition.metrics[1].unit = 'EUR';
    }),
    error => error.code === 'CONTROL_TOTAL_MISMATCH'
  );
});

test('accepts report definitions at contract_version 1.1 and 1.2 and enforces their version rules', async () => {
  const adjustmentsOnly = definition => {
    definition.restatement_policy.official_correction_mode = 'adjustments_only';
  };
  await inspectWithOverrides({}, definition => {
    definition.contract_version = '1.1';
    adjustmentsOnly(definition);
  });
  await inspectWithOverrides({}, definition => {
    definition.contract_version = '1.2';
    definition.dimensions.push('package_id');
    adjustmentsOnly(definition);
  });

  const invalid = [
    // 1.1 and 1.2 require adjustments-only official closes.
    definition => {
      definition.contract_version = '1.1';
    },
    // A 1.2 media-buy definition must also carry package_id.
    definition => {
      definition.contract_version = '1.2';
      adjustmentsOnly(definition);
    },
    definition => {
      definition.restatement_policy.official_correction_mode = 'supersede';
    },
    definition => {
      definition.contract_version = '1.3';
      adjustmentsOnly(definition);
    },
  ];
  for (const mutate of invalid) {
    await assert.rejects(inspectWithOverrides({}, mutate), error => error.code === 'REPORT_DEFINITION_INVALID');
  }
});

test('accepts a schedule_timezone calendar and refuses a timezone beside it', async () => {
  await inspectWithOverrides({}, definition => {
    definition.calendar = { timezone_basis: 'schedule_timezone' };
  });
  for (const timezone_basis of ['utc', 'account_timezone', 'schedule_timezone']) {
    await assert.rejects(
      inspectWithOverrides({}, definition => {
        definition.calendar = { timezone_basis, timezone: 'America/New_York' };
      }),
      error => error.code === 'REPORT_DEFINITION_INVALID'
    );
  }
  await assert.rejects(
    inspectWithOverrides({}, definition => {
      definition.calendar = { timezone_basis: 'local_timezone' };
    }),
    error => error.code === 'REPORT_DEFINITION_INVALID'
  );
});

test('rejects a synchronous calculator overrun before calling the consumer commit callback', async () => {
  const realNow = Date.now;
  let clock = realNow();
  let commitCalls = 0;
  try {
    Date.now = () => clock;
    await assert.rejects(
      inspectWithOverrides(
        {
          maxInspectionMs: 100_000,
          controlTotalCalculator(_rows, totals) {
            clock += 100_001;
            return totals;
          },
          consumerCommitRef() {
            commitCalls += 1;
            return 'should-not-commit';
          },
        },
        () => {},
        (_raw, expected) => {
          expected.verificationProfile = 'manifest_checksums';
        }
      ),
      error => error instanceof ReportingInspectionError && error.code === 'INSPECTION_TIMEOUT'
    );
    assert.equal(commitCalls, 0);
  } finally {
    Date.now = realNow;
  }
});

test('accepts optional control-total units supplied by the immutable definition', async () => {
  const raw = structuredClone(fixtureLedgerResponse());
  for (const total of raw.revisions[0].control_totals) delete total.unit;
  const manifest = JSON.parse(fixtureBytes('manifest.json'));
  for (const total of manifest.control_totals) delete total.unit;
  const body = Buffer.from(JSON.stringify(manifest));
  raw.materializations[0].resource.manifest_sha256 = crypto.createHash('sha256').update(body).digest('hex');
  const base = fixtureReader();
  const inspect = createReportingManifestInspector({
    reader: {
      async read(request) {
        return request.role === 'manifest' ? { body } : base.read(request);
      },
    },
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
  });
  const observed = await inspect({
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
    expected: fixtureExpectedPeriod(),
  });
  assert.deepEqual(observed.controlTotals, raw.revisions[0].control_totals);
});

test('retries a plain transient reader exception before committing the inspected receipt', async () => {
  const base = fixtureReader();
  let attempts = 0;
  const raw = fixtureLedgerResponse();
  const recorded = [];
  const inspect = createReportingManifestInspector({
    reader: {
      async read(request) {
        if (++attempts === 1) throw new Error('private-network-marker');
        return base.read(request);
      },
    },
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
  });
  const result = await reconcileReporting({
    client: {
      async getReportingStatus() {
        return fixtureLedgerResponse(structuredClone(recorded));
      },
      async syncReportingReceipts(request) {
        recorded.push(...request.receipts);
        return {
          status: 'completed',
          results: request.receipts.map(receipt => ({
            result: 'recorded',
            reporting_receipt_id: receipt.reporting_receipt_id,
            reporting_materialization_id: receipt.reporting_materialization_id,
            receipt,
          })),
        };
      },
    },
    request: { account: { account_id: raw.account_id } },
    expectedPeriods: [fixtureExpectedPeriod()],
    inspect,
    maxInspectionAttempts: 2,
    inspectionRetryBaseDelayMs: 0,
    now: new Date('2026-09-02T00:00:02Z'),
  });
  assert.equal(result.definitive, true);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(attempts, 3);
});

test('rejects malformed adapter results before trusting byte or row budgets', async () => {
  for (const [overrides, code] of [
    [
      {
        reader: {
          async read() {
            return {};
          },
        },
      },
      'RESOURCE_READ_FAILED',
    ],
    [
      {
        compressionDecoders: {
          none() {
            return [1, 2];
          },
        },
      },
      'MANIFEST_INVALID',
    ],
    [
      {
        formatDecoders: {
          jsonl() {
            return null;
          },
        },
      },
      'MANIFEST_INVALID',
    ],
    [
      {
        controlTotalCalculator() {
          return {};
        },
      },
      'CONTROL_TOTAL_UNSUPPORTED',
    ],
    [
      {
        consumerCommitRef() {
          return {};
        },
      },
      'CONSUMER_COMMIT_FAILED',
    ],
  ]) {
    await assert.rejects(
      inspectWithOverrides(overrides),
      error => error instanceof ReportingInspectionError && error.code === code && !error.retryable
    );
  }
});

test('rejects scalar decoder rows and non-JSON member values with stable errors', async () => {
  for (const row of [null, 123, new Date()]) {
    await assert.rejects(
      inspectWithOverrides({
        formatDecoders: {
          jsonl() {
            return [row];
          },
        },
      }),
      error => error instanceof ReportingInspectionError && error.code === 'MANIFEST_INVALID'
    );
  }
  for (const value of [1n, undefined, Symbol('non-json'), () => {}, new Date()]) {
    await assert.rejects(
      inspectWithOverrides({
        formatDecoders: {
          jsonl(body) {
            const rows = Buffer.from(body)
              .toString('utf8')
              .trim()
              .split('\n')
              .map(line => JSON.parse(line));
            rows[0].non_json = value;
            return rows;
          },
        },
      }),
      error => error instanceof ReportingInspectionError && error.code === 'CANONICALIZATION_INVALID'
    );
  }
});

test('contains malformed resolver results before reading status or error metadata', async () => {
  for (const value of [undefined, { ok: false }, { ok: true, body: [] }]) {
    await assert.rejects(
      inspectWithOverrides({
        referenceResolver: {
          cache: { get() {}, set() {} },
          async resolve() {
            return value;
          },
        },
      }),
      error => error instanceof ReportingInspectionError && error.code === 'ROW_SCHEMA_FETCH_FAILED' && !error.retryable
    );
  }
});

test('rejects malformed producer checksums without invoking invalid digest algorithms', async () => {
  for (const invalid of [{ algorithm: 'private-checksum-marker' }, { value: null }]) {
    await assert.rejects(
      inspectWithOverrides(
        {},
        () => {},
        raw => {
          Object.assign(raw.materializations[0].verification.physical_checksums[0], invalid);
        }
      ),
      error =>
        error instanceof ReportingInspectionError &&
        error.code === 'OBJECT_DIGEST_MISMATCH' &&
        !error.message.includes('private-checksum-marker')
    );
  }
});

test('contains thrown adapter diagnostics and causes without losing inspection codes', async () => {
  const fail = () => {
    throw new Error('private-credential-marker');
  };
  for (const overrides of [
    { credentialProvider: { getCredentials: fail } },
    { reader: { read: fail } },
    { referenceResolver: { cache: { get() {}, set() {} }, resolve: fail } },
    { compressionDecoders: { none: fail } },
    { formatDecoders: { jsonl: fail } },
    { controlTotalCalculator: fail },
    { consumerCommitRef: fail },
    {
      reader: {
        read() {
          throw new ReportingInspectionError(
            'RESOURCE_NOT_READY',
            'private-credential-marker',
            true,
            undefined,
            { cause: new Error('private-credential-marker') },
            { rowCount: 1, controlTotals: [], consumerCommitRef: 'private-credential-marker' }
          );
        },
      },
    },
  ]) {
    await assert.rejects(inspectWithOverrides(overrides), error => {
      assert.ok(error instanceof ReportingInspectionError);
      assert.ok(!error.message.includes('private-credential-marker'));
      assert.equal(error.cause, undefined);
      assert.equal(error.observation, undefined);
      if (error.code === 'RESOURCE_NOT_READY') assert.equal(error.retryable, true);
      return true;
    });
  }
});

test('requires the seller acknowledgement to echo the exact immutable receipt', async () => {
  const client = {
    async getReportingStatus() {
      return response([]);
    },
    async syncReportingReceipts(request) {
      return {
        status: 'completed',
        results: [
          {
            result: 'recorded',
            receipt: { ...request.receipts[0], observed_row_count: 999, received_at: '2026-09-02T00:01:00Z' },
          },
        ],
      };
    },
  };

  await assert.rejects(
    reconcileReporting({
      client,
      request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
      expectedPeriods: [expectedPeriod()],
      async inspect() {
        return { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest };
      },
    }),
    error => error.code === 'RECEIPT_WRITE_FAILED'
  );
});

test('accepts SHA-512 producer evidence bound to a manifest object', async () => {
  const raw = fixtureLedgerResponse();
  raw.materializations[0].verification.physical_checksums = [
    {
      object_ref: 'rows.jsonl',
      algorithm: 'sha512',
      value: crypto.createHash('sha512').update(fixtureBytes('rows.jsonl')).digest('hex'),
    },
  ];
  const inspect = createReportingManifestInspector({
    reader: fixtureReader(),
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
  });

  const observation = await inspect({
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
    expected: fixtureExpectedPeriod(),
  });
  assert.equal(observation.rowCount, reportingFixture.expected.row_count);
});

test('compares SHA-256 evidence by bytes regardless of hex casing', async () => {
  const raw = fixtureLedgerResponse();
  raw.revisions[0].canonical_content_digest.value = raw.revisions[0].canonical_content_digest.value.toUpperCase();
  raw.revisions[0].canonical_content_digest.canonicalization_sha256 =
    raw.revisions[0].canonical_content_digest.canonicalization_sha256.toUpperCase();
  raw.materializations[0].resource.manifest_sha256 = raw.materializations[0].resource.manifest_sha256.toUpperCase();
  raw.materializations[0].verification.canonical_content_digest = structuredClone(
    raw.revisions[0].canonical_content_digest
  );
  raw.materializations[0].verification.physical_checksums[0].value =
    raw.materializations[0].verification.physical_checksums[0].value.toUpperCase();
  const inspect = createReportingManifestInspector({
    reader: fixtureReader(),
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    referenceResolver: fixtureResolver(),
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
  });
  const context = {
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
    expected: fixtureExpectedPeriod(),
  };
  const observation = await inspect(context);
  const receipt = buildReportingReceipt(context, observation);

  assert.equal(receipt.status, 'accepted');
});

async function inspectNamedCanonicalization(mutate = () => {}) {
  const raw = fixtureLedgerResponse();
  const contract = JSON.parse(fixtureBytes('canonicalization.json'));
  contract.golden_vectors = {
    empty_report: { ...contract.golden_vectors[0], purpose: 'empty_report' },
    ordering_encoding: { ...contract.golden_vectors[1], purpose: 'ordering_encoding' },
  };
  contract.golden_vectors.ordering_encoding.input_rows = contract.golden_vectors.ordering_encoding.input_rows.map(row =>
    Object.fromEntries(Object.entries(row).reverse())
  );
  mutate(contract.golden_vectors);
  const body = Buffer.from(JSON.stringify(contract));
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  raw.revisions[0].canonical_content_digest.canonicalization_sha256 = hash;
  raw.materializations[0].verification.canonical_content_digest.canonicalization_sha256 = hash;
  const expected = fixtureExpectedPeriod();
  expected.canonicalization.sha256 = hash;
  const originalResolver = fixtureResolver();
  const inspect = createReportingManifestInspector({
    reader: {
      async read(request) {
        return { body: request.role === 'manifest' ? fixtureBytes('manifest.json') : fixtureBytes('rows.jsonl') };
      },
    },
    referenceResolver: {
      cache: originalResolver.cache,
      async resolve(ref) {
        if (ref.uri !== raw.revisions[0].canonical_content_digest.canonicalization_uri) {
          return originalResolver.resolve(ref);
        }
        assert.equal(ref.digest, `sha256:${hash}`);
        return {
          ok: true,
          status: 'resolved',
          kind: 'generic',
          ref,
          cacheKey: ref.uri,
          fromCache: false,
          document: contract,
          body,
          text: body.toString('utf8'),
          contentType: 'application/vnd.adcp.reporting-canonicalization+json',
          httpStatus: 200,
        };
      },
    },
    referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
  });
  return inspect({
    obligation: raw.periods[0],
    revision: raw.revisions[0],
    materialization: raw.materializations[0],
    expected,
  });
}

test('inspects the AdCP named canonicalization vectors and optional additional cases', async () => {
  const observed = await inspectNamedCanonicalization(golden => {
    golden.additional = [{ ...golden.ordering_encoding, name: 'additional-ordering', purpose: 'additional' }];
  });
  assert.equal(observed.rowCount, reportingFixture.expected.row_count);
  assert.equal(observed.canonicalContentDigest.value, reportingFixture.expected.canonical_content_sha256);
});

for (const [name, mutate] of [
  [
    'missing empty_report',
    golden => {
      delete golden.empty_report;
    },
  ],
  [
    'missing purpose',
    golden => {
      delete golden.empty_report.purpose;
    },
  ],
  [
    'swapped purposes',
    golden => {
      golden.empty_report.purpose = 'ordering_encoding';
    },
  ],
  [
    'nonempty empty_report',
    golden => {
      golden.empty_report.input_rows = [{ media_buy_id: 'buy-1', date: '2026-08-01' }];
    },
  ],
  [
    'trivial ordering_encoding',
    golden => {
      golden.ordering_encoding.input_rows = [];
    },
  ],
  [
    'unknown named slot',
    golden => {
      golden.extra = golden.empty_report;
    },
  ],
  [
    'trailing high surrogate in a row value',
    golden => {
      golden.ordering_encoding.input_rows[0].spend = 'private\ud800';
    },
  ],
  [
    'trailing high surrogate in a member name',
    golden => {
      golden.ordering_encoding.input_rows[0]['private\ud800'] = 'value';
    },
  ],
  [
    'canonical input row order',
    golden => {
      golden.ordering_encoding.input_rows.reverse();
    },
  ],
  [
    'canonical input member order',
    golden => {
      golden.ordering_encoding.input_rows = golden.ordering_encoding.input_rows.map(row =>
        Object.fromEntries(Object.entries(row).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      );
    },
  ],
  [
    'malformed additional collection',
    golden => {
      golden.additional = {};
    },
  ],
  [
    'wrong additional purpose',
    golden => {
      golden.additional = [golden.empty_report];
    },
  ],
  [
    'duplicate names',
    golden => {
      golden.ordering_encoding.name = golden.empty_report.name;
    },
  ],
  [
    'corrupt additional digest',
    golden => {
      golden.additional = [
        { ...golden.ordering_encoding, name: 'bad-additional', purpose: 'additional', sha256: '0'.repeat(64) },
      ];
    },
  ],
  [
    'corrupt empty bytes',
    golden => {
      golden.empty_report.canonical_utf8_base64 = 'e30=';
    },
  ],
]) {
  test(`rejects named canonicalization vectors: ${name}`, async () => {
    await assert.rejects(inspectNamedCanonicalization(mutate), error => error.code === 'CANONICALIZATION_INVALID');
  });
}

for (const scenario of reportingFixture.scenarios.filter(item => item.expected_error)) {
  test(`portable inspection fixture: ${scenario.id}`, async () => {
    const raw = fixtureLedgerResponse();
    const readerOptions = {};
    if (scenario.mutation === 'reader_missing_object') readerOptions.missingObject = true;
    if (scenario.mutation === 'corrupt_object_bytes') readerOptions.corruptObject = true;
    if (scenario.mutation === 'increment_revision_row_count') raw.revisions[0].row_count += 1;
    if (scenario.mutation === 'increment_revision_impressions') {
      raw.revisions[0].control_totals = raw.revisions[0].control_totals.map(total =>
        total.name === 'impressions' ? { ...total, value: String(Number(total.value) + 1) } : total
      );
    }
    if (scenario.mutation === 'replace_revision_canonical_digest') {
      raw.revisions[0].canonical_content_digest.value = 'e'.repeat(64);
    }
    const inspect = createReportingManifestInspector({
      reader: fixtureReader(readerOptions),
      credentialProvider: {
        async getCredentials() {
          return { token: 'fixture-reader-token' };
        },
      },
      referenceResolver: fixtureResolver(),
      referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    });

    await assert.rejects(
      inspect({
        obligation: raw.periods[0],
        revision: raw.revisions[0],
        materialization: raw.materializations[0],
        expected: fixtureExpectedPeriod(),
      }),
      error =>
        error instanceof ReportingInspectionError &&
        error.code === scenario.expected_error.code &&
        error.retryable === scenario.expected_error.retryable
    );
  });
}

test('portable inspection fixture: checkpoint avoids rereading after a receipt write failure', async () => {
  let checkpoint;
  let checkpointKey;
  let recordedReceipt;
  let syncAttempts = 0;
  let statusReads = 0;
  const syncIdempotencyKeys = [];
  const reader = fixtureReader();
  const checkpointStore = {
    async get(key) {
      if (checkpointKey) assert.deepEqual(key, checkpointKey);
      return checkpoint;
    },
    async put(key, value) {
      checkpointKey = structuredClone(key);
      checkpoint = structuredClone(value);
    },
  };
  const client = {
    async getReportingStatus() {
      statusReads += 1;
      const raw = fixtureLedgerResponse(recordedReceipt ? [recordedReceipt] : []);
      if (statusReads > 1) {
        raw.periods[0].health = 'delayed';
      }
      return raw;
    },
    async syncReportingReceipts(request) {
      syncAttempts += 1;
      syncIdempotencyKeys.push(request.idempotency_key);
      if (syncAttempts === 1) throw new Error('simulated receipt transport failure');
      recordedReceipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
      return { status: 'completed', results: [{ result: 'recorded', receipt: recordedReceipt }] };
    },
  };
  const options = {
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [fixtureExpectedPeriod()],
    checkpointStore,
    checkpointScope: 'seller.example.net:buyer-principal-1',
    resourceReader: reader,
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    manifestInspectorOptions: {
      referenceResolver: fixtureResolver(),
      referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    },
  };

  await assert.rejects(reconcileReporting(options), /simulated receipt transport failure/);
  const readsAfterCheckpoint = reader.attempts;
  const result = await reconcileReporting(options);
  const checkpointScenario = reportingFixture.scenarios.find(scenario => scenario.id === 'checkpoint');

  assert.equal(readsAfterCheckpoint, checkpointScenario.expected_resource_reads);
  assert.equal(reader.attempts, readsAfterCheckpoint);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(syncAttempts, 2);
  assert.equal(new Set(syncIdempotencyKeys).size, 1);
});

test('portable inspection fixture: checkpoint is invalidated when immutable evidence changes', async () => {
  let checkpoint;
  let changedLocation = false;
  let recordedReceipt;
  let syncAttempts = 0;
  const reader = fixtureReader();
  const checkpointStore = {
    async get() {
      return checkpoint;
    },
    async put(_key, value) {
      checkpoint = structuredClone(value);
    },
  };
  const client = {
    async getReportingStatus() {
      const raw = fixtureLedgerResponse(recordedReceipt ? [recordedReceipt] : []);
      if (changedLocation) raw.materializations[0].resource.location = 'https://files.fixture.example.net/moved.json';
      return raw;
    },
    async syncReportingReceipts(request) {
      syncAttempts += 1;
      if (syncAttempts === 1) {
        changedLocation = true;
        throw new Error('simulated ambiguous receipt transport failure');
      }
      recordedReceipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
      return { status: 'completed', results: [{ result: 'recorded', receipt: recordedReceipt }] };
    },
  };
  const options = {
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [fixtureExpectedPeriod()],
    checkpointStore,
    checkpointScope: 'seller.example.net:buyer-principal-1',
    resourceReader: reader,
    credentialProvider: {
      async getCredentials() {
        return { token: 'fixture-reader-token' };
      },
    },
    manifestInspectorOptions: {
      referenceResolver: fixtureResolver(),
      referenceAllowedOrigins: ['https://schemas.fixture.example.net'],
    },
  };

  await assert.rejects(reconcileReporting(options), /simulated ambiguous receipt transport failure/);
  const readsBeforeMutation = reader.attempts;
  await reconcileReporting(options);

  assert.match(checkpoint.contextFingerprint, /^[a-f0-9]{64}$/);
  assert.ok(reader.attempts > readsBeforeMutation, 'changed immutable context must be inspected again');
  assert.equal(syncAttempts, 2);
});

test('portable inspection fixture: observed row mismatch submits one exact rejected receipt', async () => {
  let recordedReceipt;
  const scenario = reportingFixture.scenarios.find(item => item.id === 'rejected_receipt');
  assert.equal(scenario.mutation, 'replace_observed_row_count');
  const client = {
    async getReportingStatus() {
      return fixtureLedgerResponse(recordedReceipt ? [recordedReceipt] : []);
    },
    async syncReportingReceipts(request) {
      recordedReceipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
      return { status: 'completed', results: [{ result: 'recorded', receipt: recordedReceipt }] };
    },
  };

  const result = await reconcileReporting({
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [fixtureExpectedPeriod()],
    async inspect(context) {
      return {
        rowCount: context.revision.row_count + 1,
        controlTotals: context.revision.control_totals,
        canonicalContentDigest: context.revision.canonical_content_digest,
        manifestSha256: context.materialization.resource.manifest_sha256,
      };
    },
  });

  assert.equal(result.definitive, false, 'a rejected receipt cannot make the obligation definitive');
  assert.equal(result.submittedReceipts[0].status, 'rejected');
  assert.deepEqual(result.submittedReceipts[0].rejection_codes, ['ROW_COUNT_MISMATCH']);
});

// ---------------------------------------------------------------------------
// all_media_buys membership: the seller freezes the buy set at period.end, so
// the buyer cannot pin it in advance.
// ---------------------------------------------------------------------------

function allMediaBuysExpectation(membership = {}, overrides = {}) {
  const expected = expectedPeriod(overrides);
  delete expected.mediaBuyIds;
  delete expected.coverage;
  return { ...expected, membership: { kind: 'all_media_buys', ...membership } };
}

function frozenCoverage(mediaBuyIds, packageIds = mediaBuyIds.map((_, index) => `package-${index + 1}`)) {
  return {
    status: 'full',
    evaluated_at: period.end,
    media_buy_ids: [...mediaBuyIds],
    fully_covered_media_buy_ids: [...mediaBuyIds],
    partially_covered_media_buy_ids: [],
    unsupported_media_buy_ids: [],
    unknown_media_buy_ids: [],
    package_ids: [...packageIds],
    covered_package_ids: [...packageIds],
    unsupported_package_ids: [],
    unknown_package_ids: [],
    limitations: [],
  };
}

/** Rewrite the seller's frozen membership on the obligation and its revision. */
function withFrozenMembership(raw, mediaBuyIds, coverageEvidence = frozenCoverage(mediaBuyIds)) {
  raw.periods[0].media_buy_ids = [...mediaBuyIds];
  raw.periods[0].coverage = structuredClone(coverageEvidence);
  for (const item of raw.revisions) {
    item.media_buy_ids = [...mediaBuyIds];
    item.coverage = structuredClone(coverageEvidence);
  }
  return raw;
}

async function reconcileAllMediaBuys(mediaBuyIds, expected, mutate = raw => raw) {
  let recordedReceipt;
  const contexts = [];
  let statusReads = 0;
  const client = {
    async getReportingStatus() {
      statusReads += 1;
      return mutate(withFrozenMembership(response(recordedReceipt ? [recordedReceipt] : []), mediaBuyIds));
    },
    async syncReportingReceipts(request) {
      recordedReceipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
      return { status: 'completed', results: [{ result: 'recorded', receipt: recordedReceipt }] };
    },
  };
  const result = await reconcileReporting({
    client,
    request: { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } },
    expectedPeriods: [expected],
    now: new Date('2026-09-03T00:00:00Z'),
    async inspect(context) {
      contexts.push(context);
      return { rowCount: 7, controlTotals: totals, canonicalContentDigest: digest };
    },
  });
  return { result, contexts, statusReads };
}

test('all_media_buys: a seller-frozen set of N buys matches without a pinned buy set or coverage', async () => {
  const expected = allMediaBuysExpectation();
  const { result, contexts } = await reconcileAllMediaBuys(['buy-1', 'buy-2', 'buy-3'], expected);

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(result.submittedReceipts[0].status, 'accepted');
  assert.equal(contexts.length, 1, 'the consumer contract resolves, so the revision is inspected');
  assert.equal(contexts[0].expected.membership.kind, 'all_media_buys');
  assert.deepEqual(contexts[0].obligation.media_buy_ids, ['buy-1', 'buy-2', 'buy-3']);
  assert.ok(!('issues' in result.obligations[0]), 'no required buys, no membership issues');
});

test('all_media_buys: an explicitly evaluated zero-buy period with full coverage matches', async () => {
  const { result } = await reconcileAllMediaBuys([], allMediaBuysExpectation());

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(result.submittedReceipts[0].status, 'accepted');
});

test('all_media_buys: a required buy the seller omitted is a blocking per-buy issue, not a failed match', async () => {
  const { result } = await reconcileAllMediaBuys(
    ['buy-1', 'buy-2'],
    allMediaBuysExpectation({ requiredMediaBuyIds: ['buy-2', 'buy-9'] })
  );

  // The obligation still matches and is consumed for the buys it lists.
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.deepEqual(result.obligations[0].reasons, []);
  assert.equal(result.obligations[0].definitive, true);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(result.submittedReceipts[0].status, 'accepted');
  // The omitted buy is exposed and blocks a definitive result.
  assert.equal(result.definitive, false, 'a seller omission is never accepted silently');
  assert.deepEqual(
    result.obligations[0].issues.map(issue => [issue.code, issue.blocking, issue.mediaBuyId]),
    [['REPORTING_SCOPE_MEMBER_MISSING', true, 'buy-9']]
  );
  assert.equal(typeof result.obligations[0].issues[0].message, 'string');
});

test('all_media_buys: required buys that are all frozen raise no issue', async () => {
  const { result } = await reconcileAllMediaBuys(
    ['buy-1', 'buy-2'],
    allMediaBuysExpectation({ requiredMediaBuyIds: ['buy-1', 'buy-2'] })
  );
  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.ok(!('issues' in result.obligations[0]));
});

test('all_media_buys: a required buy omitted from a zero-buy period is blocking', () => {
  const raw = withFrozenMembership(response([]), []);
  const result = evaluateReportingLedger(
    asLedger(raw),
    [allMediaBuysExpectation({ requiredMediaBuyIds: ['buy-1'] })],
    reportingNow
  );
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.equal(result.definitive, false);
  assert.deepEqual(
    result.obligations[0].issues.map(issue => issue.mediaBuyId),
    ['buy-1']
  );
});

/**
 * The obligation exists, so it matches its expected period and is never
 * reported missing (no `obligation_missing`), but it is blocked: the named
 * reason makes it and the result non-definitive.
 */
function assertMatchedButBlocked(result, reason, label = reason) {
  assert.deepEqual(result.missingExpectedPeriods, [], `${label}: an existing obligation is never missing`);
  assert.ok(
    !result.consumerStatuses.some(plan => plan.consumerStatus === 'obligation_missing'),
    `${label}: no obligation_missing statement`
  );
  assert.equal(result.obligations[0].definitive, false, label);
  assert.equal(result.definitive, false, label);
  assert.ok(result.obligations[0].reasons.includes(reason), `${label}: ${result.obligations[0].reasons}`);
}

test('all_media_buys: instants that differ only in formatting are the same cutoff', async () => {
  const { result } = await reconcileAllMediaBuys(['buy-1', 'buy-2'], allMediaBuysExpectation(), raw => {
    raw.periods[0].scope_resolved_at = '2026-09-01T00:00:00.000Z';
    raw.periods[0].coverage.evaluated_at = '2026-09-01T00:00:00.000+00:00';
    raw.revisions[0].coverage.evaluated_at = '2026-09-01T00:00:00.000+00:00';
    return raw;
  });
  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.equal(result.submittedReceipts.length, 1);
});

test('all_media_buys: a scope resolved after period.end is a blocking reason, not a missing period', async () => {
  const late = '2026-09-01T00:00:01Z';
  const { result } = await reconcileAllMediaBuys(['buy-1', 'buy-2'], allMediaBuysExpectation(), raw => {
    raw.periods[0].scope_resolved_at = late;
    raw.periods[0].coverage.evaluated_at = late;
    raw.revisions[0].coverage.evaluated_at = late;
    return raw;
  });
  assertMatchedButBlocked(result, 'SCOPE_CUTOFF_MISMATCH');
  assert.deepEqual(result.submittedReceipts, [], 'a blocked obligation is never receipted');
});

test('all_media_buys: a scope resolved before period.end is a blocking reason', () => {
  const early = '2026-08-31T23:59:59Z';
  const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2'], {
    ...frozenCoverage(['buy-1', 'buy-2']),
    evaluated_at: early,
  });
  raw.periods[0].scope_resolved_at = early;
  assertMatchedButBlocked(
    evaluateReportingLedger(asLedger(raw), [allMediaBuysExpectation()], reportingNow),
    'SCOPE_CUTOFF_MISMATCH'
  );
});

test('all_media_buys: coverage evaluated at another instant than scope_resolved_at is blocking', () => {
  const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2'], {
    ...frozenCoverage(['buy-1', 'buy-2']),
    evaluated_at: '2026-09-01T00:00:01Z',
  });
  assert.equal(raw.periods[0].scope_resolved_at, period.end);
  const result = evaluateReportingLedger(asLedger(raw), [allMediaBuysExpectation()], reportingNow);
  assertMatchedButBlocked(result, 'COVERAGE_SCOPE_MISMATCH');
  assert.ok(!result.obligations[0].reasons.includes('SCOPE_CUTOFF_MISMATCH'));
});

test('all_media_buys: a coverage denominator that differs from the frozen buy set is blocking', () => {
  const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2'], frozenCoverage(['buy-1'], ['package-1']));
  assertMatchedButBlocked(
    evaluateReportingLedger(asLedger(raw), [allMediaBuysExpectation()], reportingNow),
    'COVERAGE_SCOPE_MISMATCH'
  );
});

test('all_media_buys: a coverage partition that does not sum to its denominator is blocking', () => {
  const broken = { ...frozenCoverage(['buy-1', 'buy-2']), fully_covered_media_buy_ids: ['buy-1'] };
  const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2'], broken);
  assertMatchedButBlocked(
    evaluateReportingLedger(
      asLedger(raw),
      [allMediaBuysExpectation({}, { coverageRequirement: 'allow_partial' })],
      reportingNow
    ),
    'COVERAGE_SCOPE_MISMATCH'
  );
});

test('all_media_buys: partial, none and unknown coverage are blocking under a full requirement', () => {
  const base = frozenCoverage(['buy-1', 'buy-2']);
  const partial = {
    ...base,
    status: 'partial',
    fully_covered_media_buy_ids: ['buy-1'],
    partially_covered_media_buy_ids: ['buy-2'],
    covered_package_ids: ['package-1'],
    unsupported_package_ids: ['package-2'],
  };
  const none = {
    ...base,
    status: 'none',
    fully_covered_media_buy_ids: [],
    unsupported_media_buy_ids: ['buy-1', 'buy-2'],
    covered_package_ids: [],
    unsupported_package_ids: ['package-1', 'package-2'],
  };
  const unknown = {
    ...base,
    status: 'unknown',
    fully_covered_media_buy_ids: [],
    unknown_media_buy_ids: ['buy-1', 'buy-2'],
    covered_package_ids: [],
    unknown_package_ids: ['package-1', 'package-2'],
  };
  for (const evidence of [partial, none, unknown]) {
    const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2'], evidence);
    const full = evaluateReportingLedger(asLedger(raw), [allMediaBuysExpectation()], reportingNow);
    assertMatchedButBlocked(full, 'COVERAGE_REQUIREMENT_NOT_MET', evidence.status);
    assert.ok(!full.obligations[0].reasons.includes('EXPECTED_COVERAGE_MISMATCH'), evidence.status);
    assert.ok(!full.obligations[0].reasons.includes('COVERAGE_SCOPE_MISMATCH'), evidence.status);

    const allowPartial = evaluateReportingLedger(
      asLedger(raw),
      [allMediaBuysExpectation({}, { coverageRequirement: 'allow_partial' })],
      reportingNow
    );
    assert.deepEqual(allowPartial.missingExpectedPeriods, [], evidence.status);
    assert.ok(!allowPartial.obligations[0].reasons.includes('COVERAGE_REQUIREMENT_NOT_MET'), evidence.status);
  }
});

test('all_media_buys: pins alongside all_media_buys are a configuration error, not dropped', async () => {
  const ledger = asLedger(withFrozenMembership(response([]), ['buy-1', 'buy-2']));
  const pinned = expectedPeriod();
  const invalid = [
    { ...pinned, membership: { kind: 'all_media_buys' } },
    { ...allMediaBuysExpectation(), mediaBuyIds: ['buy-1', 'buy-2'] },
    { ...allMediaBuysExpectation(), coverage: pinned.coverage },
    allMediaBuysExpectation({ requiredMediaBuyIds: [''] }),
    allMediaBuysExpectation({ requiredMediaBuyIds: [42] }),
    allMediaBuysExpectation({ requiredMediaBuyIds: 'buy-1' }),
    { ...pinned, membership: { kind: 'every_media_buy' } },
    { ...pinned, membership: null },
  ];
  for (const expected of invalid) {
    assert.throws(
      () => evaluateReportingLedger(ledger, [expected], reportingNow),
      error => error.code === 'INVALID_EXPECTED_MEMBERSHIP',
      JSON.stringify(expected.membership)
    );
  }
  let statusReads = 0;
  await assert.rejects(
    reconcileReporting({
      client: {
        async getReportingStatus() {
          statusReads += 1;
          return response([]);
        },
      },
      request: { account: { account_id: 'account-1' } },
      expectedPeriods: [invalid[0]],
      async inspect() {
        throw new Error('not called');
      },
    }),
    error => error.code === 'INVALID_EXPECTED_MEMBERSHIP'
  );
  assert.equal(statusReads, 0, 'refused before any seller read');
});

test('subscription expectations never carry all_media_buys membership from a template', () => {
  const { toExpectedReportingPeriodsV1 } = require('@adcp/sdk/reporting/advanced');
  const owed = {
    subscription_id: 'billing-feed',
    subscription_version: 1,
    account_id: 'account-1',
    offering_id: 'offering-1',
    report_definition_id: 'billing-v1',
    period_start: period.start,
    period_end: period.end,
    media_buy_ids: ['buy-1', 'buy-2', 'buy-3'],
  };
  const smuggled = allMediaBuysExpectation();
  const [expected] = toExpectedReportingPeriodsV1([owed], () => ({ ...smuggled, coverage: expectedPeriod().coverage }));
  assert.ok(!('membership' in expected), 'membership is stripped from the template');
  assert.deepEqual(expected.mediaBuyIds, ['buy-1', 'buy-2', 'buy-3']);

  // The seller froze only two of the three owed buys: the exact comparison still catches it.
  const result = evaluateReportingLedger(asLedger(response([])), [expected], reportingNow);
  assert.equal(result.missingExpectedPeriods.length, 1);
  assert.equal(result.definitive, false);
});

test('media_buy_ids membership (explicit or default) keeps exact buy-set and coverage equality', () => {
  const ledger = asLedger(response([]));
  const implicit = evaluateReportingLedger(ledger, [expectedPeriod()], reportingNow);
  const explicit = evaluateReportingLedger(
    ledger,
    [expectedPeriod({ membership: { kind: 'media_buy_ids' } })],
    reportingNow
  );
  assert.deepEqual(explicit.obligations, implicit.obligations);
  assert.deepEqual(explicit.missingExpectedPeriods.length, implicit.missingExpectedPeriods.length);
  assert.ok(!('issues' in implicit.obligations[0]));

  const otherCampaign = evaluateReportingLedger(
    ledger,
    [expectedPeriod({ membership: { kind: 'media_buy_ids' }, mediaBuyIds: ['buy-1', 'buy-3'] })],
    reportingNow
  );
  assert.equal(otherCampaign.missingExpectedPeriods.length, 1);

  const reshapedCoverage = evaluateReportingLedger(
    asLedger(withFrozenMembership(response([]), ['buy-1', 'buy-2', 'buy-3'])),
    [expectedPeriod()],
    reportingNow
  );
  assert.equal(reshapedCoverage.missingExpectedPeriods.length, 1);
  assert.ok(reshapedCoverage.obligations[0].reasons.includes('EXPECTED_COVERAGE_MISMATCH'));
});

function expectedWithSellerPackageCoverage(overrides = {}) {
  const expected = expectedPeriod();
  for (const key of ['package_ids', 'covered_package_ids', 'unsupported_package_ids', 'unknown_package_ids']) {
    delete expected.coverage[key];
  }
  return {
    ...expected,
    membership: { kind: 'media_buy_ids', packageCoverage: 'seller_frozen' },
    ...overrides,
  };
}

test('media_buy_ids accepts a seller-frozen package roster while retaining the pinned buy set', async () => {
  const expected = expectedWithSellerPackageCoverage();
  const { result, contexts } = await reconcileAllMediaBuys(['buy-1', 'buy-2'], expected);

  assert.equal(result.definitive, true, JSON.stringify(result.obligations));
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.equal(result.submittedReceipts.length, 1);
  assert.equal(result.submittedReceipts[0].status, 'accepted');
  assert.deepEqual(contexts[0].obligation.coverage.package_ids, ['package-1', 'package-2']);
});

test('media_buy_ids seller-frozen package coverage still rejects buy and package inconsistencies', () => {
  const expected = expectedWithSellerPackageCoverage();
  const wrongBuySet = evaluateReportingLedger(
    asLedger(withFrozenMembership(response([]), ['buy-1', 'buy-3'])),
    [expected],
    reportingNow
  );
  assert.equal(wrongBuySet.missingExpectedPeriods.length, 1);

  const invalidPackagePartition = evaluateReportingLedger(
    asLedger(
      withFrozenMembership(response([]), ['buy-1', 'buy-2'], {
        ...frozenCoverage(['buy-1', 'buy-2']),
        covered_package_ids: ['package-1'],
      })
    ),
    [expected],
    reportingNow
  );
  assert.equal(invalidPackagePartition.definitive, false);
  assert.deepEqual(invalidPackagePartition.missingExpectedPeriods, []);
  assert.ok(invalidPackagePartition.obligations[0].reasons.includes('COVERAGE_SCOPE_MISMATCH'));
  assert.ok(!invalidPackagePartition.obligations[0].reasons.includes('EXPECTED_COVERAGE_MISMATCH'));

  const divergentRevision = withFrozenMembership(response([]), ['buy-1', 'buy-2']);
  divergentRevision.revisions[0].coverage.package_ids = ['different-package'];
  divergentRevision.revisions[0].coverage.covered_package_ids = ['different-package'];
  const inconsistentRevision = evaluateReportingLedger(asLedger(divergentRevision), [expected], reportingNow);
  assert.deepEqual(inconsistentRevision.missingExpectedPeriods, []);
  assert.ok(inconsistentRevision.obligations[0].reasons.includes('COVERAGE_SCOPE_MISMATCH'));
});

test('media_buy_ids seller-frozen package coverage rejects caller package pins', () => {
  const invalid = expectedWithSellerPackageCoverage({ coverage: expectedPeriod().coverage });
  assert.throws(
    () => evaluateReportingLedger(asLedger(response([])), [invalid], reportingNow),
    error => error.code === 'INVALID_EXPECTED_MEMBERSHIP'
  );
});

test('media_buy_ids seller-frozen package coverage rejects impossible buy classifications', () => {
  for (const [status, changes] of [
    ['none', { fully_covered_media_buy_ids: ['buy-1'], unsupported_media_buy_ids: ['buy-2'] }],
    ['none', { partially_covered_media_buy_ids: ['buy-1'], unsupported_media_buy_ids: ['buy-2'] }],
    ['none', { unknown_media_buy_ids: ['buy-1'], unsupported_media_buy_ids: ['buy-2'] }],
    ['unknown', { fully_covered_media_buy_ids: ['buy-1'], unknown_media_buy_ids: ['buy-2'] }],
    ['unknown', { partially_covered_media_buy_ids: ['buy-1'], unknown_media_buy_ids: ['buy-2'] }],
  ]) {
    const expected = expectedWithSellerPackageCoverage({
      coverage: {
        ...expectedWithSellerPackageCoverage().coverage,
        fully_covered_media_buy_ids: [],
        partially_covered_media_buy_ids: [],
        unsupported_media_buy_ids: [],
        unknown_media_buy_ids: [],
        status,
        ...changes,
      },
    });
    assert.throws(
      () => evaluateReportingLedger(asLedger(response([])), [expected], reportingNow),
      error => error.code === 'INVALID_EXPECTED_MEMBERSHIP',
      status
    );
  }
});

test('media_buy_ids accepts a partial buy expectation when covered packages establish partial coverage', () => {
  const expected = expectedWithSellerPackageCoverage({
    coverageRequirement: 'allow_partial',
    coverage: {
      status: 'partial',
      media_buy_ids: ['buy-1', 'buy-2'],
      fully_covered_media_buy_ids: [],
      partially_covered_media_buy_ids: ['buy-1', 'buy-2'],
      unsupported_media_buy_ids: [],
      unknown_media_buy_ids: [],
    },
  });
  assert.doesNotThrow(() => evaluateReportingLedger(asLedger(response([])), [expected], reportingNow));
});

test('media_buy_ids seller-frozen package coverage treats reordered buy classifications as the same sets', () => {
  const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2']);
  for (const item of [...raw.periods, ...raw.revisions]) {
    item.coverage.media_buy_ids.reverse();
    item.coverage.fully_covered_media_buy_ids.reverse();
  }
  const result = evaluateReportingLedger(asLedger(raw), [expectedWithSellerPackageCoverage()], reportingNow);
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.ok(!result.obligations[0].reasons.includes('EXPECTED_COVERAGE_MISMATCH'));
});

test('media_buy_ids seller-frozen package coverage compares cutoff instants by value', () => {
  const raw = withFrozenMembership(response([]), ['buy-1', 'buy-2']);
  raw.periods[0].scope_resolved_at = '2026-09-01T00:00:00.000Z';
  for (const item of [...raw.periods, ...raw.revisions]) {
    item.coverage.evaluated_at = '2026-09-01T00:00:00.000Z';
  }
  const result = evaluateReportingLedger(asLedger(raw), [expectedWithSellerPackageCoverage()], reportingNow);
  assert.deepEqual(result.missingExpectedPeriods, []);
  assert.ok(!result.obligations[0].reasons.includes('SCOPE_CUTOFF_MISMATCH'));
});

test('media_buy_ids seller-frozen package coverage rejects a sub-millisecond late cutoff', async () => {
  const late = '2026-09-01T00:00:00.000001Z';
  const { result } = await reconcileAllMediaBuys(['buy-1', 'buy-2'], expectedWithSellerPackageCoverage(), raw => {
    raw.periods[0].scope_resolved_at = late;
    for (const item of [...raw.periods, ...raw.revisions]) {
      item.coverage.evaluated_at = late;
    }
    return raw;
  });
  assertMatchedButBlocked(result, 'SCOPE_CUTOFF_MISMATCH');
  assert.deepEqual(result.submittedReceipts, []);
});

test('media_buy_ids seller-frozen package coverage distinguishes leap second from midnight', async () => {
  const { result } = await reconcileAllMediaBuys(['buy-1', 'buy-2'], expectedWithSellerPackageCoverage(), raw => {
    raw.periods[0].scope_resolved_at = '2026-08-31T23:59:60Z';
    return raw;
  });
  assertMatchedButBlocked(result, 'SCOPE_CUTOFF_MISMATCH');
  assert.deepEqual(result.submittedReceipts, []);
});

async function inspectWithVersionedFileEntry(mutateFile) {
  const manifest = JSON.parse(fixtureBytes('manifest.json'));
  mutateFile(manifest.files[0]);
  const manifestBody = Buffer.from(JSON.stringify(manifest));
  const manifestSha256 = crypto.createHash('sha256').update(manifestBody).digest('hex');
  const requests = [];
  const result = await inspectWithOverrides(
    {
      reader: {
        async read(request) {
          requests.push(request);
          return { body: request.role === 'manifest' ? manifestBody : fixtureBytes('rows.jsonl') };
        },
      },
    },
    () => {},
    raw => {
      raw.materializations[0].resource.manifest_sha256 = manifestSha256;
    }
  );
  return { result, requests };
}

test('accepts a file entry native_version_ref and passes it to the object read unmodified', async () => {
  const version = '3HL4kqtJlcpXroDTDmJ+rmSpXd3dIbrHY+MTRCxf3vjVBH40Nr8X8gdRQBpUMLUo';
  const { requests } = await inspectWithVersionedFileEntry(file => {
    file.native_version_ref = version;
  });

  const objectReads = requests.filter(request => request.role === 'object');
  assert.equal(objectReads.length, 1);
  assert.equal(objectReads[0].objectRef, 'rows.jsonl');
  assert.equal(objectReads[0].nativeVersionRef, version);
  for (const request of requests.filter(request => request.role === 'manifest')) {
    assert.equal('nativeVersionRef' in request, false);
  }
});

test('omits nativeVersionRef from the object read when the file entry has none', async () => {
  const { requests } = await inspectWithVersionedFileEntry(() => {});

  const objectReads = requests.filter(request => request.role === 'object');
  assert.equal(objectReads.length, 1);
  assert.equal('nativeVersionRef' in objectReads[0], false);
});

test('rejects a file entry native_version_ref that is not a 1 to 1024 character string', async () => {
  for (const value of ['', 'v'.repeat(1025), 42, null]) {
    await assert.rejects(
      inspectWithVersionedFileEntry(file => {
        file.native_version_ref = value;
      }),
      error => error instanceof ReportingInspectionError && error.code === 'MANIFEST_INVALID' && !error.retryable
    );
  }
});

test('the HTTPS reader refuses an object read that names a native version', async () => {
  const raw = fixtureLedgerResponse();
  let fetchCalls = 0;
  const reader = createHttpsReportingResourceReader({
    trustedFetchFn: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });

  await assert.rejects(
    reader.read({
      role: 'object',
      location: raw.materializations[0].resource.location,
      objectRef: 'rows.jsonl',
      nativeVersionRef: 'version-1',
      maxBytes: 1024,
      context: {
        obligation: raw.periods[0],
        revision: raw.revisions[0],
        materialization: raw.materializations[0],
      },
    }),
    error => error instanceof ReportingInspectionError && error.code === 'RESOURCE_READ_FAILED'
  );
  assert.equal(fetchCalls, 0);
});

const BILLING_REQUEST = { account: { account_id: 'account-1' }, period: { start: period.start, end: period.end } };
const billingObservation = {
  rowCount: 7,
  controlTotals: totals,
  canonicalContentDigest: digest,
  consumerCommitRef: 'buyer-ledger-42',
};

function refusingWalk(options = {}) {
  const walk = {
    cursors: [],
    refusals: 0,
    refuseFirstPage: false,
    code: 'CURSOR_SNAPSHOT_MISMATCH',
    status: undefined,
    receipts: [],
    ...options,
  };
  walk.reply = args => {
    const cursor = args.pagination?.cursor;
    walk.cursors.push(cursor);
    if ((cursor || walk.refuseFirstPage) && walk.refusals > 0) {
      walk.refusals -= 1;
      return { refusal: { code: walk.code, status: walk.status } };
    }
    const page = response(walk.receipts);
    page.scope.period_start = args.period.start;
    page.scope.period_end = args.period.end;
    if (cursor) {
      page.periods = [];
    } else {
      page.revisions = [];
      page.materializations = [];
      page.pagination = { ...page.pagination, has_more: true, cursor: 'page-2' };
      if (walk.refusals > 0) {
        page.periods.push(obligation('obligation-abandoned'));
        page.ledger_snapshot_id = 'snapshot-abandoned';
      }
    }
    return { page };
  };
  return walk;
}

async function refusingAgent(t, protocol, walk) {
  const seller = await startRefusingSeller(protocol, walk.reply);
  t.after(() => seller.close());
  return new AgentClient(
    { id: `refusing-${protocol}`, name: 'Refusing seller', protocol, agent_uri: seller.agentUri },
    { transport: { allowPrivateIp: true } }
  );
}

function recordReceipt(walk, request) {
  const receipt = { ...request.receipts[0], received_at: '2026-09-02T00:01:00Z' };
  walk.receipts = [receipt];
  return { status: 'completed', results: [{ result: 'recorded', receipt }] };
}

function plainReader(agent, sync) {
  return {
    getReportingStatus: async params => (await agent.getReportingStatus(params)).data,
    syncReportingReceipts: sync,
  };
}

function reconcileThroughAdapter(agent, { sync, ...options } = {}) {
  const completed = data => ({ success: true, status: 'completed', data });
  const subscription = {
    subscription_id: 'billing-feed',
    subscription_version: 1,
    accepted_at: period.start,
    configuration: {
      subscription_id: 'billing-feed',
      subscription_version: 1,
      selector: {},
      scope: { all_authorized_accounts: true },
    },
  };
  return new ReportingClient({
    getPrincipal: async () => completed({ result: { configuration: { reporting_subscriptions: [subscription] } } }),
    getAdcpCapabilities: async () => completed({ media_buy: { reporting_delivery: { offerings: [] } } }),
    listAccounts: async () => completed({ accounts: [{ account_id: 'account-1' }] }),
    getMediaBuys: async () => completed({ media_buys: [] }),
    getReportingStatus: async params =>
      params.view === 'summary' ? completed({ status: 'completed' }) : agent.getReportingStatus(params),
    syncReportingReceipts: async request => completed(await sync(request)),
  }).reconcile({ from: period.start, now: period.end, ...options });
}

const receiptPolicy = {
  mode: 'verified',
  inspect: async () => billingObservation,
  commit: async () => ({ commitRef: 'buyer-ledger-42' }),
};
const ONE_WALK = [undefined, 'page-2'];
const walks = count => Array.from({ length: count }, () => ONE_WALK).flat();

for (const protocol of ['mcp', 'a2a']) {
  for (const [shape, status] of [
    ['without a status', undefined],
    ['with a failed status', 'failed'],
  ]) {
    test(`plain reader restarts a refused cursor over ${protocol} ${shape} and drops the abandoned rows`, async t => {
      const walk = refusingWalk({ refusals: 1, status });
      const agent = await refusingAgent(t, protocol, walk);

      const ledger = await loadReportingLedger(plainReader(agent), BILLING_REQUEST);

      assert.deepEqual(walk.cursors, walks(2));
      assert.equal(ledger.ledgerSnapshotId, 'snapshot-before-receipt');
      assert.deepEqual(
        ledger.obligations.map(item => item.reporting_obligation_id),
        ['obligation-billing']
      );
    });

    test(`built-in adapter restarts a refused cursor over ${protocol} ${shape}`, async t => {
      const walk = refusingWalk({ refusals: 1, status });
      const agent = await refusingAgent(t, protocol, walk);

      const report = await reconcileThroughAdapter(agent);

      assert.deepEqual(walk.cursors, walks(2));
      assert.equal(report.accounts[0].status, 'reconciled', report.accounts[0].error?.message);
    });

    test(`refusals past the restart limit end in SNAPSHOT_CHANGED over ${protocol} ${shape}`, async t => {
      const walk = refusingWalk({ refusals: Infinity, status });
      const agent = await refusingAgent(t, protocol, walk);

      await assert.rejects(loadReportingLedger(plainReader(agent), BILLING_REQUEST), { code: 'SNAPSHOT_CHANGED' });
      assert.deepEqual(walk.cursors.splice(0), walks(3));

      await assert.rejects(loadReportingLedger(plainReader(agent), BILLING_REQUEST, 0), { code: 'SNAPSHOT_CHANGED' });
      assert.deepEqual(walk.cursors.splice(0), walks(1));

      const report = await reconcileThroughAdapter(agent);
      assert.deepEqual(walk.cursors, walks(3));
      assert.equal(report.accounts[0].status, 'failed');
      assert.equal(report.accounts[0].error.task, 'get_reporting_status');
      assert.equal(report.accounts[0].error.code, 'SNAPSHOT_CHANGED');
    });
  }

  test(`a refused reload after a receipt submit restarts only the read over ${protocol}`, async t => {
    const walk = refusingWalk();
    const agent = await refusingAgent(t, protocol, walk);
    let submits = 0;
    const reconcile = refusals =>
      reconcileReporting({
        client: plainReader(agent, async request => {
          submits += 1;
          walk.refusals = refusals;
          return recordReceipt(walk, request);
        }),
        request: BILLING_REQUEST,
        expectedPeriods: [expectedPeriod()],
        now: reportingNow,
        inspect: async () => billingObservation,
      });

    const result = await reconcile(1);
    assert.equal(submits, 1);
    assert.deepEqual(walk.cursors.splice(0), walks(3));
    assert.equal(result.definitive, true);
    assert.equal(result.ledger.ledgerSnapshotId, 'snapshot-after-receipt');

    walk.receipts = [];
    await assert.rejects(reconcile(Infinity), { code: 'SNAPSHOT_CHANGED' });
    assert.equal(submits, 2);
    assert.deepEqual(walk.cursors, walks(4));
  });

  test(`the adapter's receipt policy submits once across a refused reload over ${protocol}`, async t => {
    const walk = refusingWalk();
    const agent = await refusingAgent(t, protocol, walk);
    let submits = 0;
    const reconcile = refusals =>
      reconcileThroughAdapter(agent, {
        receipts: receiptPolicy,
        sync: async request => {
          submits += 1;
          walk.refusals = refusals;
          return recordReceipt(walk, request);
        },
      });

    const restarted = await reconcile(1);
    assert.equal(submits, 1);
    assert.deepEqual(walk.cursors.splice(0), walks(3));
    assert.equal(restarted.accounts[0].status, 'reconciled', restarted.accounts[0].error?.message);

    walk.receipts = [];
    const exhausted = await reconcile(Infinity);
    assert.equal(submits, 2);
    assert.deepEqual(walk.cursors, walks(4));
    assert.equal(exhausted.accounts[0].error.code, 'SNAPSHOT_CHANGED');
  });

  test(`a mismatch on a first page is not restarted over ${protocol}`, async t => {
    const walk = refusingWalk({ refusals: Infinity, refuseFirstPage: true });
    const agent = await refusingAgent(t, protocol, walk);

    await assert.rejects(loadReportingLedger(plainReader(agent), BILLING_REQUEST), { code: 'STATUS_READ_FAILED' });
    assert.deepEqual(walk.cursors.splice(0), [undefined]);

    const report = await reconcileThroughAdapter(agent);
    assert.deepEqual(walk.cursors, [undefined]);
    assert.equal(report.accounts[0].error.code, 'TASK_FAILED');
    assert.match(report.accounts[0].error.message, /CURSOR_SNAPSHOT_MISMATCH/);
  });

  for (const code of ['CURSOR_REVISION_MISMATCH', 'cursor_snapshot_mismatch', 'CURSOR_SNAPSHOT_MISMATCH_2']) {
    test(`${code} is not restarted over ${protocol}`, async t => {
      const walk = refusingWalk({ refusals: Infinity, code });
      const agent = await refusingAgent(t, protocol, walk);

      await assert.rejects(loadReportingLedger(plainReader(agent), BILLING_REQUEST), { code: 'STATUS_READ_FAILED' });
      assert.deepEqual(walk.cursors.splice(0), walks(1));

      const report = await reconcileThroughAdapter(agent);
      assert.deepEqual(walk.cursors, walks(1));
      assert.equal(report.accounts[0].error.code, 'TASK_FAILED');
      assert.match(report.accounts[0].error.message, new RegExp(code));
    });
  }
}

test('a refusal carried only in adcp_error restarts the walk', async () => {
  const walk = refusingWalk();
  let refused = false;
  const client = {
    async getReportingStatus({ pagination }) {
      if (pagination.cursor && !refused) {
        refused = true;
        walk.cursors.push(pagination.cursor);
        return { adcp_error: { code: 'CURSOR_SNAPSHOT_MISMATCH', message: 'restart the walk' } };
      }
      return walk.reply({ pagination, period: BILLING_REQUEST.period }).page;
    },
  };

  await loadReportingLedger(client, BILLING_REQUEST);

  assert.deepEqual(walk.cursors, walks(2));
});

test('a client that raises SNAPSHOT_CHANGED for its own refusal still restarts', async () => {
  const walk = refusingWalk();
  let refused = false;
  const client = {
    async getReportingStatus({ pagination }) {
      if (pagination.cursor && !refused) {
        refused = true;
        walk.cursors.push(pagination.cursor);
        throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'the seller refused the cursor');
      }
      return walk.reply({ pagination, period: BILLING_REQUEST.period }).page;
    },
  };

  await loadReportingLedger(client, BILLING_REQUEST);

  assert.deepEqual(walk.cursors, walks(2));
});
