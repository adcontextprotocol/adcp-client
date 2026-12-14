const assert = require('node:assert/strict');
const { test } = require('node:test');

const { isReportingCoverageEvidence } = require('../../dist/lib/reporting/reconciliation.js');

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

test('not-owed counts as settled beside an unsupported constituent', () => {
  assert.equal(
    isReportingCoverageEvidence(
      coverage({
        status: 'partial',
        media_buy_ids: ['mb_ended', 'mb_unsupported'],
        unsupported_media_buy_ids: ['mb_unsupported'],
      })
    ),
    true
  );
});

test('not-owed IDs cannot overlap measured or escape the frozen denominator', () => {
  assert.equal(isReportingCoverageEvidence(coverage({ fully_covered_media_buy_ids: ['mb_ended'] })), false);
  assert.equal(isReportingCoverageEvidence(coverage({ not_owed_package_ids: ['pkg_elsewhere'] })), false);
  assert.equal(isReportingCoverageEvidence(coverage({ status: 'none' })), false);
});
