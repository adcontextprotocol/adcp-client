const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { describe, test } = require('node:test');

const { createReportingStatusHandler } = require('../../dist/lib/reporting/ledger/index.js');
const { redactedReportingSourceRequestV1 } = require('../../dist/lib/reporting/source/index.js');

const ACCOUNT = { account_id: 'status-index-account' };
const START = Date.parse('2026-11-01T00:00:00.000Z');
const PERIOD_MILLISECONDS = 5 * 60 * 1_000;
const DEFINITION_COUNT = 3;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function measuredArray(values, name, scans) {
  const methods = new Set(['filter', 'find', 'map', 'some']);
  return new Proxy(values, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) {
        return function iterator() {
          scans.push(`${name}.iterator`);
          return target[Symbol.iterator]();
        };
      }
      if (methods.has(property)) {
        return (...args) => {
          scans.push(`${name}.${property}`);
          return Array.prototype[property].apply(target, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

function createStatusFixture(periodCount, { measureScans = false } = {}) {
  assert.equal(periodCount % DEFINITION_COUNT, 0);
  const requestFixture = redactedReportingSourceRequestV1();
  const periodsPerDefinition = periodCount / DEFINITION_COUNT;
  const end = START + periodsPerDefinition * PERIOD_MILLISECONDS;
  const ledgerAsOf = new Date(end + 2 * 60 * 60 * 1_000).toISOString();
  const configurations = [];
  const obligations = [];
  const revisions = [];
  const adjustments = [];

  for (let definition = 0; definition < DEFINITION_COUNT; definition += 1) {
    const configurationId = `configuration-${definition}`;
    const deliveryConfigId = `delivery-config-${definition}`;
    const reportDefinitionId = `report-definition-${definition}`;
    const mediaBuyIds = [`media-buy-${definition}`];
    configurations.push({
      configurationId,
      account: ACCOUNT,
      sourceScope: requestFixture.sourceScope,
      delivery_config_id: deliveryConfigId,
      delivery_config_version: 1,
      offeringId: requestFixture.offeringId,
      report_definition_id: reportDefinitionId,
      feedPurpose: 'analytics',
      requiredFinality: 'snapshot',
      requestedMetrics: requestFixture.requestedMetrics,
      requestedDimensions: requestFixture.requestedDimensions,
      constituents: requestFixture.coverage.constituents,
      mediaBuyIds,
      sourceTimezone: 'UTC',
      schedule: {
        anchor: new Date(START).toISOString(),
        periodMilliseconds: PERIOD_MILLISECONDS,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: PERIOD_MILLISECONDS,
      },
      sourceSettings: requestFixture.sourceSettings,
      contract: { ...requestFixture.contract, report_definition_id: reportDefinitionId },
      installedAt: new Date(START).toISOString(),
      historyStart: new Date(START).toISOString(),
      historyStartOrdinal: 0,
      semanticFingerprint: `sha256:${String(definition).repeat(64)}`,
    });

    for (let ordinal = 0; ordinal < periodsPerDefinition; ordinal += 1) {
      const sequence = definition * periodsPerDefinition + ordinal;
      const obligationId = `obligation-${String(sequence).padStart(4, '0')}`;
      const periodStart = START + ordinal * PERIOD_MILLISECONDS;
      const periodEnd = periodStart + PERIOD_MILLISECONDS;
      const period = {
        start: new Date(periodStart).toISOString(),
        end: new Date(periodEnd).toISOString(),
        sourceTimezone: 'UTC',
      };
      obligations.push({
        reporting_obligation_id: obligationId,
        configurationId,
        account: ACCOUNT,
        sourceScope: requestFixture.sourceScope,
        delivery_config_id: deliveryConfigId,
        delivery_config_version: 1,
        offeringId: requestFixture.offeringId,
        report_definition_id: reportDefinitionId,
        feedPurpose: 'analytics',
        requiredFinality: 'snapshot',
        periodOrdinal: ordinal,
        period,
        schedule: configurations.at(-1).schedule,
        scopeResolvedAt: period.end,
        coverage: {
          status: 'full',
          evaluatedAt: period.end,
          mediaBuyIds,
          fullyCoveredMediaBuyIds: mediaBuyIds,
          partiallyCoveredMediaBuyIds: [],
          unsupportedMediaBuyIds: [],
          unknownMediaBuyIds: [],
        },
        requestedMetrics: requestFixture.requestedMetrics,
        requestedDimensions: requestFixture.requestedDimensions,
        constituents: requestFixture.coverage.constituents,
        mediaBuyIds,
        sourceSettings: requestFixture.sourceSettings,
        contract: configurations.at(-1).contract,
        expectedAt: period.end,
        recoveryDeadlineAt: new Date(periodEnd + PERIOD_MILLISECONDS).toISOString(),
        publicationOffsets: [],
        nextAttemptAt: period.end,
        attemptCount: 0,
        state: 'pending',
        semanticFingerprint: `sha256:${'a'.repeat(64)}`,
        createdAt: period.end,
      });

      const revisionId = `revision-${String(sequence).padStart(4, '0')}`;
      revisions.push({
        reporting_revision_id: revisionId,
        reporting_obligation_id: obligationId,
        revisionNumber: 1,
        finality: 'snapshot',
        createdAt: period.end,
        wireRevision: {
          reporting_revision_id: revisionId,
          revision_content_sha256: String(sequence % 10).repeat(64),
          control_totals: [],
        },
      });
      if (ordinal % 10 === 0) {
        const adjustmentId = `adjustment-${String(sequence).padStart(4, '0')}`;
        adjustments.push({
          reporting_adjustment_id: adjustmentId,
          reporting_obligation_id: obligationId,
          adjusts_reporting_revision_id: revisionId,
          createdAt: period.end,
          wireAdjustment: {
            reporting_adjustment_id: adjustmentId,
            control_total_deltas: [],
          },
        });
      }
    }
  }

  const query = {
    account_id: ACCOUNT.account_id,
    view: 'periods',
    period: { start: new Date(START).toISOString(), end: new Date(end).toISOString() },
  };
  const scans = [];
  const source = {
    configurations,
    obligations,
    revisions,
    adjustments,
    managedBindings: [],
    materializations: [],
    materializationHistoryProjection: [],
    materializationProjection: [],
    receipts: [],
    receiptProjection: [],
    adjustmentReceipts: [],
    adjustmentReceiptProjection: [],
    consumerStatuses: [],
    consumerStatusProjection: [],
    issues: [],
  };
  const snapshotRecords = measureScans
    ? Object.fromEntries(Object.entries(source).map(([name, values]) => [name, measuredArray(values, name, scans)]))
    : source;
  const snapshot = {
    snapshotId: `snapshot-${periodCount}`,
    ledgerAsOf,
    changesCheckpoint: ledgerAsOf,
    queryFingerprint: `sha256:${'f'.repeat(64)}`,
    query,
    coverageOrdinals: obligations.map(obligation => ({
      configurationId: obligation.configurationId,
      periodOrdinal: obligation.periodOrdinal,
      period: { start: obligation.period.start, end: obligation.period.end },
    })),
    ...snapshotRecords,
    tombstonedAcceptedSubjects: [],
    tombstonedDeliveredRevisionIds: [],
  };
  const revisionsByObligation = new Map(revisions.map(revision => [revision.reporting_obligation_id, revision]));
  const adjustmentsByObligation = new Map(
    adjustments.map(adjustment => [adjustment.reporting_obligation_id, adjustment])
  );
  const items = obligations.flatMap(obligation => [
    { kind: 'obligation', value: obligation },
    { kind: 'revision', value: revisionsByObligation.get(obligation.reporting_obligation_id) },
    ...(adjustmentsByObligation.has(obligation.reporting_obligation_id)
      ? [{ kind: 'adjustment', value: adjustmentsByObligation.get(obligation.reporting_obligation_id) }]
      : []),
  ]);
  const store = {
    async createSnapshot() {
      return snapshot;
    },
    async readSnapshotPage(snapshotId, accountId, cursor, limit) {
      assert.equal(snapshotId, snapshot.snapshotId);
      assert.equal(accountId, ACCOUNT.account_id);
      const offset = cursor ? JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).offset : 0;
      const selected = items.slice(offset, offset + limit);
      const nextOffset = offset + selected.length;
      return {
        snapshot,
        obligations: selected.filter(item => item.kind === 'obligation').map(item => item.value),
        revisions: selected.filter(item => item.kind === 'revision').map(item => item.value),
        adjustments: selected.filter(item => item.kind === 'adjustment').map(item => item.value),
        consumerStatuses: [],
        totalCount: items.length,
        offset,
        limit,
        hasMore: nextOffset < items.length,
        ...(nextOffset < items.length
          ? {
              nextCursor: Buffer.from(JSON.stringify({ snapshotId: snapshot.snapshotId, offset: nextOffset })).toString(
                'base64url'
              ),
            }
          : {}),
      };
    },
  };
  return {
    store,
    scans,
    request: { account: ACCOUNT, view: 'periods', period: query.period, pagination: { max_results: 100 } },
    context: { account: ACCOUNT },
  };
}

describe('get_reporting_status snapshot projection', () => {
  test('keeps the initial and cursor-page response bytes stable across hundreds of periods', async () => {
    const fixture = createStatusFixture(300);
    const handler = createReportingStatusHandler(fixture.store);
    const initial = await handler(fixture.request, fixture.context);
    const cursorPage = await handler(
      { ...fixture.request, pagination: { max_results: 100, cursor: initial.pagination.cursor } },
      fixture.context
    );

    assert.equal(initial.periods.length, 48);
    assert.equal(cursorPage.periods.length, 47);
    assert.equal(sha256(JSON.stringify(initial)), '0df017a92605e41e273ec641b0992f3e6450bb66e6e65c0ec1253d5e7bbd6120');
    assert.equal(
      sha256(JSON.stringify(cursorPage)),
      'b9d63a2c15adea38a7367c5b826fdb39271ac8593eae02028fa8c5f7a1315f77'
    );
  });

  test('scans each snapshot collection a bounded number of times', async () => {
    const small = createStatusFixture(30, { measureScans: true });
    const large = createStatusFixture(300, { measureScans: true });
    await createReportingStatusHandler(small.store)(small.request, small.context);
    await createReportingStatusHandler(large.store)(large.request, large.context);

    assert.deepEqual(large.scans, small.scans);
    assert.ok(large.scans.length < 60, `expected request-scoped scans, observed ${large.scans.length}`);
  });
});
