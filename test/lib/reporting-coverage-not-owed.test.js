const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');

const { isReportingCoverageEvidence } = require('../../dist/lib/reporting/reconciliation.js');

const { createReportingProducer } = require('../../dist/lib/reporting/ledger/index.js');
const {
  buildReportingSourceManifestV1,
  completedReportingSourceResponseV1,
  redactedReportingSourceOfferingV1,
  redactedReportingSourceRequestV1,
  reportingSourceCapabilitiesV1,
} = require('../../dist/lib/reporting/source/index.js');
const { MemoryLedgerStore } = require('../helpers/memory-reporting-ledger-store.js');

function coverage(overrides = {}) {
  return {
    status: 'full',
    evaluated_at: '2026-09-02T00:00:00Z',
    media_buy_ids: ['mb_ended'],
    fully_covered_media_buy_ids: [],
    partially_covered_media_buy_ids: [],
    unsupported_media_buy_ids: [],
    unknown_media_buy_ids: [],
    not_owed_media_buy_ids: ['mb_ended'],
    package_ids: ['pkg_ended'],
    covered_package_ids: [],
    unsupported_package_ids: [],
    unknown_package_ids: [],
    not_owed_package_ids: ['pkg_ended'],
    limitations: [],
    ...overrides,
  };
}

test('a fully not-owed period is covered without measured rows', () => {
  assert.equal(isReportingCoverageEvidence(coverage()), true);
});

test('only owed items determine coverage status', () => {
  for (const [field, expected] of [
    ['unsupported_media_buy_ids', 'none'],
    ['unknown_media_buy_ids', 'unknown'],
    ['partially_covered_media_buy_ids', 'partial'],
  ]) {
    for (const status of ['full', 'partial', 'none', 'unknown']) {
      assert.equal(
        isReportingCoverageEvidence(coverage({ status, media_buy_ids: ['mb_ended', 'other'], [field]: ['other'] })),
        status === expected
      );
    }
  }
});

test('not-owed IDs cannot overlap measured or escape the frozen denominator', () => {
  assert.equal(isReportingCoverageEvidence(coverage({ fully_covered_media_buy_ids: ['mb_ended'] })), false);
  assert.equal(isReportingCoverageEvidence(coverage({ not_owed_package_ids: ['pkg_elsewhere'] })), false);
  assert.equal(isReportingCoverageEvidence(coverage({ status: 'none' })), false);
});

async function publishPackageCoverage({ packageGrain = true, sharedPackage = false }) {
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
  const constituents = [mediaBuy, packageItem];
  const mediaBuyIds = [mediaBuy.mediaBuyId];
  const packageBindings = [{ constituentId: packageItem.constituentId, mediaBuyId: mediaBuy.mediaBuyId }];
  const measured = new Set();
  if (sharedPackage) {
    const otherBuy = {
      ...mediaBuy,
      mediaBuyId: 'other-buy',
      constituentId: 'other-buy-constituent',
      productBinding: { ...mediaBuy.productBinding, mediaBuyId: 'other-buy', bindingId: 'other-binding' },
    };
    const otherPackage = { ...packageItem, constituentId: 'other-package-constituent' };
    constituents.push(otherBuy, otherPackage);
    mediaBuyIds.push(otherBuy.mediaBuyId);
    packageBindings.push({ constituentId: otherPackage.constituentId, mediaBuyId: otherBuy.mediaBuyId });
    measured.add(otherBuy.constituentId);
    measured.add(otherPackage.constituentId);
  }
  const store = new MemoryLedgerStore();
  const stagedBytes = Buffer.alloc(0);
  let sourceExecutionFinished = false;
  const source = {
    capabilities: reportingSourceCapabilitiesV1([offering]),
    async execute(slice) {
      const evidence = item =>
        measured.has(item.constituentId)
          ? { status: 'explicit_zero', dataThrough: slice.period.end }
          : { status: 'not_owed', reason: 'outside_flight' };
      const object = {
        ordinal: 0,
        objectRef: 'custom-package-rows',
        objectGeneration: 'generation-1',
        mediaType: 'application/x-ndjson',
        compression: 'none',
        sha256: createHash('sha256').update(stagedBytes).digest('hex'),
        byteCount: stagedBytes.length,
        rowCount: 0,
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
              ...evidence(constituent),
            };
          })
        ),
        coverage: {
          status: 'full',
          constituents: slice.coverage.constituents.map(constituent => ({
            ...constituent,
            ...evidence(constituent),
          })),
        },
        observedAt: slice.period.end,
        dataThrough: slice.period.end,
        finalityEvidence: { owner: 'adapter', basis: 'provisional_observation', observedAt: slice.period.end },
        acquiredAt: slice.period.end,
        explicitZero: false,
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
    requestedDimensions: packageGrain ? [...request.requestedDimensions, 'package_id'] : request.requestedDimensions,
    constituents,
    mediaBuyIds,
    packageBindings,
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
  return {
    outcome,
    revisions: await store.listRevisions(obligation.reporting_obligation_id),
    issues: await store.listIssues(obligation.reporting_obligation_id),
  };
}

function assertRefused({ outcome, revisions, issues }) {
  assert.equal(outcome.failed, 1);
  assert.equal(outcome.revisionsCommitted, 0);
  assert.deepEqual(revisions, []);
  assert.ok(issues.some(issue => issue.code === 'CONFIGURATION_REQUIRED'));
}

test('refuses a not-owed package without the package_id dimension', async () => {
  assertRefused(await publishPackageCoverage({ packageGrain: false }));
});

test('refuses a not-owed buy whose shared package is still measured', async () => {
  assertRefused(await publishPackageCoverage({ sharedPackage: true }));
});

test('commits a not-owed buy with all its packages excluded at package grain', async () => {
  const { outcome, revisions } = await publishPackageCoverage({});
  assert.equal(outcome.revisionsCommitted, 1);
  assert.deepEqual(revisions[0].wireRevision.coverage.not_owed_package_ids, ['bound-package']);
});
